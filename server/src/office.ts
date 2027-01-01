import { erpRoutes } from './erp.js';
import { pcodesRoutes } from './pcodes.js';
import { ttaccRoutes, ownerId, ttLevelOf } from './ttacc.js';
import { recalcByMainPocket } from './postback.js';
import { clearTgCaches, onlineNow, freshChannelInfo } from './app.js';
import QRCode from 'qrcode';
import { newSecret, otpUri, verifyTotp, newRecoveryCodes } from './totp.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GrammyError, InputFile } from 'grammy';
import { db, pickFallbackOwner, pickRotationOwner } from './db.js';
import { leadLog, staffName } from './leadlog.js';
import { bot } from './bot.js';
import { markLeadBlocked, BLOCKED_RE } from './leadblock.js';
import { config } from './config.js';
import { createBroadcast, segmentWhere, SEGMENTS, deliverAnimation, type Button } from './push.js';
import { randomInt, randomBytes, createHash } from 'node:crypto';
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
import { accountingRoutes } from './accounting.js';
import { monoRoutes } from './mono.js';
import { mainMediaTeam } from './mediaTeams.js';
import { mainPocketEv, funnelStageEv, funnelStageDateEv, shownStageEv } from './leaddate.js';
import { referralOfficeRoutes, accrueReferral } from './referral.js';
import { pointsOfficeRoutes, payReview } from './points.js';
import { exportTexts } from './i18nFill.js';
import { syncRefReward } from './referral.js';
import { connectRoutes, connectInfo, requiredFor, markConnected, paidRequired, TOL } from './connect.js';
import { toVoice, toVideoNote, ffmpeg } from './media.js';
import { parseReviewPhoto, cleanReviewText, cleanRating } from './reviews.js';
import { loadDepConfig, leadTierState } from './depbonus.js';
import { RESERVED_SLUGS } from './reserved.js';
import { REPLY_KEYS, REPLY_DEFAULTS, type ReplyKey, REPLY_DEFAULTS_EN } from './replies.js';
import { dispatchTemplate, TEMPLATE_KEYS, DEFAULTS, CHANNEL_RE, normChannel, type TemplateKey, DEFAULTS_EN } from './templates.js';
import {
  type Staff,
  type Role,
  COOKIE,
  createSession,
  destroySession,
  hashPassword,
  loginBlocked,
  TOTP_REQUIRED,
  loginFailed,
  loginOk,
  setSessionCookie,
  staffFromRequest,
  sessionOwner,
  setSessionActAs,
  verifyPassword,
  DEVICE_COOKIE,
  rememberDevice,
  deviceStaff,
  forgetDevice,
} from './auth.js';

const ROLES: Role[] = ['admin', 'teamlead', 'streamer', 'buyer', 'analyst'];
const SLUG = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const LOGIN = /^[a-zA-Z0-9._-]{3,40}$/;

declare module 'fastify' {
  interface FastifyRequest {
    staff?: Staff;
  }
}

/** Условие видимости лидов и ссылок по роли. Возвращает SQL-фрагмент для колонки owner. */

/** Способы выплат: позже список переедет в раздел «Бухгалтерия» */
const PAYOUT_METHODS = ['Binance ID', 'USDT BEP20', 'Pocket ID'];
const STAFF_CARD_COLS = 'id, login, name, role, streams, tg_username, full_name, to_char(birth_date, \'YYYY-MM-DD\') AS birth_date, city, payout_method, payout_wallet';

/** Разбор полей карточки сотрудника: вернёт колонки для UPDATE или текст ошибки */
function cardFields(b: Record<string, unknown>): { cols: Record<string, unknown> } | { error: string } {
  const cols: Record<string, unknown> = {};
  if (b.full_name !== undefined) cols.full_name = str(b.full_name, 120) || null;
  if (b.city !== undefined) cols.city = str(b.city, 80) || null;
  if (b.birth_date !== undefined) {
    const v = str(b.birth_date, 10);
    if (v) {
      const d = new Date(v + 'T00:00:00Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.getTime() > Date.now() || d.getUTCFullYear() < 1900) return { error: 'Дата рождения: укажите корректную дату' };
    }
    cols.birth_date = v || null;
  }
  if (b.payout_method !== undefined) {
    const v = str(b.payout_method, 40);
    if (v && !PAYOUT_METHODS.includes(v)) return { error: 'Неизвестный способ выплаты' };
    cols.payout_method = v || null;
  }
  if (b.payout_wallet !== undefined) cols.payout_wallet = str(b.payout_wallet, 200) || null;
  return { cols };
}

function ownerScope(me: Staff, col: string): string {
  if (me.role === 'admin') return 'TRUE';
  if (me.role === 'teamlead') {
    return `(${col} = ${me.id} OR ${col} IN (SELECT id FROM staff WHERE parent_id = ${me.id}))`;
  }
  if (me.role === 'analyst') return 'FALSE';
  return `${col} = ${me.id}`;
}

/** Чаты видят и отвечают (правило владельца): админ — все, тимлидер — своей команды и без владельца, стример — своих клиентов
 *  и чужих, которым владелец не ответил час (openToAll: чат общий, ответивший забирает клиента).
 *  Нет ответа клиенту час — штраф стримеру, ответил и не закрыл чат 30 минут — штраф (chatfines.ts) */
/** Чат открыт всем стримерам (только клиент в статусе «Новый», без регистрации): владелец-стример не ответил час (уже начислен штраф «нет ответа», chatfines.ts) и с тех пор команда не отвечала */
function openToAll(d: string, col: string): string {
  return `(${col} IS NOT NULL AND coalesce(${d}.lead_role, 'lead') = 'lead' AND ${d}.status = 'new' AND EXISTS (SELECT 1 FROM chat_fines f WHERE f.kind = 'noreply' AND f.tg_id = ${d}.tg_id AND f.staff_id = ${col}
            AND f.msg_id > coalesce((SELECT max(o.id) FROM messages o WHERE o.tg_id = ${d}.tg_id AND o.direction = 'out' AND o.staff_id IS NOT NULL), 0)))`;
}
function chatScope(me: Staff, col: string): string {
  if (me.role === 'admin') return 'TRUE';
  const d = col.replace(/\.owner_id$/, '');
  if (me.role === 'teamlead') {
    return `(${col} IS NULL OR ${col} = ${me.id} OR ${col} IN (SELECT id FROM staff WHERE parent_id = ${me.id}))`;
  }
  if (me.role === 'streamer') {
    return `(${col} = ${me.id} OR ${openToAll(d, col)})`;
  }
  return 'FALSE';
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

// Какие события считать депозитами: стримеру видны только первые (FTD), без додепов
const depTypes = (me: Staff): string => (me.role === 'streamer' ? "('ftd')" : "('ftd','dep')");

/** Админ всегда участвует в общих показателях: его лиды, регистрации, FTD, депозиты, комиссия, просмотры и воронка считаются как у стримера. Смены, часы и зарплата у админа не считаются */
async function syncAdminStreams(): Promise<void> {
  await db.query(`UPDATE staff SET streams = TRUE WHERE role = 'admin' AND NOT streams`);
}


/** Ответ, когда Telegram не принял сообщение клиенту. Код 422, а не 502: 502 Cloudflare подменяет своей страницей и текст ошибки теряется.
 *  Если клиент заблокировал или удалил бота, отмечаем это у лида */
async function tgSendFail(reply: FastifyReply, tgId: number, e: unknown, what: string) {
  const d = (e as { description?: string }).description ?? String(e);
  if (BLOCKED_RE.test(d)) {
    await markLeadBlocked(tgId).catch(() => {});
    return reply.code(422).send({ error: 'Клиент заблокировал или удалил бота: ' + what + ' не дойдёт, пока он снова не запустит бота' });
  }
  return reply.code(422).send({ error: 'Telegram не принял ' + what + ': ' + d });
}

export async function officeRoutes(app: FastifyInstance): Promise<void> {
  const need = (...roles: Role[]) => async (req: FastifyRequest, reply: FastifyReply) => {
    const me = await staffFromRequest(req);
    if (!me) return reply.code(401).send({ error: 'Требуется вход' });
    if (roles.length && !roles.includes(me.role)) return reply.code(403).send({ error: 'Нет доступа' });
    req.staff = me;
    // Админ смотрит глазами сотрудника: пароль и 2FA сотрудника менять нельзя, 2FA сотрудника не требуется
    if (me.actor) {
      if (/^\/api\/office\/profile\/(password|2fa)/.test(req.url)) return reply.code(403).send({ error: 'В режиме «как сотрудник» пароль и 2FA не меняются. Вернитесь к себе.' });
      return;
    }
    // Обязательная 2FA: пока не включена, пускаем только на /me, настройку 2FA и выход
    if (!me.totp && TOTP_REQUIRED.includes(me.role) && !/^\/api\/office\/(me|logout|profile\/2fa)/.test(req.url)) {
      return reply.code(403).send({ error: 'Включите двухфакторную защиту', code: 'totp_setup' });
    }
  };
  const auth = need();

  app.post('/login', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const login = str(body.login, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    const key = `${req.ip}|${login.toLowerCase()}`;
    if (loginBlocked(key)) return reply.code(429).send({ error: 'Слишком много попыток. Подождите 15 минут.' });

    const r = await db.query('SELECT id, password_hash, active, totp_secret FROM staff WHERE lower(login) = lower($1)', [login]);
    const row = r.rows[0];
    // Проверяем пароль даже если пользователя нет, чтобы время ответа не выдавало логины
    const ok = await verifyPassword(password, row?.password_hash ?? 'aa:bb');
    if (!row || !row.active || !ok) {
      loginFailed(key);
      return reply.code(401).send({ error: 'Неверный логин или пароль' });
    }
    if (row.totp_secret) {
      // Пароль верный, нужен второй шаг: код из приложения. Ключ попыток тот же (ip+login), пароль не сбрасывает счётчик
      const ch = randomBytes(24).toString('hex');
      await db.query(`INSERT INTO login_challenges (token_hash, staff_id, expires_at) VALUES ($1,$2, now() + interval '5 minutes')`, [sha256(ch), row.id]);
      await db.query('DELETE FROM login_challenges WHERE expires_at < now()');
      return { need_totp: true, challenge: ch };
    }
    loginOk(key);
    setSessionCookie(reply, await createSession(row.id));
    if (body.remember !== true) await forgetDevice(reply, req.cookies[DEVICE_COOKIE]);
    return { ok: true };
  });

  /** Код из приложения (одноразовый) или резервный код. true — код верный */
  const checkCode = async (st: { id: number; totp_secret: string; totp_last: unknown }, code: string): Promise<{ ok: boolean; recovery: boolean }> => {
    const step = verifyTotp(st.totp_secret, code);
    if (step !== null && step > Number(st.totp_last)) {
      // Одноразовость: тот же шаг второй раз не принимаем
      return { ok: (await db.query('UPDATE staff SET totp_last = $2 WHERE id = $1 AND totp_last < $2', [st.id, step])).rowCount === 1, recovery: false };
    }
    if (/^[0-9a-f]{5}-?[0-9a-f]{5}$/i.test(code)) {
      const h = sha256(code.toLowerCase().replace('-', ''));
      return { ok: (await db.query('UPDATE staff SET recovery_codes = array_remove(recovery_codes, $2) WHERE id = $1 AND $2 = ANY(recovery_codes)', [st.id, h])).rowCount === 1, recovery: true };
    }
    return { ok: false, recovery: false };
  };

  // «Запомнить меня»: на этом устройстве после выхода достаточно кода 2FA. Здесь — кто запомнен (для экрана входа)
  app.get('/login/device', async (req) => {
    const d = await deviceStaff(req.cookies[DEVICE_COOKIE]);
    return d ? { name: d.name, login: d.login, role: d.role } : {};
  });
  app.post('/login/device', async (req, reply) => {
    const d = await deviceStaff(req.cookies[DEVICE_COOKIE]);
    if (!d) { await forgetDevice(reply, req.cookies[DEVICE_COOKIE]); return reply.code(401).send({ error: 'Устройство больше не запомнено, войдите по логину и паролю', restart: true }); }
    const key = `${req.ip}|${d.login.toLowerCase()}`;
    if (loginBlocked(key)) return reply.code(429).send({ error: 'Слишком много попыток. Подождите 15 минут.' });
    const st = (await db.query('SELECT id, totp_secret, totp_last FROM staff WHERE id = $1', [d.id])).rows[0];
    const r = await checkCode(st, str(((req.body ?? {}) as Record<string, unknown>).code, 20));
    if (!r.ok) { loginFailed(key); return reply.code(401).send({ error: 'Неверный код' }); }
    loginOk(key);
    await db.query('UPDATE trusted_devices SET used_at = now() WHERE staff_id = $1', [d.id]);
    setSessionCookie(reply, await createSession(d.id));
    return { ok: true };
  });
  // «Сменить аккаунт»: забыть это устройство
  app.post('/login/device/forget', async (req, reply) => {
    await forgetDevice(reply, req.cookies[DEVICE_COOKIE]);
    return { ok: true };
  });

  // Второй шаг входа: код из приложения или резервный код
  app.post('/login/totp', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ch = typeof body.challenge === 'string' ? body.challenge : '';
    const code = str(body.code, 20);
    const bad = () => reply.code(401).send({ error: 'Неверный код' });
    const c = (await db.query(
      `UPDATE login_challenges SET tries = tries + 1 WHERE token_hash = $1 AND expires_at > now() AND tries < 5 RETURNING staff_id`,
      [sha256(ch)],
    )).rows[0];
    if (!c) return reply.code(401).send({ error: 'Время входа истекло, введите логин и пароль заново', restart: true });
    const st = (await db.query('SELECT id, login, active, totp_secret, totp_last, recovery_codes FROM staff WHERE id = $1', [c.staff_id])).rows[0];
    if (!st || !st.active || !st.totp_secret) return bad();
    const key = `${req.ip}|${String(st.login).toLowerCase()}`;
    if (loginBlocked(key)) return reply.code(429).send({ error: 'Слишком много попыток. Подождите 15 минут.' });
    const cc = await checkCode(st, code);
    const ok = cc.ok;
    if (!ok) {
      loginFailed(key);
      return bad();
    }
    loginOk(key);
    await db.query('DELETE FROM login_challenges WHERE token_hash = $1', [sha256(ch)]);
    setSessionCookie(reply, await createSession(st.id));
    if (body.remember === true) await rememberDevice(reply, st.id);
    else await forgetDevice(reply, req.cookies[DEVICE_COOKIE]);
    return { ok: true, recovery_left: st.recovery_codes.length - (cc.recovery ? 1 : 0) };
  });

  app.post('/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await destroySession(token);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  const NAV_ROLES: Role[] = ['streamer', 'teamlead', 'analyst', 'buyer'];
  // ----- Режим «как сотрудник»: админ выбирает сотрудника и видит Office его глазами, без пароля и 2FA -----
  // Решает настоящий владелец сессии: даже когда сейчас выбран стример, вернуться к себе или выбрать другого можно
  const realAdmin = async (req: FastifyRequest) => {
    const o = await sessionOwner(req);
    return o && o.role === 'admin' && o.totp ? o : null;
  };
  app.get('/act-as/staff', async (req, reply) => {
    const o = await realAdmin(req);
    if (!o) return reply.code(403).send({ error: 'Нет доступа' });
    const rows = (await db.query(
      `SELECT s.id, s.name, s.role, s.streams, p.name AS parent_name FROM staff s LEFT JOIN staff p ON p.id = s.parent_id
        WHERE s.active AND s.deleted_at IS NULL ORDER BY CASE s.role WHEN 'admin' THEN 0 WHEN 'teamlead' THEN 1 WHEN 'streamer' THEN 2 ELSE 3 END, s.name`,
    )).rows;
    return { me: o.id, actingAs: o.as_staff_id && o.as_staff_id !== o.id ? o.as_staff_id : null, staff: rows };
  });
  app.post('/act-as', async (req, reply) => {
    const o = await realAdmin(req);
    if (!o) return reply.code(403).send({ error: 'Нет доступа' });
    const raw = (req.body as any)?.staff_id;
    const id = raw === null || raw === undefined || raw === '' ? null : Number(raw);
    if (id !== null && id !== o.id) {
      if (!Number.isInteger(id) || !(await db.query('SELECT 1 FROM staff WHERE id = $1 AND active AND deleted_at IS NULL', [id])).rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
      await setSessionActAs(req, id);
      req.log.info({ admin: o.id, as: id }, 'Режим «как сотрудник»');
    } else await setSessionActAs(req, null);
    return { ok: true };
  });

  app.get('/me', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    // Владелец (в разделе «ТТ + Proxy» может всё, включая удаление)
    const ttLevel = await ttLevelOf(me);
    if (ttLevel === 'owner') Object.assign(me, { owner: true });
    Object.assign(me, { ttLevel }); // owner | lead (тимлид/админ: всё кроме удаления) | member (только присвоенное, менять лишь статус)
    // Стримеры, тимлидеры, аналитики и медиабайеры видят меню, которое для их роли настроил админ
    if (NAV_ROLES.includes(me.role)) {
      const d = (await db.query(`SELECT layout FROM nav_defaults WHERE role = $1`, [me.role])).rows[0];
      if (d || me.role === 'streamer') return { ...me, nav_layout: d?.layout ?? null };
    }
    // Админы видят одно общее меню: его настраивает любой из админов
    if (me.role === 'admin') {
      const d = (await db.query(`SELECT layout FROM nav_defaults WHERE role = 'admin'`)).rows[0];
      if (d) return { ...me, nav_layout: d.layout };
    }
    return me;
  });

  // Своя карточка: личные данные и реквизиты выплат
  app.get('/profile', { preHandler: auth }, async (req) => {
    const r = await db.query(`SELECT ${STAFF_CARD_COLS} FROM staff WHERE id = $1`, [req.staff!.id]);
    return { ...r.rows[0], payout_methods: PAYOUT_METHODS };
  });
  app.patch('/profile', { preHandler: auth }, async (req, reply) => {
    const f = cardFields((req.body ?? {}) as Record<string, unknown>);
    if ('error' in f) return reply.code(400).send({ error: f.error });
    const keys = Object.keys(f.cols);
    const keys2 = Object.keys(f.cols);
    if (!keys2.length) return { ok: true };
    await db.query(`UPDATE staff SET ${keys2.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [req.staff!.id, ...keys2.map((k) => f.cols[k])]);
    return { ok: true };
  });
  // Боковое меню: порядок, папки, значки. layout = null сбрасывает на стандартное
  const cleanNav = (lay: unknown): { error: string } | { layout: unknown } => {
    const ICON = /^[a-z0-9_-]{1,24}$/;
    const KEY = /^[a-z0-9_-]{1,24}$/;
    const err = { error: 'Неверная раскладка меню' };
    if (!lay || typeof lay !== 'object' || !Array.isArray((lay as any).nodes) || (lay as any).nodes.length > 60) return err;
    const nodes: unknown[] = [];
    for (const n of (lay as any).nodes) {
      if (n?.t === 'i') {
        if (!KEY.test(String(n.k))) return err;
        nodes.push({ t: 'i', k: String(n.k), ...(n.icon && ICON.test(String(n.icon)) ? { icon: String(n.icon) } : {}) });
      } else if (n?.t === 'f') {
        if (!KEY.test(String(n.id)) || !Array.isArray(n.items) || n.items.length > 40) return err;
        const items: unknown[] = [];
        for (const it of n.items) {
          if (!KEY.test(String(it?.k))) return err;
          items.push({ k: String(it.k), ...(it.icon && ICON.test(String(it.icon)) ? { icon: String(it.icon) } : {}) });
        }
        nodes.push({ t: 'f', id: String(n.id), title: str(n.title, 30) || 'Папка', icon: ICON.test(String(n.icon)) ? String(n.icon) : 'folder', items });
      } else return err;
    }
    return { layout: { v: 1, nodes } };
  };
  app.put('/profile/nav', { preHandler: auth }, async (req, reply) => {
    const lay = ((req.body ?? {}) as Record<string, unknown>).layout;
    const shared = req.staff!.role === 'admin'; // у админов меню общее на всех
    if (lay === null) {
      if (shared) await db.query(`DELETE FROM nav_defaults WHERE role = 'admin'`);
      await db.query(shared ? 'UPDATE staff SET nav_layout = NULL WHERE role = $1' : 'UPDATE staff SET nav_layout = NULL WHERE id = $1', [shared ? 'admin' : req.staff!.id]);
      return { ok: true };
    }
    const c = cleanNav(lay);
    if ('error' in c) return reply.code(400).send({ error: c.error });
    if (shared) await db.query(`INSERT INTO nav_defaults (role, layout) VALUES ('admin', $1::jsonb) ON CONFLICT (role) DO UPDATE SET layout = EXCLUDED.layout`, [JSON.stringify(c.layout)]);
    else await db.query('UPDATE staff SET nav_layout = $2::jsonb WHERE id = $1', [req.staff!.id, JSON.stringify(c.layout)]);
    return { ok: true };
  });
  // Меню ролей настраивает админ: одна раскладка на роль (стримеры, тимлидеры, аналитики, медиабайеры)
  app.get<{ Params: { role: string } }>('/nav/:role', { preHandler: need('admin') }, async (req, reply) => {
    if (!NAV_ROLES.includes(req.params.role as Role)) return reply.code(404).send({ error: 'Нет такой роли' });
    return { layout: (await db.query(`SELECT layout FROM nav_defaults WHERE role = $1`, [req.params.role])).rows[0]?.layout ?? null };
  });
  app.put<{ Params: { role: string } }>('/nav/:role', { preHandler: need('admin') }, async (req, reply) => {
    const role = req.params.role;
    if (!NAV_ROLES.includes(role as Role)) return reply.code(404).send({ error: 'Нет такой роли' });
    const lay = ((req.body ?? {}) as Record<string, unknown>).layout;
    if (lay === null) {
      await db.query(`DELETE FROM nav_defaults WHERE role = $1`, [role]);
      return { ok: true };
    }
    const c = cleanNav(lay);
    if ('error' in c) return reply.code(400).send({ error: c.error });
    await db.query(`INSERT INTO nav_defaults (role, layout) VALUES ($1, $2::jsonb) ON CONFLICT (role) DO UPDATE SET layout = EXCLUDED.layout`, [role, JSON.stringify(c.layout)]);
    return { ok: true };
  });

  // Смена своего пароля: нужен текущий
  app.post('/profile/password', { preHandler: auth }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = typeof b.current_password === 'string' ? b.current_password : '';
    const next = typeof b.new_password === 'string' ? b.new_password : '';
    if (next.length < 8) return reply.code(400).send({ error: 'Новый пароль не короче 8 символов' });
    const row = (await db.query('SELECT password_hash FROM staff WHERE id = $1', [req.staff!.id])).rows[0];
    if (!row || !(await verifyPassword(cur, row.password_hash))) return reply.code(403).send({ error: 'Текущий пароль неверный' });
    await db.query('UPDATE staff SET password_hash = $2 WHERE id = $1', [req.staff!.id, await hashPassword(next)]);
    return { ok: true };
  });
  // 2FA: статус, настройка (секрет + QR), включение по первому коду, отключение, сброс админом
  app.get('/profile/2fa', { preHandler: auth }, async (req) => {
    const r = (await db.query('SELECT totp_secret IS NOT NULL AS on, cardinality(recovery_codes) AS left FROM staff WHERE id = $1', [req.staff!.id])).rows[0];
    return { enabled: r.on, recovery_left: r.left, required: TOTP_REQUIRED.includes(req.staff!.role) };
  });
  app.post('/profile/2fa/setup', { preHandler: auth }, async (req, reply) => {
    if (req.staff!.totp) return reply.code(400).send({ error: 'Двухфакторная защита уже включена' });
    // Повторный вызов (обновили страницу) отдаёт тот же секрет: уже отсканированный QR остаётся рабочим
    const prev = (await db.query('SELECT totp_pending FROM staff WHERE id = $1', [req.staff!.id])).rows[0]?.totp_pending as string | null;
    const secret = prev || newSecret();
    if (!prev) await db.query('UPDATE staff SET totp_pending = $2 WHERE id = $1', [req.staff!.id, secret]);
    const uri = otpUri(secret, req.staff!.login);
    return { secret, uri, qr: await QRCode.toString(uri, { type: 'svg', margin: 1, width: 200 }) };
  });
  app.post('/profile/2fa/enable', { preHandler: auth }, async (req, reply) => {
    const code = str(((req.body ?? {}) as Record<string, unknown>).code, 20);
    const st = (await db.query('SELECT totp_pending FROM staff WHERE id = $1', [req.staff!.id])).rows[0];
    if (!st?.totp_pending) return reply.code(400).send({ error: 'Начните настройку заново' });
    const step = verifyTotp(st.totp_pending, code);
    if (step === null) return reply.code(400).send({ error: 'Неверный код. Проверьте время на телефоне и попробуйте ещё раз.' });
    const codes = newRecoveryCodes();
    await db.query(
      `UPDATE staff SET totp_secret = totp_pending, totp_pending = NULL, totp_last = $2, recovery_codes = $3 WHERE id = $1`,
      [req.staff!.id, step, codes.map((c) => sha256(c.replace('-', '')))],
    );
    return { ok: true, recovery_codes: codes };
  });
  app.post('/profile/2fa/disable', { preHandler: auth }, async (req, reply) => {
    if (TOTP_REQUIRED.includes(req.staff!.role)) return reply.code(403).send({ error: 'Для вашей роли двухфакторная защита обязательна' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const st = (await db.query('SELECT password_hash, totp_secret FROM staff WHERE id = $1', [req.staff!.id])).rows[0];
    const pw = typeof b.password === 'string' ? b.password : '';
    if (!st?.totp_secret || !(await verifyPassword(pw, st.password_hash))) return reply.code(403).send({ error: 'Неверный пароль' });
    if (verifyTotp(st.totp_secret, str(b.code, 20)) === null) return reply.code(403).send({ error: 'Неверный код' });
    await db.query(`UPDATE staff SET totp_secret = NULL, totp_pending = NULL, recovery_codes = '{}', totp_last = 0 WHERE id = $1`, [req.staff!.id]);
    return { ok: true };
  });
  // Админ выдаёт сотруднику новый случайный пароль (виден один раз в ответе; в базе остаётся только хэш)
  app.post<{ Params: { id: string } }>('/staff/:id/password/generate', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'Неверный id' });
    if (id === req.staff!.id) return reply.code(400).send({ error: 'Свой пароль меняйте в карточке: нужен текущий' });
    const ABC = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const password = Array.from({ length: 12 }, () => ABC[randomInt(ABC.length)]).join('');
    const r = await db.query('UPDATE staff SET password_hash = $2 WHERE id = $1', [id, await hashPassword(password)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    await db.query('DELETE FROM sessions WHERE staff_id = $1', [id]);
    return { password };
  });
  // Админ сбрасывает 2FA сотруднику, потерявшему телефон: тот при входе настроит её заново
  app.post<{ Params: { id: string } }>('/staff/:id/2fa/reset', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'Неверный id' });
    if (id === req.staff!.id) return reply.code(400).send({ error: 'Свою 2FA админ сбрасывает через сервер' });
    await db.query(`UPDATE staff SET totp_secret = NULL, totp_pending = NULL, recovery_codes = '{}', totp_last = 0 WHERE id = $1`, [id]);
    await db.query('DELETE FROM sessions WHERE staff_id = $1', [id]);
    return { ok: true };
  });
  // Карточка любого сотрудника для админа
  app.get<{ Params: { id: string } }>('/staff/:id/card', { preHandler: need('admin') }, async (req, reply) => {
    const r = await db.query(`SELECT ${STAFF_CARD_COLS} FROM staff WHERE id = $1`, [Number(req.params.id)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    return { ...r.rows[0], payout_methods: PAYOUT_METHODS };
  });

  // Сводка для дашборда
  app.get<{ Querystring: { from?: string; to?: string } }>('/stats', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    // Период (по Киеву): лиды, пришедшие за эти даты, клики и деньги за них. Без периода считаем всё время
    const D = /^\d{4}-\d{2}-\d{2}$/;
    let range: [string, string] | null = null;
    if (D.test(String(req.query.from)) && D.test(String(req.query.to))) {
      range = String(req.query.from) <= String(req.query.to) ? [String(req.query.from), String(req.query.to)] : [String(req.query.to), String(req.query.from)];
    }
    const TZ = 'Europe/Kyiv';
    const leads = await db.query(
      `SELECT ${funnelStageEv('d', 'ev')} AS status, count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')} WHERE d.lead_role = 'lead' AND ${ownerScope(me, 'd.owner_id')}
         ${range ? `AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date` : ''} GROUP BY 1`,
      (range ?? []) as string[],
    );
    // Отвал отдельным показателем: лиды, пришедшие за период, со статусом «Отвал» сейчас (в том числе заблокировавшие бота)
    const churnedN = Number((await db.query(
      `SELECT count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')} WHERE d.lead_role = 'lead' AND d.status = 'churned' AND ${funnelStageEv('d', 'ev')} IN ('ftd','active') AND ${ownerScope(me, 'd.owner_id')}
         ${range ? `AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date` : ''}`,
      (range ?? []) as string[],
    )).rows[0].n);
    const clicks = range
      ? await db.query(
          `SELECT count(*)::int AS n FROM link_clicks c JOIN links l ON l.id = c.link_id
            WHERE ${ownerScope(me, 'l.owner_id')} AND (c.at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date`,
          range,
        )
      : await db.query(`SELECT coalesce(sum(clicks),0)::int AS n FROM links WHERE ${ownerScope(me, 'owner_id')}`);
    const money = await db.query(
      `SELECT e.type, coalesce(sum(e.amount),0)::float AS s
         FROM events e JOIN leads d ON d.tg_id = e.tg_id
        WHERE e.type IN ('ftd','dep','wd','comm') AND d.lead_role = 'lead' AND ${ownerScope(me, 'd.owner_id')}
          ${range ? `AND (e.created_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date` : ''} GROUP BY e.type`,
      (range ?? []) as string[],
    );
    const m: Record<string, number> = {};
    for (const x of money.rows) m[x.type] = x.s;
    const by: Record<string, number> = {};
    for (const x of leads.rows) by[x.status] = x.n;
    return {
      byStatus: by,
      churned: churnedN,
      total: Object.values(by).reduce((a, b) => a + b, 0),
      clicks: clicks.rows[0].n,
      // Стример видит только первые депозиты (без додепов и выводов)
      deposits: (m.ftd ?? 0) + (me.role === 'streamer' ? 0 : (m.dep ?? 0)),
      withdrawals: me.role === 'streamer' ? 0 : (m.wd ?? 0),
      // Комиссия партнёрки видна только админу
      commission: me.role === 'admin' ? (m.comm ?? 0) : null,
    };
  });

  // Люди команды
  app.get('/staff', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    const scope =
      me.role === 'admin' ? 'TRUE' : me.role === 'teamlead' ? `(id = ${me.id} OR parent_id = ${me.id})` : `id = ${me.id}`;
    const r = await db.query(
      `SELECT id, login, name, role, parent_id, rate_ftd, rate_percent, active, created_at,
              po_campaign, po_promo, po_promo_note, po_link, po_link_ru, tg_username, tg_link, live_channel, streams, (totp_secret IS NOT NULL) AS totp,
              to_char(birth_date, 'YYYY-MM-DD') AS birth_date, city
         FROM staff WHERE ${scope} AND deleted_at IS NULL ORDER BY id`,
    );
    return r.rows;
  });

  app.post('/staff', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const login = str(b.login, 40);
    const password = typeof b.password === 'string' ? b.password : '';
    const name = str(b.name, 80);
    let role = str(b.role, 20) as Role;
    let parentId: number | null = b.parent_id ? Number(b.parent_id) : null;

    if (!LOGIN.test(login)) return reply.code(400).send({ error: 'Логин: 3–40 символов, латиница, цифры, . _ -' });
    if (password.length < 8) return reply.code(400).send({ error: 'Пароль не короче 8 символов' });
    if (!name) return reply.code(400).send({ error: 'Укажите имя' });
    if (!ROLES.includes(role)) return reply.code(400).send({ error: 'Неизвестная роль' });

    if (me.role === 'teamlead') {
      role = 'streamer';
      parentId = me.id;
    } else if (parentId !== null) {
      const p = await db.query(`SELECT 1 FROM staff WHERE id = $1 AND role IN ('teamlead','admin')`, [parentId]);
      if (!p.rowCount) return reply.code(400).send({ error: 'Тимлидер: админ или тимлидер' });
    }

    try {
      const r = await db.query(
        `INSERT INTO staff (login, password_hash, name, role, parent_id, rate_ftd, rate_percent)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [login, await hashPassword(password), name, role, parentId, num(b.rate_ftd), num(b.rate_percent)],
      );
      await syncAdminStreams();
      return { id: r.rows[0].id };
    } catch (e: any) {
      if (e.code === '23505') return reply.code(409).send({ error: 'Такой логин уже есть' });
      throw e;
    }
  });

  // Удаление сотрудника: в истории он остаётся (его лиды, выплаты, сообщения), но пропадает из списков и больше не войдёт.
  // Логин освобождается, его можно отдать новому сотруднику
  app.delete<{ Params: { id: string } }>('/staff/:id', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    if (id === req.staff!.id) return reply.code(400).send({ error: 'Себя удалить нельзя' });
    const r = await db.query(
      `UPDATE staff SET active = FALSE, deleted_at = now(), login = login || '~удалён' || id, totp_secret = NULL, po_campaign_was = po_campaign, po_campaign = NULL WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [id],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    await db.query('UPDATE staff SET parent_id = NULL WHERE parent_id = $1', [id]);
    await db.query('DELETE FROM sessions WHERE staff_id = $1', [id]).catch(() => {});
    return { ok: true };
  });

  // Удалённые сотрудники: данные их целы, можно вернуть
  app.get('/staff/deleted', { preHandler: need('admin') }, async () =>
    (await db.query(
      `SELECT s.id, s.name, s.role, regexp_replace(s.login, '~удалён' || s.id || '$', '') AS login, s.deleted_at, s.po_campaign_was, p.name AS parent_name,
              (SELECT count(*)::int FROM leads l WHERE l.owner_id = s.id) AS leads,
              (SELECT count(*)::int FROM shift_reports r WHERE r.staff_id = s.id AND r.status = 'approved') AS shifts
         FROM staff s LEFT JOIN staff p ON p.id = s.parent_id AND p.deleted_at IS NULL
        WHERE s.deleted_at IS NOT NULL ORDER BY s.deleted_at DESC`)).rows);

  // Передать всех лидов (и ссылки) сотрудника другому — при увольнении. Всё, что было до передачи (рег, FTD, депозиты, комиссии),
  // остаётся в зарплате и статистике прежнего владельца (events.credit_to), новое — у нового
  app.get<{ Params: { id: string } }>('/staff/:id/transfer', { preHandler: need('admin') }, async (req) =>
    (await db.query(`SELECT (SELECT count(*)::int FROM leads WHERE owner_id = $1) AS leads, (SELECT count(*)::int FROM links WHERE owner_id = $1) AS links`, [Number(req.params.id)])).rows[0]);
  app.post<{ Params: { id: string } }>('/staff/:id/transfer', { preHandler: need('admin') }, async (req, reply) => {
    const me = req.staff!;
    const id = Number(req.params.id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const to = Number(b.to);
    if (!Number.isInteger(to) || to === id) return reply.code(400).send({ error: 'Выберите, кому передать лидов' });
    const from = (await db.query('SELECT name FROM staff WHERE id = $1', [id])).rows[0];
    const dst = (await db.query('SELECT name FROM staff WHERE id = $1 AND active AND deleted_at IS NULL', [to])).rows[0];
    if (!from || !dst) return reply.code(404).send({ error: 'Сотрудник не найден' });
    const r = await db.query(
      `WITH m AS (UPDATE leads SET owner_id = $2, taken_from = NULL, owner_since = now() WHERE owner_id = $1 RETURNING tg_id),
            ev AS (UPDATE events e SET credit_to = $1 FROM m WHERE e.tg_id = m.tg_id AND e.credit_to IS NULL),
            lg AS (INSERT INTO lead_log (tg_id, kind, text, staff_id) SELECT tg_id, 'owner', $3, $4 FROM m),
            ln AS (UPDATE links SET owner_id = $2 WHERE owner_id = $1 AND $5::boolean RETURNING id)
       SELECT (SELECT count(*)::int FROM m) AS leads, (SELECT count(*)::int FROM ln) AS links`,
      [id, to, `${me.name} передал всех лидов: ${from.name} → ${dst.name}`, me.id, b.links === true],
    );
    return { ok: true, ...r.rows[0], to: dst.name };
  });

  // Вернуть удалённого: прежний логин и код кампании — если их за это время никто не занял
  app.post<{ Params: { id: string } }>('/staff/:id/restore', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const s = (await db.query(`SELECT name, po_campaign_was AS code, regexp_replace(login, '~удалён' || id || '$', '') AS login FROM staff WHERE id = $1 AND deleted_at IS NOT NULL`, [id])).rows[0] as { name: string; code: string | null; login: string } | undefined;
    if (!s) return reply.code(404).send({ error: 'Среди удалённых такого сотрудника нет' });
    const loginBusy = Boolean((await db.query('SELECT 1 FROM staff WHERE login = $1 AND id <> $2', [s.login, id])).rowCount);
    const login = loginBusy ? `${s.login.slice(0, 32)}_${id}` : s.login;
    const codeBusy = s.code ? ((await db.query('SELECT name FROM staff WHERE lower(po_campaign) = lower($1) AND id <> $2', [s.code, id])).rows[0]?.name as string | undefined) : undefined;
    await db.query(
      `UPDATE staff SET active = TRUE, deleted_at = NULL, login = $2, po_campaign = $3, po_campaign_was = NULL,
              parent_id = (SELECT p.id FROM staff p WHERE p.id = staff.parent_id AND p.deleted_at IS NULL) WHERE id = $1`,
      [id, login, s.code && !codeBusy ? s.code : null],
    );
    await syncAdminStreams();
    return { ok: true, name: s.name, login, loginBusy, code: s.code, codeBusy: codeBusy ?? null };
  });

  app.patch<{ Params: { id: string } }>('/staff/:id', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sets: string[] = [];
    const vals: unknown[] = [];
    const add = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.name !== undefined) {
      const nm = str(b.name, 80);
      if (!nm) return reply.code(400).send({ error: 'Имя не может быть пустым' });
      add('name', nm);
    }
    if (b.active !== undefined) add('active', Boolean(b.active));
    // Роль в Office (что человек видит и может): себе не меняем, последнего админа не разжалуем
    if (b.role !== undefined) {
      const role = String(b.role);
      if (!['admin', 'teamlead', 'streamer', 'buyer', 'analyst'].includes(role)) return reply.code(400).send({ error: 'Неизвестная роль' });
      if (id === req.staff!.id) return reply.code(400).send({ error: 'Свою роль поменять нельзя' });
      const cur = (await db.query('SELECT role FROM staff WHERE id = $1', [id])).rows[0];
      if (cur?.role === 'admin' && role !== 'admin') {
        const admins = Number((await db.query(`SELECT count(*)::int AS n FROM staff WHERE role = 'admin' AND active AND deleted_at IS NULL`)).rows[0].n);
        if (admins <= 1) return reply.code(400).send({ error: 'Это последний админ' });
      }
      add('role', role);
      // Аналитик и медиабайер эфиры не ведут: из списка «Стримеры», смен и KPI убираем; админ снова ведёт эфиры
      if (role === 'analyst' || role === 'buyer') add('streams', false);
      else if (role === 'admin' || role === 'streamer') add('streams', true);
    }
    if (b.rate_ftd !== undefined) add('rate_ftd', num(b.rate_ftd));
    if (b.rate_percent !== undefined) add('rate_percent', num(b.rate_percent));
    if (b.parent_id !== undefined) {
      const pid = b.parent_id ? Number(b.parent_id) : null;
      if (pid !== null) {
        if (pid === id) return reply.code(400).send({ error: 'Нельзя назначить сотрудника самому себе' });
        const t = await db.query(`SELECT 1 FROM staff WHERE id = $1 AND role IN ('teamlead','admin')`, [pid]);
        if (!t.rowCount) return reply.code(400).send({ error: 'Тимлидер не найден' });
      }
      add('parent_id', pid);
    }
    const link = (v: unknown): string | null | undefined => {
      if (v === undefined) return undefined;
      const t = str(v, 600);
      if (!t) return null;
      return /^https:\/\/[^\s]+$/.test(t) ? t : undefined;
    };
    const cf = cardFields(b);
    if ('error' in cf) return reply.code(400).send({ error: cf.error });
    for (const [k, v] of Object.entries(cf.cols)) add(k, v);
    if (b.tg_username !== undefined) {
      // Можно вставить ник (@daria_manager) или ссылку (https://t.me/daria_manager, t.me/daria_manager?..., tg://resolve?domain=...): храним ник
      const raw = str(b.tg_username, 200).trim();
      const m = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/([A-Za-z0-9_]+)/i.exec(raw) ?? /^tg:\/\/resolve\?domain=([A-Za-z0-9_]+)/i.exec(raw);
      const u = (m ? m[1] : raw).replace(/^@/, '');
      if (u && !/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(u)) return reply.code(400).send({ error: 'Telegram менеджера: вставьте ссылку https://t.me/ник или ник, например daria_manager' });
      add('tg_username', u || null);
      // Ссылка сохраняется как вписана (только https, у tg:// и t.me без протокола приводим к https://t.me/ник); для ника — https://t.me/ник
      add('tg_link', !u ? null : /^https:\/\//i.test(raw) && m ? raw : 'https://t.me/' + u);
    }
    if (b.live_channel !== undefined) {
      const raw = str(b.live_channel, 80);
      const ch = raw ? normChannel(raw) : '';
      if (raw && !ch) return reply.code(400).send({ error: 'Канал: @имя_канала, ссылка t.me/имя или числовой id вида -1001234567890' });
      add('live_channel', ch || null);
    }
    if (b.po_campaign !== undefined) {
      const c = str(b.po_campaign, 40);
      if (c && !/^[a-zA-Z0-9_-]{1,40}$/.test(c)) return reply.code(400).send({ error: 'Код кампании: латиница, цифры, - и _' });
      add('po_campaign', c || null);
    }
    if (b.po_promo !== undefined) {
      const c = str(b.po_promo, 30);
      if (c && !/^[a-zA-Z0-9]{1,30}$/.test(c)) return reply.code(400).send({ error: 'Промокод: латиница и цифры' });
      add('po_promo', c || null);
    }
    if (b.po_promo_note !== undefined) add('po_promo_note', str(b.po_promo_note, 60) || null);
    for (const k of ['po_link', 'po_link_ru'] as const) {
      const v = link(b[k]);
      if (b[k] !== undefined && v === undefined) return reply.code(400).send({ error: 'Ссылка должна начинаться с https://' });
      if (v !== undefined) add(k, v);
    }
    if (typeof b.password === 'string' && b.password) {
      if (b.password.length < 8) return reply.code(400).send({ error: 'Пароль не короче 8 символов' });
      add('password_hash', await hashPassword(b.password));
    }
    if (!sets.length) return reply.code(400).send({ error: 'Нечего менять' });
    vals.push(id);
    let r;
    try {
      r = await db.query(`UPDATE staff SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id`, vals);
    } catch (e: any) {
      if (e.code === '23505') {
        const h = (await db.query('SELECT name, active FROM staff WHERE lower(po_campaign) = lower($1) AND id <> $2', [str(b.po_campaign, 40), id])).rows[0] as { name: string; active: boolean } | undefined;
        return reply.code(409).send({ error: h ? `Такой код кампании уже у сотрудника: ${h.name}${h.active ? '' : ' (отключён)'}` : 'Такой код кампании уже у другого человека' });
      }
      throw e;
    }
    if (!r.rowCount) return reply.code(404).send({ error: 'Не найден' });
    await syncAdminStreams();
    if (b.active === false || b.password) await db.query('DELETE FROM sessions WHERE staff_id = $1', [id]);
    return { ok: true };
  });

  // Ссылки с результатами по каждой
  // Статистика ссылок за период (даты по Киеву; без периода за всё время). Всё считается после сброса ссылки (reset_at):
  // клики по журналу кликов, старты по дате прихода лида, регистрации, FTD, депозиты и комиссия по дате события.
  // «По источникам» складывается из тех же строк, поэтому суммы в двух таблицах всегда совпадают
  const linkStats = async (me: Staff, q: { from?: string; to?: string }) => {
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const from = DATE_RE.test(String(q.from)) ? String(q.from) : null;
    const to = DATE_RE.test(String(q.to)) ? String(q.to) : null;
    const KY = "'Europe/Kyiv'";
    // Те же дни по Киеву, но границами времени: так работает индекс по дате (клики, события)
    const inR = (col: string) => `($1::date IS NULL OR ${col} >= ($1::date::timestamp AT TIME ZONE ${KY})) AND ($2::date IS NULL OR ${col} < (($2::date + 1)::timestamp AT TIME ZONE ${KY}))`;
    const after = (col: string) => `${col} >= coalesce(l.reset_at, '-infinity')`;
    const lead = `d.link_id = l.id AND d.lead_role = 'lead' AND ${after('d.created_at')}`;
    const ev = (types: string) => `FROM events e JOIN leads d ON d.tg_id = e.tg_id WHERE ${lead} AND ${after('e.created_at')} AND ${inR('e.created_at')} AND e.type IN ${types}`;
    const showComm = me.role !== 'streamer' && me.role !== 'teamlead';
    const r = await db.query(
      `SELECT l.id, l.slug, l.source, l.campaign, l.created_at, l.parent_id, l.token, s.name AS owner_name, l.owner_id,
              coalesce((SELECT p.rotate FROM links p WHERE p.id = l.parent_id), l.rotate) AS rotate,
              (SELECT coalesce(json_agg(json_build_object('id', ps.id, 'name', ps.name) ORDER BY ps.id), '[]'::json) FROM link_pool lp JOIN staff ps ON ps.id = lp.staff_id WHERE lp.link_id = coalesce(l.parent_id, l.id)) AS pool,
              ${from || to ? `(SELECT count(*)::int FROM link_clicks c WHERE c.link_id = l.id AND ${after('c.at')} AND ${inR('c.at')})` : 'l.clicks'} AS clicks,
              (SELECT count(*)::int FROM leads d WHERE ${lead} AND ${inR('d.created_at')}) AS starts,
              (SELECT count(DISTINCT e.tg_id)::int ${ev("('reg')")}) AS regs,
              (SELECT count(DISTINCT e.tg_id)::int ${ev("('ftd')")}) AS ftds,
              coalesce((SELECT sum(e.amount) ${ev(depTypes(me))}), 0)::float AS deposits,
              ${showComm ? `coalesce((SELECT sum(e.amount) ${ev("('comm')")}), 0)::float` : '0::float'} AS commission
         FROM links l JOIN staff s ON s.id = l.owner_id
        WHERE ${ownerScope(me, 'l.owner_id')} ORDER BY coalesce(l.parent_id, l.id) DESC, (l.parent_id IS NOT NULL), l.id DESC`,
      [from, to],
    );
    // Комиссия партнёрки видна только админу
    if (me.role !== 'admin') for (const x of r.rows) x.commission = null;
    return r.rows as any[];
  };
  app.get<{ Querystring: { from?: string; to?: string } }>('/links', { preHandler: auth }, async (req) => linkStats(req.staff!, req.query));

  // Аналитика одной ссылки: клики по дням, платформы, источники переходов, устройства, браузеры, страны, города и последние клики
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>('/links/:id/analytics', { preHandler: auth }, async (req, reply) => {
    const me = req.staff!;
    const id = Number(req.params.id);
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    const l = (
      await db.query(
        `SELECT l.id, l.slug, l.source, l.clicks, l.created_at, s.name AS owner_name FROM links l JOIN staff s ON s.id = l.owner_id WHERE l.id = $1 AND ${ownerScope(me, 'l.owner_id')}`,
        [id],
      )
    ).rows[0];
    if (!l) return reply.code(404).send({ error: 'Ссылка не найдена' });
    const TZ2 = 'Europe/Kyiv';
    const win = `c.link_id = $1 AND (c.at AT TIME ZONE '${TZ2}')::date > (now() AT TIME ZONE '${TZ2}')::date - $2::int`;
    const group = async (col: string, lim = 10) =>
      (await db.query(`SELECT coalesce(c.${col}, 'Неизвестно') AS k, count(*)::int AS n FROM link_clicks c WHERE ${win} GROUP BY 1 ORDER BY n DESC, k LIMIT ${lim}`, [id, days])).rows;
    const series = (
      await db.query(
        `SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(x.n, 0)::int AS n
           FROM generate_series((now() AT TIME ZONE '${TZ2}')::date - ($2::int - 1), (now() AT TIME ZONE '${TZ2}')::date, '1 day') d
           LEFT JOIN (SELECT (c.at AT TIME ZONE '${TZ2}')::date AS dd, count(*) AS n FROM link_clicks c WHERE c.link_id = $1 GROUP BY 1) x ON x.dd = d
          ORDER BY d`,
        [id, days],
      )
    ).rows;
    const total = (await db.query(`SELECT count(*)::int AS n FROM link_clicks c WHERE ${win}`, [id, days])).rows[0].n as number;
    const best = (await db.query(`SELECT to_char((c.at AT TIME ZONE '${TZ2}')::date, 'YYYY-MM-DD') AS day, count(*)::int AS n FROM link_clicks c WHERE c.link_id = $1 GROUP BY 1 ORDER BY n DESC, day DESC LIMIT 1`, [id])).rows[0] ?? null;
    const last = (await db.query('SELECT max(at) AS at FROM link_clicks WHERE link_id = $1', [id])).rows[0].at;
    const cities = (
      await db.query(`SELECT c.city AS k, max(c.country) AS country, count(*)::int AS n FROM link_clicks c WHERE ${win} AND c.city IS NOT NULL GROUP BY c.city ORDER BY n DESC, k LIMIT 10`, [id, days])
    ).rows;
    const recent = (
      await db.query(`SELECT c.at, c.country, c.city, c.device, c.os, c.browser, c.referrer FROM link_clicks c WHERE c.link_id = $1 ORDER BY c.id DESC LIMIT 50`, [id])
    ).rows;
    return {
      link: { id: l.id, slug: l.slug, source: l.source, owner_name: l.owner_name, created_at: l.created_at, clicks_total: l.clicks, last_click: last },
      days, total, best,
      series,
      platforms: await group('os'),
      referrers: await group('referrer'),
      devices: await group('device'),
      browsers: await group('browser'),
      countries: await group('country', 10),
      cities,
      recent,
    };
  });

  // Самая ранняя дата в данных (по Киеву): нужна кнопке «За всё время» в выборе периода
  app.get('/range-start', { preHandler: auth }, async () => {
    const r = await db.query(
      `SELECT to_char(least(
          (SELECT min(created_at AT TIME ZONE 'Europe/Kyiv') FROM events),
          (SELECT min(created_at AT TIME ZONE 'Europe/Kyiv') FROM leads),
          (SELECT min(day)::timestamp FROM shift_reports),
          (SELECT min(day)::timestamp FROM expenses)), 'YYYY-MM-DD') AS d`,
    );
    return { from: r.rows[0].d ?? null };
  });

  // Итоги по источникам: все ссылки с одним и тем же источником складываются вместе
  app.get<{ Querystring: { from?: string; to?: string } }>('/sources', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    const by = new Map<string, any>();
    for (const l of await linkStats(me, req.query)) {
      const k = (l.source ?? '').trim() || 'Без источника';
      const x = by.get(k) ?? { source: k, links: 0, clicks: 0, starts: 0, regs: 0, ftds: 0, deposits: 0, commission: me.role === 'admin' ? 0 : null };
      x.links++;
      for (const f of ['clicks', 'starts', 'regs', 'ftds', 'deposits'] as const) x[f] += Number(l[f]) || 0;
      if (x.commission !== null) x.commission += Number(l.commission) || 0;
      by.set(k, x);
    }
    const out = [...by.values()].map((x) => ({ ...x, deposits: Math.round(x.deposits * 100) / 100, commission: x.commission === null ? null : Math.round(x.commission * 100) / 100 }));
    return out.sort((a, b) => b.deposits - a.deposits || b.clicks - a.clicks);
  });

  // Ссылки выдаёт только админ (в разделе «Сотрудники»)
  // Владелец «Случайно»: список сотрудников, между которыми по очереди раздаются лиды (не пустой, только существующие активные)
  const readPool = async (v: unknown): Promise<number[] | string> => {
    const ids = [...new Set((Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return 'Отметьте хотя бы одного сотрудника, кому раздавать лидов';
    const ok = (await db.query(`SELECT id FROM staff WHERE id = ANY($1::int[]) AND role = 'streamer' AND active AND deleted_at IS NULL`, [ids])).rows.map((x) => x.id as number);
    return ok.length ? ok : 'Отметьте хотя бы одного активного стримера';
  };
  const savePool = async (linkId: number, ids: number[]) => {
    await db.query('DELETE FROM link_pool WHERE link_id = $1', [linkId]);
    await db.query('INSERT INTO link_pool (link_id, staff_id) SELECT $1, unnest($2::int[])', [linkId, ids]);
  };
  // Редактирование ссылки: источник и владелец (сотрудник или «Случайно» со списком). Касается новых лидов, уже пришедшие остаются у своих владельцев.
  // Дочерние ссылки (…/код) берут источник и владельца основной
  app.patch<{ Params: { id: string } }>('/links/:id', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!(await db.query('SELECT 1 FROM links WHERE id = $1 AND parent_id IS NULL', [id])).rowCount) return reply.code(404).send({ error: 'Ссылка не найдена' });
    if (b.source !== undefined) await db.query('UPDATE links SET source = $2 WHERE id = $1 OR parent_id = $1', [id, str(b.source, 60) || null]);
    if (b.owner_id === 'random') {
      const pool = await readPool(b.pool);
      if (typeof pool === 'string') return reply.code(400).send({ error: pool });
      await db.query('UPDATE links SET rotate = TRUE WHERE id = $1', [id]);
      await savePool(id, pool);
    } else if (b.owner_id !== undefined) {
      const owner = Number(b.owner_id);
      if (!(await db.query('SELECT 1 FROM staff WHERE id = $1 AND active AND deleted_at IS NULL', [owner])).rowCount) return reply.code(400).send({ error: 'Выберите сотрудника' });
      await db.query('UPDATE links SET owner_id = $2, rotate = FALSE WHERE id = $1 OR parent_id = $1', [id, owner]);
      await db.query('DELETE FROM link_pool WHERE link_id = $1', [id]);
    }
    return { ok: true };
  });

  // Органика: кому отдавать лидов без ссылки стримера (сам нашёл бота — org, кнопка на сайте — site)
  app.get('/organic', { preHandler: need('admin') }, async () =>
    (await db.query(`SELECT kind, mode, owner_id, pool FROM organic_settings ORDER BY kind = 'site', kind`)).rows);
  app.put<{ Params: { kind: string } }>('/organic/:kind', { preHandler: need('admin') }, async (req, reply) => {
    const kind = req.params.kind;
    if (kind !== 'org' && kind !== 'site') return reply.code(404).send({ error: 'Неизвестный тип' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const mode = b.mode === 'owner' || b.mode === 'random' ? b.mode : 'none';
    let owner: number | null = null;
    let pool: number[] = [];
    if (mode === 'owner') {
      owner = Number(b.owner_id);
      if (!(await db.query('SELECT 1 FROM staff WHERE id = $1 AND active AND deleted_at IS NULL', [owner])).rowCount) return reply.code(400).send({ error: 'Выберите сотрудника' });
    }
    if (mode === 'random') {
      const p = await readPool(b.pool);
      if (typeof p === 'string') return reply.code(400).send({ error: p });
      pool = p;
    }
    await db.query('UPDATE organic_settings SET mode = $2, owner_id = $3, pool = $4 WHERE kind = $1', [kind, mode, owner, pool]);
    return { ok: true };
  });

  // Изменить список «Случайно» у ссылки (или выключить случайную раздачу: rotate=false, владелец ссылки — тот, кто её создал)
  app.patch<{ Params: { id: string } }>('/links/:id/pool', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!(await db.query('SELECT 1 FROM links WHERE id = $1 AND parent_id IS NULL', [id])).rowCount) return reply.code(404).send({ error: 'Ссылка не найдена' });
    if (b.rotate === false) {
      await db.query('UPDATE links SET rotate = FALSE WHERE id = $1', [id]);
      return { ok: true };
    }
    const pool = await readPool(b.pool);
    if (typeof pool === 'string') return reply.code(400).send({ error: pool });
    await db.query('UPDATE links SET rotate = TRUE WHERE id = $1', [id]);
    await savePool(id, pool);
    return { ok: true };
  });

  app.post('/links', { preHandler: need('admin') }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const slug = str(b.slug, 40).toLowerCase();
    if (!SLUG.test(slug)) return reply.code(400).send({ error: 'Адрес ссылки: 2–40 символов, a-z, 0-9, - и _' });
    if (RESERVED_SLUGS.has(slug)) return reply.code(400).send({ error: 'Это слово занято под служебные адреса сайта, выберите другое' });
    if ((await db.query('SELECT 1 FROM links WHERE token = $1', [slug])).rowCount) return reply.code(409).send({ error: 'Такой адрес уже занят' });

    const rotate = b.owner_id === 'random';
    const pool = rotate ? await readPool(b.pool) : [];
    if (typeof pool === 'string') return reply.code(400).send({ error: pool });
    let ownerId = me.id;
    if (!rotate && b.owner_id && Number(b.owner_id) !== me.id) {
      const allowed = await db.query(
        `SELECT 1 FROM staff WHERE id = $1 AND ${me.role === 'admin' ? 'TRUE' : `parent_id = ${me.id}`}`,
        [Number(b.owner_id)],
      );
      if (!allowed.rowCount) return reply.code(403).send({ error: 'Нельзя создать ссылку для этого человека' });
      ownerId = Number(b.owner_id);
    }
    try {
      const r = await db.query(
        `INSERT INTO links (slug, owner_id, source, campaign, rotate) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [slug, ownerId, str(b.source, 60) || null, str(b.campaign, 60) || null, rotate],
      );
      if (rotate) await savePool(r.rows[0].id, pool as number[]);
      return { id: r.rows[0].id };
    } catch (e: any) {
      if (e.code === '23505') return reply.code(409).send({ error: 'Такой адрес уже занят' });
      throw e;
    }
  });

  // Случайная ссылка без имени: hunterai.space/jfsu2jd4l1. Источник и владелец выбирает админ
  app.post('/links/random', { preHandler: need('admin') }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const rotate = b.owner_id === 'random';
    const pool = rotate ? await readPool(b.pool) : [];
    if (typeof pool === 'string') return reply.code(400).send({ error: pool });
    let ownerId = me.id;
    if (!rotate && b.owner_id && Number(b.owner_id) !== me.id) {
      if (!(await db.query('SELECT 1 FROM staff WHERE id = $1', [Number(b.owner_id)])).rowCount) return reply.code(400).send({ error: 'Владелец не найден' });
      ownerId = Number(b.owner_id);
    }
    const ALPHA = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 8; i++) {
      let slug = '';
      for (let k = 0; k < 10; k++) slug += ALPHA[randomInt(ALPHA.length)];
      if (RESERVED_SLUGS.has(slug) || (await db.query('SELECT 1 FROM links WHERE slug = $1 OR token = $1', [slug])).rowCount) continue;
      try {
        const r = await db.query(`INSERT INTO links (slug, owner_id, source, rotate) VALUES ($1,$2,$3,$4) RETURNING id`, [slug, ownerId, str(b.source, 60) || null, rotate]);
        if (rotate) await savePool(r.rows[0].id, pool as number[]);
        return { id: r.rows[0].id, slug };
      } catch (e: any) {
        if (e.code !== '23505') throw e;
      }
    }
    return reply.code(500).send({ error: 'Не получилось придумать адрес, попробуйте ещё раз' });
  });

  // Удаление ссылки (вместе со случайными под ней). Лиды остаются у своих владельцев, теряют только привязку к ссылке
  app.delete<{ Params: { id: string } }>('/links/:id', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('UPDATE leads SET link_id = NULL WHERE link_id = $1 OR link_id IN (SELECT id FROM links WHERE parent_id = $1)', [id]);
      const r = await c.query('DELETE FROM links WHERE id = $1 RETURNING id', [id]);
      await c.query('COMMIT');
      if (!r.rowCount) return reply.code(404).send({ error: 'Ссылка не найдена' });
      return { ok: true };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  });

  // Обнуление статистики ссылок: всей или одного источника. Лиды и деньги не удаляются, просто перестают считаться в «Ссылках»
  app.post('/links/reset', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const all = b.all === true;
    const source = typeof b.source === 'string' ? b.source.trim() : '';
    if (!all && !source) return reply.code(400).send({ error: 'Укажите источник или обнулите всё' });
    const none = source === 'Без источника';
    const cond = all ? 'TRUE' : none ? "coalesce(source,'') = ''" : 'source = $1';
    const args = all || none ? [] : [source];
    await db.query(`DELETE FROM link_clicks WHERE link_id IN (SELECT id FROM links WHERE ${cond})`, args);
    const r = await db.query(`UPDATE links SET clicks = 0, reset_at = now() WHERE ${cond}`, args);
    return { ok: true, links: r.rowCount };
  });

  // Случайная ссылка под основной: hunterai.space/liza/jhj725hc159n. Свой счётчик и статистика, владелец и источник как у основной
  app.post<{ Params: { id: string } }>('/links/:id/random', { preHandler: need('admin') }, async (req, reply) => {
    const parent = (await db.query('SELECT id, slug, owner_id, source, campaign, parent_id FROM links WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!parent) return reply.code(404).send({ error: 'Ссылка не найдена' });
    if (parent.parent_id) return reply.code(400).send({ error: 'Случайную ссылку создают под основной' });
    const ALPHA = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 6; i++) {
      let token = '';
      for (let k = 0; k < 12; k++) token += ALPHA[randomInt(ALPHA.length)];
      if ((await db.query('SELECT 1 FROM links WHERE slug = $1 OR token = $1', [token])).rowCount) continue;
      try {
        const r = await db.query(
          `INSERT INTO links (slug, owner_id, source, campaign, parent_id, token) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [`${parent.slug}/${token}`, parent.owner_id, parent.source, parent.campaign, parent.id, token],
        );
        return { id: r.rows[0].id, slug: `${parent.slug}/${token}` };
      } catch (e: any) {
        if (e.code !== '23505') throw e;
      }
    }
    return reply.code(500).send({ error: 'Не получилось придумать код, попробуйте ещё раз' });
  });

  // Чаты поддержки
  app.get('/chats', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    const r = await db.query(
      `SELECT d.tg_id, d.username, d.first_name, d.owner_id, o.name AS owner_name, tf.name AS taken_from_name,
              m.direction AS last_dir, m.kind AS last_kind, m.text AS last_text, m.created_at AS last_at,
              (d.chat_seen_at IS NOT NULL AND d.chat_seen_at >= m.created_at) AS seen, sb.name AS seen_by_name
         FROM leads d
         LEFT JOIN staff sb ON sb.id = d.chat_seen_by
         JOIN LATERAL (SELECT direction, kind, text, created_at FROM messages WHERE tg_id = d.tg_id ORDER BY id DESC LIMIT 1) m ON TRUE
         LEFT JOIN staff o ON o.id = d.owner_id
         LEFT JOIN staff tf ON tf.id = d.taken_from
        WHERE d.removed_at IS NULL AND ${chatScope(me, 'd.owner_id')}${me.role === 'admin' ? '' : " AND coalesce(d.lead_role, 'lead') = 'lead'"} AND (d.chat_closed_at IS NULL OR m.created_at > d.chat_closed_at)
        ORDER BY (m.direction = 'in') DESC, m.created_at DESC LIMIT 200`,
    );
    // Ждёт ответа (мигает): последнее сообщение от клиента и его ещё никто из команды не открыл. Открыли, но не ответили: метка «Просмотрел(а)»
    return r.rows.map((x) => ({ ...x, waiting: x.last_dir === 'in' && !x.seen, seenBy: x.last_dir === 'in' && x.seen ? x.seen_by_name : null }));
  });

  app.get<{ Params: { tgId: string } }>('/chats/:tgId', { preHandler: auth }, async (req, reply) => {
    const me = req.staff!;
    const tgId = Number(req.params.tgId);
    const lead = await db.query(
      `SELECT d.tg_id, d.username, d.first_name, d.owner_id, d.status, d.trader_id, d.last_seen_at, o.name AS owner_name, tf.name AS taken_from_name
         FROM leads d LEFT JOIN staff o ON o.id = d.owner_id LEFT JOIN staff tf ON tf.id = d.taken_from WHERE d.tg_id = $1 AND ${chatScope(me, 'd.owner_id')}`,
      [tgId],
    );
    if (!lead.rowCount) return reply.code(404).send({ error: 'Чат не найден' });
    // Отметка «просмотрено»: стример или тимлид открыл чат; админ — только в чатах своих лидов (чтобы его проверка не гасила новое у стримера)
    if (me.role !== 'admin' || lead.rows[0].owner_id === me.id) {
      await db.query('UPDATE leads SET chat_seen_at = now(), chat_seen_by = $2 WHERE tg_id = $1', [tgId, me.id]);
    }
    const msgs = await db.query(
      `SELECT m.id, m.direction, m.kind, m.text, m.created_at, (m.file_id IS NOT NULL) AS has_file, m.file_name, s.name AS staff_name,
              m.staff_id, s.parent_id AS staff_parent, m.edited_at, (m.tg_message_id IS NOT NULL) AS editable
         FROM messages m LEFT JOIN staff s ON s.id = m.staff_id WHERE m.tg_id = $1 ORDER BY m.id DESC LIMIT 200`,
      [tgId],
    );
    return { lead: lead.rows[0], messages: msgs.rows.reverse() };
  });

  // Закрытый чат скрывается, пока клиент не напишет снова. Очистить переписку совсем может только админ
  // Закрыть чат может админ, тимлидер и стример (в пределах своих чатов): он уходит из списка, переписка сохраняется
  // Шаблоны ответов: /команда -> текст. Видят все, кто отвечает в чатах; создают и меняют админ и тимлиды
  const tplShort = (v: unknown) => String(v ?? '').trim().replace(/^\/+/, '').toLowerCase().replace(/\s+/g, '_').slice(0, 32);
  // ?fill=1 (поле ответа в чате): метка {менеджер} заменяется на Telegram-ник сотрудника, за которым закреплён лид
  // (&lead=Telegram ID чата; админ или тимлид отвечает за стримера - подставляется ник стримера). Лид не закреплён - ник того, кто отвечает; нет ника - имя
  app.get<{ Querystring: { fill?: string; lead?: string } }>('/chat-templates', { preHandler: auth }, async (req) => {
    const rows = (await db.query(`SELECT t.id, t.shortcut, t.body, s.name AS author FROM chat_templates t LEFT JOIN staff s ON s.id = t.created_by ORDER BY t.shortcut`)).rows;
    if (req.query.fill !== '1') return rows;
    const leadId = Number(req.query.lead);
    const owner = Number.isSafeInteger(leadId) && leadId > 0
      ? (await db.query(`SELECT s.name, s.tg_username FROM leads d JOIN staff s ON s.id = d.owner_id AND s.active AND s.deleted_at IS NULL WHERE d.tg_id = $1`, [leadId])).rows[0]
      : null;
    const st = owner ?? (await db.query('SELECT name, tg_username FROM staff WHERE id = $1', [req.staff!.id])).rows[0] ?? {};
    const u = String(st.tg_username ?? '').trim().replace(/^@+/, '');
    const who = u ? '@' + u : String(st.name ?? req.staff!.name ?? '');
    return rows.map((r: any) => ({ ...r, body: String(r.body).replace(/\{\s*менеджер\s*\}/giu, who) }));
  });
  const tplSave = async (req: FastifyRequest, reply: FastifyReply, id: number | null) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const shortcut = tplShort(b.shortcut);
    const body = String(b.body ?? '').trim().slice(0, 4000);
    if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(shortcut)) return reply.code(400).send({ error: 'Команда: буквы, цифры, _ или -, до 32 символов, без пробелов' });
    if (!body) return reply.code(400).send({ error: 'Напишите текст шаблона' });
    const dup = (await db.query('SELECT id FROM chat_templates WHERE shortcut = $1 AND ($2::int IS NULL OR id <> $2)', [shortcut, id])).rows[0];
    if (dup) return reply.code(409).send({ error: 'Шаблон /' + shortcut + ' уже есть' });
    const r = id
      ? await db.query('UPDATE chat_templates SET shortcut = $2, body = $3, updated_at = now() WHERE id = $1 RETURNING id', [id, shortcut, body])
      : await db.query('INSERT INTO chat_templates (shortcut, body, created_by) VALUES ($1,$2,$3) RETURNING id', [shortcut, body, req.staff!.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Шаблон не найден' });
    return { ok: true, id: r.rows[0].id };
  };
  app.post('/chat-templates', { preHandler: need('admin', 'teamlead') }, async (req, reply) => tplSave(req, reply, null));
  app.put<{ Params: { id: string } }>('/chat-templates/:id', { preHandler: need('admin', 'teamlead') }, async (req, reply) => tplSave(req, reply, Number(req.params.id)));
  app.delete<{ Params: { id: string } }>('/chat-templates/:id', { preHandler: need('admin', 'teamlead') }, async (req) => {
    await db.query('DELETE FROM chat_templates WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });
  app.post<{ Params: { tgId: string } }>('/chats/:tgId/close', { preHandler: need('admin', 'teamlead', 'streamer') }, async (req, reply) => {
    const me = req.staff!;
    const r = await db.query(`UPDATE leads d SET chat_closed_at = now(), chat_closed_last = now(), support_pass_at = NULL WHERE d.tg_id = $1 AND ${chatScope(me, 'd.owner_id')}`, [Number(req.params.tgId)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Чат не найден' });
    await leadLog(req.params.tgId, 'chat', `${me.name} закрыл чат`, me.id);
    return { ok: true };
  });
  // Очистить переписку: ?everywhere=1 - ещё и удалить эти сообщения у клиента в Telegram (и его, и наши).
  // Telegram даёт боту удалять сообщения только моложе 48 часов: более старые останутся у клиента, их число вернём
  app.delete<{ Params: { tgId: string }; Querystring: { everywhere?: string } }>('/chats/:tgId', { preHandler: need('admin') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    if (!Number.isSafeInteger(tgId)) return reply.code(400).send({ error: 'Неверный ID' });
    let tgDeleted = 0;
    let tgLeft = 0;
    if (req.query.everywhere === '1') {
      const ids = ((await db.query('SELECT DISTINCT tg_message_id AS id FROM messages WHERE tg_id = $1 AND tg_message_id IS NOT NULL', [tgId])).rows as { id: string }[]).map((x) => Number(x.id)).filter((x) => x > 0);
      for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100);
        try {
          await bot.api.deleteMessages(tgId, part);
          tgDeleted += part.length;
        } catch {
          // Пачкой не вышло (часть старше 48 часов или уже удалена): по одному
          for (const m of part) {
            try { await bot.api.deleteMessage(tgId, m); tgDeleted++; } catch { tgLeft++; }
          }
        }
      }
    }
    const r = await db.query('DELETE FROM messages WHERE tg_id = $1', [tgId]);
    await db.query('UPDATE leads SET chat_closed_at = NULL WHERE tg_id = $1', [tgId]);
    return { ok: true, deleted: r.rowCount, tgDeleted, tgLeft };
  });

  // Кэш файлов чатов в памяти: плеер просит видео кусками (Range), без кэша каждый кусок заново качался из Telegram
  const fileCache = new Map<string, { buf: Buffer; ext: string }>();
  let fileCacheBytes = 0;
  // Держим немного: на небольшом сервере большой кэш в памяти может привести к перезапуску из-за нехватки памяти
  const FILE_CACHE_MAX = 40 * 1024 * 1024;
  const cacheFile = (key: string, v: { buf: Buffer; ext: string }) => {
    if (v.buf.length > 12 * 1024 * 1024) return;
    fileCache.set(key, v);
    fileCacheBytes += v.buf.length;
    for (const [k, x] of fileCache) {
      if (fileCacheBytes <= FILE_CACHE_MAX) break;
      fileCache.delete(k);
      fileCacheBytes -= x.buf.length;
    }
  };
  app.get<{ Params: { tgId: string; msgId: string }; Querystring: { as?: string } }>('/chats/:tgId/file/:msgId', { preHandler: auth }, async (req, reply) => {
    const me = req.staff!;
    const r = await db.query(
      `SELECT m.file_id, m.kind, m.file_name FROM messages m JOIN leads d ON d.tg_id = m.tg_id
        WHERE m.id = $1 AND m.tg_id = $2 AND m.file_id IS NOT NULL AND ${chatScope(me, 'd.owner_id')}`,
      [Number(req.params.msgId), Number(req.params.tgId)],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Файл не найден' });
    try {
      const key = String(r.rows[0].file_id);
      let hit = fileCache.get(key);
      if (hit) {
        fileCache.delete(key);
        fileCache.set(key, hit);
      } else {
        const f = await bot.api.getFile(r.rows[0].file_id);
        const resp = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${f.file_path}`);
        if (!resp.ok) throw new Error('telegram');
        hit = { buf: Buffer.from(await resp.arrayBuffer()), ext: (f.file_path ?? '').split('.').pop()?.toLowerCase() ?? '' };
        cacheFile(key, hit);
      }
      // Голосовое / аудио скачать в MP3 или WAV (?as=mp3|wav): переводим ffmpeg, отдаём файлом
      const as = String(req.query.as ?? '');
      if (as === 'orig') {
        const base = String(r.rows[0].file_name || '').replace(/\.[^.]+$/, '') || ({ voice: 'Голосовое', audio: 'Аудио', video: 'Видео', video_note: 'Кружок' } as Record<string, string>)[r.rows[0].kind] + ' ' + req.params.tgId + ' ' + req.params.msgId;
        return reply
          .header('Cache-Control', 'private, max-age=3600')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base + '.' + (hit.ext || 'bin'))}`)
          .type('application/octet-stream')
          .send(hit.buf);
      }
      if ((as === 'mp3' || as === 'wav') && ['voice', 'audio', 'video_note', 'video'].includes(r.rows[0].kind)) {
        const out = await ffmpeg(hit.buf, as, as === 'mp3' ? ['-vn', '-c:a', 'libmp3lame', '-b:a', '128k'] : ['-vn', '-c:a', 'pcm_s16le', '-ar', '48000']);
        const base = String(r.rows[0].file_name || '').replace(/\.[^.]+$/, '') || 'Голосовое ' + req.params.tgId + ' ' + req.params.msgId;
        return reply
          .header('Cache-Control', 'private, max-age=3600')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base + '.' + as)}`)
          .type(as === 'mp3' ? 'audio/mpeg' : 'audio/wav')
          .send(out);
      }
      const ext = hit.ext;
      const types: Record<string, string> = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
        mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
        ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac',
        pdf: 'application/pdf',
      };
      const buf = hit.buf;
      const type = types[ext] ?? 'application/octet-stream';
      const inline = type !== 'application/octet-stream';
      reply
        .header('Cache-Control', 'private, max-age=3600')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Accept-Ranges', 'bytes')
        .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(r.rows[0].file_name || 'file.' + (ext || 'bin'))}`)
        .type(type);
      // Safari и перемотка видео просят Range
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (m && (m[1] || m[2])) {
        const start = m[1] ? Number(m[1]) : Math.max(0, buf.length - Number(m[2]));
        const end = m[1] && m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
        if (start > end || start >= buf.length) return reply.code(416).header('Content-Range', `bytes */${buf.length}`).send();
        return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${buf.length}`).send(buf.subarray(start, end + 1));
      }
      return reply.send(buf);
    } catch {
      return reply.code(422).send({ error: 'Не удалось получить файл из Telegram' });
    }
  });

  // Закрепление клиента за тем, кто ответил первым (админ клиентов не забирает). Возвращает текст ошибки или null
  async function claimLead(me: Staff, tgId: number, ownerId: number | null): Promise<string | null> {
    if (ownerId === null && (me.role === 'streamer' || me.role === 'teamlead')) {
      const claim = await db.query('UPDATE leads SET owner_id = $2 WHERE tg_id = $1 AND owner_id IS NULL RETURNING tg_id', [tgId, me.id]);
      if (claim.rowCount) await syncRefReward(tgId).catch(() => {});
      if (claim.rowCount) await leadLog(tgId, 'owner', `${me.name} взял лида: ответил первым, владельца не было`, me.id);
      if (!claim.rowCount) {
        const o = await db.query('SELECT o.id, o.name FROM leads d JOIN staff o ON o.id = d.owner_id WHERE d.tg_id = $1', [tgId]);
        if (o.rows[0]?.id !== me.id) return `Этого клиента уже взял ${o.rows[0]?.name ?? 'другой стример'}`;
      }
    } else if (ownerId !== null && ownerId !== me.id && me.role === 'streamer') {
      // Владелец не ответил час — чат общий: кто ответил, тот и забирает клиента (штраф владельцу уже начислен)
      const tk = await db.query(`UPDATE leads d SET owner_id = $2, taken_from = d.owner_id WHERE d.tg_id = $1 AND d.owner_id = $3 AND ${openToAll('d', 'd.owner_id')}`, [tgId, me.id, ownerId]);
      if (tk.rowCount) {
        await syncRefReward(tgId).catch(() => {});
        await leadLog(tgId, 'owner', `${me.name} забрал лида у ${await staffName(ownerId)}: владелец не ответил клиенту больше часа, чат был общий`, me.id);
      }
    }
    return null;
  }

  // Любой файл клиенту: тело запроса это сам файл, остальное в заголовках и адресе (kind=auto|voice|video_note, caption)
  const FILE_LIMIT = 50 * 1024 * 1024; // предел Bot API на отправку
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: FILE_LIMIT + 1024 }, (_req, body, done) => done(null, body));
  app.post<{ Params: { tgId: string }; Querystring: { kind?: string; caption?: string } }>(
    '/chats/:tgId/send-file',
    { preHandler: auth, bodyLimit: FILE_LIMIT + 1024 },
    async (req, reply) => {
      const me = req.staff!;
      const tgId = Number(req.params.tgId);
      let file = Buffer.isBuffer(req.body) ? (req.body as Buffer) : null;
      if (!file || !file.length) return reply.code(400).send({ error: 'Файл пустой' });
      if (file.length > FILE_LIMIT) return reply.code(413).send({ error: 'Файл больше 50 МБ: это предел Telegram для ботов' });
      const decode = (v: unknown) => {
        try {
          return decodeURIComponent(String(v ?? ''));
        } catch {
          return '';
        }
      };
      let name = decode(req.headers['x-file-name']).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || 'file';
      const mime = decode(req.headers['x-file-type']).toLowerCase().split(';')[0].trim();
      const reqKind = str(req.query.kind, 12);
      const caption = str(req.query.caption, 1024);
      const lead = await db.query(`SELECT d.owner_id FROM leads d WHERE d.tg_id = $1 AND ${chatScope(me, 'd.owner_id')}`, [tgId]);
      if (!lead.rowCount) return reply.code(404).send({ error: 'Чат не найден' });
      const claimErr = await claimLead(me, tgId, lead.rows[0].owner_id);
      if (claimErr) return reply.code(409).send({ error: claimErr });

      const ext = (name.split('.').pop() ?? '').toLowerCase();
      const isImg = /^image\/(jpeg|png|webp)$/.test(mime) && ((file[0] === 0xff && file[1] === 0xd8) || file.subarray(1, 4).toString() === 'PNG' || (file.subarray(0, 4).toString() === 'RIFF' && file.subarray(8, 12).toString() === 'WEBP'));
      type Plan = { kind: string; send: () => Promise<{ id: number; fileId: string | null }> };
      let plan: Plan;
      try {
        if (reqKind === 'voice') {
          file = await toVoice(file);
          name = 'voice.ogg';
          plan = { kind: 'voice', send: async () => { const m = await bot.api.sendVoice(tgId, new InputFile(file!, name), caption ? { caption } : {}); return { id: m.message_id, fileId: m.voice.file_id }; } };
        } else if (reqKind === 'video_note') {
          file = await toVideoNote(file);
          name = 'circle.mp4';
          plan = { kind: 'video_note', send: async () => { const m = await bot.api.sendVideoNote(tgId, new InputFile(file!, name)); return { id: m.message_id, fileId: m.video_note.file_id }; } };
        } else if (isImg && file.length <= 10 * 1024 * 1024) {
          plan = { kind: 'photo', send: async () => { const m = await bot.api.sendPhoto(tgId, new InputFile(file!, name), caption ? { caption } : {}); return { id: m.message_id, fileId: m.photo[m.photo.length - 1]?.file_id ?? null }; } };
        } else if (mime === 'image/gif' || ext === 'gif') {
          plan = { kind: 'animation', send: async () => { const m = await bot.api.sendAnimation(tgId, new InputFile(file!, name), caption ? { caption } : {}); return { id: m.message_id, fileId: m.animation.file_id }; } };
        } else if (/^video\/(mp4|quicktime|x-m4v)$/.test(mime) || ['mp4', 'mov', 'm4v'].includes(ext)) {
          plan = { kind: 'video', send: async () => { const m = await bot.api.sendVideo(tgId, new InputFile(file!, name), { ...(caption ? { caption } : {}), supports_streaming: true }); return { id: m.message_id, fileId: m.video.file_id }; } };
        } else if (/^audio\/(mpeg|mp3|mp4|x-m4a|m4a)$/.test(mime) || ['mp3', 'm4a'].includes(ext)) {
          plan = { kind: 'audio', send: async () => { const m = await bot.api.sendAudio(tgId, new InputFile(file!, name), caption ? { caption } : {}); return { id: m.message_id, fileId: m.audio.file_id }; } };
        } else {
          plan = { kind: 'document', send: async () => { const m = await bot.api.sendDocument(tgId, new InputFile(file!, name), caption ? { caption } : {}); return { id: m.message_id, fileId: m.document.file_id }; } };
        }
      } catch (e) {
        req.log.warn({ err: String(e) }, 'chat: не удалось обработать запись');
        return reply.code(422).send({ error: 'Не удалось обработать запись. Попробуйте записать ещё раз.' });
      }
      let tgMessageId: number | null = null;
      let fileId: string | null = null;
      if (!config.disableBot) {
        try {
          const r = await plan.send();
          tgMessageId = r.id;
          fileId = r.fileId;
        } catch (e) {
          return tgSendFail(reply, tgId, e, 'файл');
        }
      }
      await db.query(
        `INSERT INTO messages (tg_id, direction, staff_id, kind, text, file_id, tg_message_id, file_name) VALUES ($1,'out',$2,$3,$4,$5,$6,$7)`,
        [tgId, me.id, plan.kind, caption || null, fileId, tgMessageId, plan.kind === 'document' || plan.kind === 'audio' ? name : null],
      );
      return { ok: true };
    },
  );

  app.post<{ Params: { tgId: string } }>('/chats/:tgId/reply', { preHandler: auth, bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const me = req.staff!;
    const tgId = Number(req.params.tgId);
    const text = str((req.body as any)?.text, 4000);
    // Скриншот приходит как base64; принимаем только настоящие jpg/png/webp до 6 МБ
    let photo: Buffer | null = null;
    const rawPhoto = (req.body as any)?.photo;
    if (typeof rawPhoto === 'string' && rawPhoto) {
      const b = Buffer.from(rawPhoto.replace(/^data:[^,]*,/, ''), 'base64');
      const ok = b.length > 12 && ((b[0] === 0xff && b[1] === 0xd8) || b.subarray(1, 4).toString() === 'PNG' || (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP'));
      if (!ok) return reply.code(400).send({ error: 'Прикрепите картинку JPG, PNG или WebP' });
      if (b.length > 6 * 1024 * 1024) return reply.code(400).send({ error: 'Картинка больше 6 МБ' });
      photo = b;
    }
    if (!text && !photo) return reply.code(400).send({ error: 'Введите сообщение' });
    if (photo && text.length > 1024) return reply.code(400).send({ error: 'Подпись к картинке не длиннее 1024 символов' });
    const lead = await db.query(`SELECT d.owner_id FROM leads d WHERE d.tg_id = $1 AND ${chatScope(me, 'd.owner_id')}`, [tgId]);
    if (!lead.rowCount) return reply.code(404).send({ error: 'Чат не найден' });

    // Кто первым ответил, тот и забирает лида. Админ лидов не забирает.
    const claimErr = await claimLead(me, tgId, lead.rows[0].owner_id);
    if (claimErr) return reply.code(409).send({ error: claimErr });

    let tgMessageId: number | null = null;
    let fileId: string | null = null;
    if (!config.disableBot) {
      try {
        if (photo) {
          const sent = await bot.api.sendPhoto(tgId, new InputFile(photo, 'image'), text ? { caption: text } : {});
          tgMessageId = sent.message_id;
          fileId = sent.photo[sent.photo.length - 1]?.file_id ?? null;
        } else {
          tgMessageId = (await bot.api.sendMessage(tgId, text)).message_id;
        }
      } catch (e) {
        return tgSendFail(reply, tgId, e, 'сообщение');
      }
    }
    await db.query(`INSERT INTO messages (tg_id, direction, staff_id, kind, text, file_id, tg_message_id) VALUES ($1,'out',$2,$3,$4,$5,$6)`, [tgId, me.id, photo ? 'photo' : 'text', text || null, fileId, tgMessageId]);
    return { ok: true };
  });

  // Править и удалять сообщения: свои; тимлид ещё и своей команды; админ любые сообщения команды
  const canTouchMsg = async (me: Staff, authorId: number | null): Promise<boolean> => {
    if (me.role === 'admin' || authorId === me.id) return true;
    if (me.role !== 'teamlead' || !authorId) return false;
    return (await db.query('SELECT 1 FROM staff WHERE id = $1 AND parent_id = $2', [authorId, me.id])).rowCount! > 0;
  };
  // Исправить своё сообщение: текст меняется и в Office, и у клиента в Telegram (у фото меняется подпись). Админ может править любое
  app.patch<{ Params: { tgId: string; id: string } }>('/chats/:tgId/messages/:id', { preHandler: auth }, async (req, reply) => {
    const me = req.staff!;
    const tgId = Number(req.params.tgId);
    const text = str((req.body as any)?.text, 4000);
    const m = (await db.query(
      `SELECT m.id, m.kind, m.text, m.staff_id, m.tg_message_id FROM messages m JOIN leads d ON d.tg_id = m.tg_id
        WHERE m.id = $1 AND m.tg_id = $2 AND m.direction = 'out' AND ${chatScope(me, 'd.owner_id')}`,
      [Number(req.params.id), tgId],
    )).rows[0];
    if (!m) return reply.code(404).send({ error: 'Сообщение не найдено' });
    if (!(await canTouchMsg(me, m.staff_id))) return reply.code(403).send({ error: 'Можно исправлять только свои сообщения и сообщения своей команды' });
    if (!['text', 'photo'].includes(m.kind)) return reply.code(400).send({ error: 'Такое сообщение исправить нельзя' });
    if (m.kind === 'text' && !text) return reply.code(400).send({ error: 'Текст не может быть пустым' });
    if (text === (m.text ?? '')) return { ok: true };
    if (!config.disableBot) {
      if (!m.tg_message_id) return reply.code(400).send({ error: 'Это сообщение не связано с Telegram, исправить его нельзя' });
      try {
        if (m.kind === 'photo') await bot.api.editMessageCaption(tgId, m.tg_message_id, { caption: text });
        else await bot.api.editMessageText(tgId, m.tg_message_id, text);
      } catch (e) {
        const d = e instanceof GrammyError ? e.description : String(e);
        if (!/not modified/i.test(d)) return reply.code(422).send({ error: /can't be edited|not found/i.test(d) ? 'Telegram больше не даёт исправить это сообщение (слишком старое или удалено)' : 'Telegram не принял правку: ' + d });
      }
    }
    await db.query('UPDATE messages SET text = $2, edited_at = now() WHERE id = $1', [m.id, text || null]);
    return { ok: true };
  });

  // Удалить своё сообщение: пропадает и у клиента в Telegram, и из переписки в Office. Админ может удалить любое сообщение команды
  app.delete<{ Params: { tgId: string; id: string } }>('/chats/:tgId/messages/:id', { preHandler: auth }, async (req, reply) => {
    const me = req.staff!;
    const tgId = Number(req.params.tgId);
    const m = (await db.query(
      `SELECT m.id, m.staff_id, m.tg_message_id FROM messages m JOIN leads d ON d.tg_id = m.tg_id
        WHERE m.id = $1 AND m.tg_id = $2 AND m.direction = 'out' AND ${chatScope(me, 'd.owner_id')}`,
      [Number(req.params.id), tgId],
    )).rows[0];
    if (!m) return reply.code(404).send({ error: 'Сообщение не найдено' });
    if (!(await canTouchMsg(me, m.staff_id))) return reply.code(403).send({ error: 'Можно удалять только свои сообщения и сообщения своей команды' });
    if (!config.disableBot && m.tg_message_id) {
      try {
        await bot.api.deleteMessage(tgId, m.tg_message_id);
      } catch (e) {
        const d = e instanceof GrammyError ? e.description : String(e);
        // Уже удалено у клиента: просто убираем из Office. Слишком старое (Telegram даёт удалять 48 часов): говорим об этом
        if (!/not found/i.test(d)) return reply.code(422).send({ error: /can't be deleted/i.test(d) ? 'Telegram больше не даёт удалить это сообщение (старше 48 часов)' : 'Telegram не удалил сообщение: ' + d });
      }
    }
    await db.query('DELETE FROM messages WHERE id = $1', [m.id]);
    return { ok: true };
  });

  // Пуши и рассылки (только админ)
  const TRIGGERS = ['start', 'no_reg', 'no_deposit', 'ftd', 'inactive', 'withdrawal'];
  function cleanButtons(v: unknown): Button[] | string {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > 4) return 'Кнопок не больше четырёх';
    const out: Button[] = [];
    for (const raw of v) {
      const b = (raw ?? {}) as Record<string, unknown>;
      const label = str(b.label, 40);
      const type = str(b.type, 12);
      if (!label) return 'У кнопки нужна подпись';
      const extra: Partial<Button> = {};
      if (['primary', 'success', 'danger'].includes(str(b.style, 10))) extra.style = str(b.style, 10) as Button['style'];
      if (b.inline === true) extra.inline = true;
      const labelEn = str(b.label_en, 40);
      if (labelEn) extra.label_en = labelEn;
      if (type === 'url') {
        const url = str(b.url, 400);
        if (!/^https:\/\/[^\s]+$/.test(url)) return 'Ссылка кнопки должна начинаться с https://';
        out.push({ label, type, url, ...extra });
      } else if (type === 'callback') {
        const data = str(b.data, 20);
        if (!['acc_no', 'acc_yes', 'acc_ready'].includes(data)) return 'Неизвестное действие кнопки';
        out.push({ label, type, data, ...extra });
      } else if (['miniapp', 'support', 'register', 'review', 'stream'].includes(type)) out.push({ label, type: type as Button['type'], ...extra });
      else return 'Неизвестный тип кнопки';
    }
    return out;
  }

  app.get('/push/rules', { preHandler: need('admin') }, async () => {
    const r = await db.query(
      `SELECT r.id, r.name, r.trigger, r.delay_min, r.text, r.text_en, r.buttons, r.daytime_only, r.enabled,
              (SELECT count(*)::int FROM push_log l WHERE l.rule_id = r.id AND l.status = 'sent') AS sent,
              (SELECT count(*)::int FROM push_log l WHERE l.rule_id = r.id AND l.status = 'failed') AS failed
         FROM push_rules r ORDER BY r.sort, r.id`,
    );
    return r.rows;
  });

  async function readRule(b: Record<string, unknown>, partial: boolean) {
    const out: Record<string, unknown> = {};
    if (!partial || b.name !== undefined) {
      out.name = str(b.name, 80);
      if (!out.name) return { error: 'Укажите название' };
    }
    if (!partial || b.trigger !== undefined) {
      out.trigger = str(b.trigger, 20);
      if (!TRIGGERS.includes(out.trigger as string)) return { error: 'Неизвестный триггер' };
    }
    if (!partial || b.delay_min !== undefined) {
      const d = Math.trunc(Number(b.delay_min));
      if (!Number.isFinite(d) || d < 0 || d > 43200) return { error: 'Задержка от 0 до 30 дней' };
      out.delay_min = d;
    }
    if (!partial || b.text !== undefined) {
      out.text = str(b.text, 4000);
      if (!out.text) return { error: 'Введите текст' };
    }
    if (b.text_en !== undefined) out.text_en = str(b.text_en, 4000);
    if (!partial || b.buttons !== undefined) {
      const bt = cleanButtons(b.buttons);
      if (typeof bt === 'string') return { error: bt };
      out.buttons = JSON.stringify(bt);
    }
    if (b.daytime_only !== undefined) out.daytime_only = Boolean(b.daytime_only);
    if (b.enabled !== undefined) out.enabled = Boolean(b.enabled);
    return { values: out };
  }

  app.post('/push/rules', { preHandler: need('admin') }, async (req, reply) => {
    const r = await readRule((req.body ?? {}) as Record<string, unknown>, false);
    if (r.error) return reply.code(400).send({ error: r.error });
    const v = r.values!;
    const ins = await db.query(
      `INSERT INTO push_rules (name, trigger, delay_min, text, text_en, buttons, daytime_only, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7,(SELECT coalesce(max(sort),0)+1 FROM push_rules)) RETURNING id`,
      [v.name, v.trigger, v.delay_min, v.text, v.text_en ?? '', v.buttons ?? '[]', v.daytime_only ?? false],
    );
    return { id: ins.rows[0].id };
  });

  app.patch<{ Params: { id: string } }>('/push/rules/:id', { preHandler: need('admin') }, async (req, reply) => {
    const r = await readRule((req.body ?? {}) as Record<string, unknown>, true);
    if (r.error) return reply.code(400).send({ error: r.error });
    const v = r.values!;
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, val] of Object.entries(v)) {
      vals.push(val);
      sets.push(`${k} = $${vals.length}`);
    }
    if (!sets.length) return reply.code(400).send({ error: 'Нечего менять' });
    // Любое изменение срока или включение правила начинает отсчёт заново, чтобы не разослать его по старой базе
    if (v.enabled === true || v.trigger !== undefined || v.delay_min !== undefined) sets.push('starts_at = now()');
    vals.push(Number(req.params.id));
    const u = await db.query(`UPDATE push_rules SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id`, vals);
    if (!u.rowCount) return reply.code(404).send({ error: 'Не найдено' });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/push/rules/:id', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM push_rules WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  app.get<{ Querystring: { owner_id?: string } }>('/push/segments', { preHandler: need('admin') }, async (req) => {
    const owner = req.query.owner_id ? Number(req.query.owner_id) : null;
    const out: Record<string, number> = {};
    for (const k of Object.keys(SEGMENTS)) {
      const w = segmentWhere(k, owner);
      out[k] = (await db.query(`SELECT count(*)::int AS n FROM leads d WHERE ${w.sql}`, w.params)).rows[0].n;
    }
    return out;
  });

  app.post('/push/broadcast', { preHandler: need('admin'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const text = str(b.text, 4000);
    const segment = str(b.segment, 20);
    const buttons = cleanButtons(b.buttons);
    const ph = b.photo ? parseReviewPhoto(b.photo) : null;
    if (typeof ph === 'string') return reply.code(400).send({ error: ph.replace('Фото', 'Картинка') });
    if (!text && !ph) return reply.code(400).send({ error: 'Введите текст или прикрепите картинку' });
    if (!(segment in SEGMENTS)) return reply.code(400).send({ error: 'Неизвестный сегмент' });
    if (typeof buttons === 'string') return reply.code(400).send({ error: buttons });
    const res = await createBroadcast({ text, textEn: str(b.text_en, 4000), buttons, segment, ownerId: b.owner_id ? Number(b.owner_id) : null, createdBy: req.staff!.id, photo: ph });
    if (!res.total) return reply.code(400).send({ error: 'В этом сегменте нет получателей' });
    return res;
  });

  app.get('/push/broadcasts', { preHandler: need('admin') }, async () => {
    const r = await db.query(
      `SELECT b.id, b.text, b.segment, b.total, b.created_at,
              count(*) FILTER (WHERE j.status = 'sent')::int AS sent,
              count(*) FILTER (WHERE j.status = 'failed')::int AS failed,
              count(*) FILTER (WHERE j.status = 'pending')::int AS pending
         FROM broadcasts b LEFT JOIN broadcast_jobs j ON j.broadcast_id = b.id
        GROUP BY b.id ORDER BY b.id DESC LIMIT 30`,
    );
    return r.rows;
  });

  // Ручное добавление постбека (то, что уже пришло в партнёрке, но до нас не дошло). Идёт через тот же обработчик,
  // что и настоящий постбек: доступ, статус лида и пуши отработают как обычно
  app.post('/postbacks/manual', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const event = str(b.event, 10);
    if (!['reg', 'ftd', 'dep', 'wd', 'comm'].includes(event)) return reply.code(400).send({ error: 'Выберите событие' });
    const pocket = str(b.pocket_id, 40);
    const tg = str(b.tg_id, 20);
    if (!pocket && !tg) return reply.code(400).send({ error: 'Укажите Pocket ID или Telegram ID' });
    if (pocket && !/^[A-Za-z0-9_-]+$/.test(pocket)) return reply.code(400).send({ error: 'Pocket ID: только буквы, цифры, - и _' });
    if (tg && !/^\d+$/.test(tg)) return reply.code(400).send({ error: 'Telegram ID: только цифры' });
    const amount = Number(b.amount);
    if (event !== 'reg' && !(amount > 0 && amount < 1e7)) return reply.code(400).send({ error: 'Укажите сумму' });
    const when = str(b.when, 20);
    if (when && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(when)) return reply.code(400).send({ error: 'Неверная дата' });
    if (!config.postbackSecret || config.postbackSecret.length < 16) return reply.code(500).send({ error: 'На сервере не задан POSTBACK_SECRET (от 16 символов)' });
    const tx = 'manual-' + randomBytes(6).toString('hex');
    const qs = new URLSearchParams({ secret: config.postbackSecret, txid: tx, manual: '1' });
    if (pocket) qs.set('trader_id', pocket);
    if (tg) qs.set('click_id', tg);
    if (event !== 'reg') qs.set('amount', String(amount));
    const res = await app.inject({ method: 'GET', url: `/postback/${event}?${qs.toString()}` });
    const out = res.json() as { ok?: boolean; ignored?: boolean; duplicate?: boolean; reason?: string; error?: string };
    if (!out.ok) return reply.code(400).send({ error: out.error || 'Не удалось добавить' });
    if (out.duplicate) return reply.code(409).send({ error: 'Такое событие уже есть' });
    if (when) {
      const ev = await db.query(
        `UPDATE events SET created_at = ($2::timestamp AT TIME ZONE 'Europe/Kyiv') WHERE external_id = $1 RETURNING id`,
        [`${event}:${tx}`, when.replace('T', ' ')],
      );
      if (ev.rowCount) await db.query(`UPDATE postback_log SET created_at = ($2::timestamp AT TIME ZONE 'Europe/Kyiv') WHERE event_id = $1`, [ev.rows[0].id, when.replace('T', ' ')]);
      // Клиента ещё нет: запись лежит в журнале как «пропущен», время ей тоже ставим, чтобы после привязки Telegram ID событие встало на своё место
      else await db.query(`UPDATE postback_log SET created_at = ($2::timestamp AT TIME ZONE 'Europe/Kyiv') WHERE query->>'txid' = $1`, [tx, when.replace('T', ' ')]);
    }
    // Клиент не найден: не ошибка, постбек записан в журнал, Telegram ID привяжете кнопкой «Указать»
    return { ok: true, pending: Boolean(out.ignored) };
  });

  // Импорт выгрузки постбеков из партнёрки (CSV «postbacks_logs»). Берём события со всех адресов (официальный бот Pocket,
  // Make, наш сервер), склеиваем одинаковые (одно событие приходит на несколько адресов и повторяется «Replay»)
  // и добавляем только те, которых ещё нет. С dry=true только считает и ничего не пишет.
  // Стримерам события за прошлые месяцы не оплачиваются (nopay), в общий пул и в карточки лидов они идут как обычно
  app.post('/postbacks/import', { preHandler: need('admin') }, async (req, reply) => {
    const body = (req.body ?? {}) as any;
    const dry = body.dry === true;
    const text = String(body.csv ?? '').replace(/^\uFEFF/, '');
    if (!text.trim()) return reply.code(400).send({ error: 'Файл пустой' });
    if (!config.postbackSecret || config.postbackSecret.length < 16) return reply.code(500).send({ error: 'На сервере не задан POSTBACK_SECRET (от 16 символов)' });
    const table: string[][] = [];
    {
      let row: string[] = [], cur = '', q = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (q) {
          if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((x) => x.trim())) table.push(row); row = []; }
        else cur += ch;
      }
      row.push(cur); if (row.some((x) => x.trim())) table.push(row);
    }
    const head = (table.shift() ?? []).map((x) => x.trim().toLowerCase());
    const iUrl = head.indexOf('url');
    const iName = head.indexOf('событие');
    if (iUrl < 0) return reply.code(400).send({ error: 'Это не выгрузка постбеков: нет колонки URL' });
    if (table.length > 20000) return reply.code(400).send({ error: 'Слишком много строк (больше 20000)' });

    const NAMES: Record<string, string> = { 'регистрация': 'reg', 'первый депозит': 'ftd', 'повторный депозит': 'dep', 'комиссия': 'comm', 'вывод средств': 'wd', 'успешная заявка на вывод': 'wd' };
    const PATHS: Record<string, string> = { registration: 'reg', ftd: 'ftd', redeposit: 'dep', commission: 'comm' };
    type Ev = { event: string; trader: string; dt: string; amount: string; qp: URLSearchParams };
    const uniq = new Map<string, Ev>();
    const out = {
      rows: table.length, events: 0, duplicatesInFile: 0, otherHosts: 0, noTrader: 0, wdNotSuccess: 0,
      exists: 0, added: 0, unknown: 0, errors: 0, unknownTraders: 0, unknownIds: [] as string[],
      byType: {} as Record<string, { n: number; sum: number }>, noPay: 0, dry,
    };
    const HOSTS = /(^|\.)(affpartners\.io|hook\.eu1\.make\.com|hunterai\.space)$/i;
    for (const r of table) {
      let u: URL;
      try { u = new URL(r[iUrl]); } catch { continue; }
      if (!HOSTS.test(u.hostname)) { out.otherHosts++; continue; }
      let event = '';
      if (/affpartners\.io$/i.test(u.hostname)) event = PATHS[u.pathname.split('/').pop() ?? ''] ?? '';
      if (!event && iName >= 0) event = NAMES[(r[iName] ?? '').trim().toLowerCase()] ?? '';
      if (!event) continue;
      const qp = u.searchParams;
      const trader = (qp.get('trader_id') ?? '').trim();
      const dt = (qp.get('date_time') ?? '').trim();
      // Вывод считаем один раз, по успешному статусу. Заявки (pending) и отмены деньгами не являются
      if (event === 'wd' && (qp.get('status') ?? 'success') !== 'success') { out.wdNotSuccess++; continue; }
      // Строки Make без Pocket ID: это копии событий, у которых ID есть в других строках
      if (!trader) { out.noTrader++; continue; }
      const amount = event === 'reg' ? '' : (qp.get('sumdep') ?? qp.get('commission') ?? qp.get('wdr_sum') ?? '').trim();
      const key = event === 'reg' || event === 'ftd' ? `${event}|${trader}` : [event, trader, dt, Number(amount) || 0].join('|');
      const prev = uniq.get(key);
      if (prev) {
        out.duplicatesInFile++;
        if ((event === 'reg' || event === 'ftd') && dt && dt < prev.dt) uniq.set(key, { event, trader, dt, amount, qp });
        continue;
      }
      uniq.set(key, { event, trader, dt, amount, qp });
    }
    out.events = uniq.size;
    const monthStart = (await db.query(`SELECT to_char(date_trunc('month', now() AT TIME ZONE 'Europe/Kyiv'), 'YYYY-MM-DD HH24:MI:SS') AS m`)).rows[0].m as string;
    const unknownSet = new Set<string>();
    const list = [...uniq.values()].sort((x, y) => x.dt.localeCompare(y.dt));
    for (const ev of list) {
      const { event, trader, dt, amount, qp } = ev;
      const num = Number(amount) || 0;
      // уже принятый нашим сервером тот же постбек
      if (dt && (await db.query(`SELECT 1 FROM postback_log WHERE event = $1 AND query->>'trader_id' = $2 AND query->>'date_time' = $3 AND (result = 'ok' OR result LIKE 'дубль%') LIMIT 1`, [event, trader, dt])).rowCount) { out.exists++; continue; }
      const click = Number(qp.get('click_id'));
      const known = (await db.query('SELECT tg_id FROM leads WHERE trader_id = $1 OR tg_id = (SELECT tg_id FROM lead_pockets WHERE trader_id = $1) OR ($2::bigint IS NOT NULL AND tg_id = $2) LIMIT 1', [trader, Number.isSafeInteger(click) && click > 0 ? click : null])).rows[0];
      if (known && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dt)) {
        const dup = event === 'reg' || event === 'ftd'
          ? await db.query('SELECT 1 FROM events WHERE tg_id = $1 AND type = $2 LIMIT 1', [known.tg_id, event])
          : await db.query(`SELECT 1 FROM events WHERE tg_id = $1 AND type = $2 AND amount = $3::numeric AND abs(extract(epoch FROM created_at - ($4::timestamp AT TIME ZONE 'Etc/GMT-2'))) < 600 LIMIT 1`, [known.tg_id, event, num, dt]);
        if (dup.rowCount) { out.exists++; continue; }
      }
      const nopay = dt && dt < monthStart;
      if (known) {
        const t = (out.byType[event] ??= { n: 0, sum: 0 });
        t.n++; t.sum = Math.round((t.sum + num) * 100) / 100;
        if (nopay) out.noPay++;
      } else { out.unknown++; if (!unknownSet.has(trader)) { unknownSet.add(trader); out.unknownTraders++; if (out.unknownIds.length < 200) out.unknownIds.push(trader); } }
      if (dry) { if (known) out.added++; continue; }
      const tx = 'imp-' + createHash('sha1').update([event, trader, dt, amount].join('|')).digest('hex').slice(0, 16);
      const q = new URLSearchParams({ secret: config.postbackSecret, txid: tx, imported: '1' });
      if (nopay) q.set('nopay', '1');
      for (const [k, v] of qp) if (k !== 'secret' && k !== 'txid' && k !== 'nopay' && v !== '') q.set(k, v);
      if (event === 'wd') q.delete('status');
      await db.query(`DELETE FROM postback_log WHERE query->>'txid' = $1 AND result LIKE 'пропущен%'`, [tx]); // повторная загрузка не плодит строки
      const res = await app.inject({ method: 'GET', url: `/postback/${event}?${q.toString()}` });
      const o = res.json() as { ok?: boolean; ignored?: boolean; duplicate?: boolean };
      if (!o.ok) { out.errors++; continue; }
      // время из выгрузки партнёрки (UTC+2) получает и событие, и строка журнала, в том числе пропущенная
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dt)) {
        await db.query(`UPDATE postback_log SET created_at = ($2::timestamp AT TIME ZONE 'Etc/GMT-2') WHERE query->>'txid' = $1`, [tx, dt]);
        if (!o.ignored && !o.duplicate) await db.query(`UPDATE events SET created_at = ($2::timestamp AT TIME ZONE 'Etc/GMT-2') WHERE external_id = $1`, [`${event}:${tx}`, dt]);
      }
      if (o.ignored) continue;
      if (o.duplicate) { out.exists++; continue; }
      out.added++;
    }
    return { ok: true, ...out };
  });

  // Привязка Telegram ID к Pocket ID прямо из журнала постбеков. Лид заводится (или находится), все пропущенные
  // постбеки этого Pocket ID обрабатываются заново и попадают ему в статистику
  /** Повторно прогнать пропущенные постбеки этого Pocket ID на лида (после привязки или когда Pocket ID стал основным). Дата — как пришёл */
  async function replaySkipped(trader: string, tgId: number, only?: string) {
    const rows = (await db.query(
      `SELECT id, event, query, created_at FROM postback_log WHERE query->>'trader_id' = $1 AND result LIKE $2 ORDER BY created_at, id`, [trader, only ?? 'пропущен%'],
    )).rows as { id: string; event: string; query: Record<string, string>; created_at: string }[];
    let applied = 0, left = 0;
    for (const r of rows) {
      const qp = r.query ?? {};
      const amount = qp.sumdep ?? qp.commission ?? qp.wdr_sum ?? qp.amount ?? '';
      const tx = qp.txid && String(qp.txid).startsWith('imp-') ? String(qp.txid) : 'imp-' + createHash('sha1').update([r.event, trader, qp.date_time ?? '', amount].join('|')).digest('hex').slice(0, 16);
      await db.query('DELETE FROM postback_log WHERE id = $1', [r.id]);
      const q = new URLSearchParams({ secret: config.postbackSecret, txid: tx, click_id: String(tgId) });
      for (const [k, v] of Object.entries(qp)) if (k !== 'secret' && k !== 'txid' && k !== 'click_id' && v !== '') q.set(k, String(v));
      const res = await app.inject({ method: 'GET', url: `/postback/${r.event}?${q.toString()}` });
      const o = res.json() as { ok?: boolean; ignored?: boolean; duplicate?: boolean };
      await db.query(`UPDATE postback_log SET created_at = $2 WHERE query->>'txid' = $1`, [tx, r.created_at]);
      if (!o.ignored && !o.duplicate) { await db.query('UPDATE events SET created_at = $2 WHERE external_id = $1', [`${r.event}:${tx}`, r.created_at]); applied++; } else left++;
    }
    return { applied, left };
  }
  app.post('/postbacks/bind', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const trader = str(b.trader_id, 40);
    const tgRaw = str(b.tg_id, 20);
    if (!trader || !/^[A-Za-z0-9_-]+$/.test(trader)) return reply.code(400).send({ error: 'Нет Pocket ID' });
    if (!/^\d{5,15}$/.test(tgRaw)) return reply.code(400).send({ error: 'Telegram ID: только цифры' });
    if (!config.postbackSecret || config.postbackSecret.length < 16) return reply.code(500).send({ error: 'На сервере не задан POSTBACK_SECRET (от 16 символов)' });
    const tgId = Number(tgRaw);
    const other = (await db.query('SELECT tg_id FROM leads WHERE trader_id = $1 AND tg_id <> $2 UNION ALL SELECT tg_id FROM lead_pockets WHERE trader_id = $1 AND tg_id <> $2 LIMIT 1', [trader, tgId])).rows[0];
    if (other) return reply.code(409).send({ error: 'Этот Pocket ID уже привязан к Telegram ID ' + other.tg_id });
    const lead = (await db.query('SELECT trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    let second = false;
    // У человека уже есть другой Pocket ID: этот пишем в карточку вторым, события пойдут тому же лиду
    if (lead && lead.trader_id && lead.trader_id !== trader) {
      await db.query('INSERT INTO lead_pockets (trader_id, tg_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [trader, tgId]);
      second = true;
    } else if (lead) await db.query('UPDATE leads SET trader_id = $2 WHERE tg_id = $1', [tgId, trader]);
    else await db.query(`INSERT INTO leads (tg_id, trader_id, status) VALUES ($1,$2,'new')`, [tgId, trader]);
    const { applied, left } = await replaySkipped(trader, tgId);
    // Лид, заведённый вручную и ещё не открывавший бота: дата «Пришёл» = первое событие из постбеков
    await db.query(
      `UPDATE leads SET created_at = LEAST(created_at, (SELECT min(created_at) FROM events WHERE tg_id = $1 AND created_at IS NOT NULL)) WHERE tg_id = $1 AND bot_started IS NOT TRUE AND EXISTS (SELECT 1 FROM events WHERE tg_id = $1)`,
      [tgId],
    );
    return { ok: true, applied, left, second };
  });

  // Закрепление лида за стримером (или снятие). Меняется только владелец: «Откуда пришёл» и ссылка остаются как были (органика остаётся органикой),
  // а ссылки на регистрацию, промокод и имя менеджера в боте и Mini App берутся у нового владельца
  // Тимлидер меняет владельца только у лидов своей команды (или незакреплённых) и только на своих стримеров
  app.patch<{ Params: { tgId: string } }>('/leads/:tgId/owner', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const me = req.staff!;
    const raw = (req.body as any)?.owner_id;
    const owner = raw === null || raw === '' || raw === undefined ? null : Number(raw);
    if (owner !== null && !(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND active`, [owner])).rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    if (me.role === 'teamlead') {
      const cur = (await db.query(`SELECT owner_id, coalesce(lead_role, 'lead') AS lr FROM leads WHERE tg_id = $1`, [Number(req.params.tgId)])).rows[0];
      const mine = async (id: number | null) => id === null || id === me.id || ((await db.query('SELECT 1 FROM staff WHERE id = $1 AND parent_id = $2', [id, me.id])).rowCount ?? 0) > 0;
      if (!cur || cur.lr !== 'lead' || !(await mine(cur.owner_id))) return reply.code(403).send({ error: 'Это лид не вашей команды' });
      if (!(await mine(owner))) return reply.code(403).send({ error: 'Закрепить можно только за стримером своей команды' });
    }
    const prev = (await db.query('SELECT owner_id FROM leads WHERE tg_id = $1', [Number(req.params.tgId)])).rows[0];
    const r = await db.query('UPDATE leads SET owner_id = $2, taken_from = NULL WHERE tg_id = $1 RETURNING tg_id', [Number(req.params.tgId), owner]);
    if (r.rowCount) await syncRefReward(Number(req.params.tgId)).catch(() => {});
    if (r.rowCount && prev && prev.owner_id !== owner) await leadLog(req.params.tgId, 'owner', `${me.name} сменил владельца вручную: ${await staffName(prev.owner_id)} → ${await staffName(owner)}`, me.id);
    if (!r.rowCount) return reply.code(404).send({ error: 'Лид не найден' });
    return { ok: true };
  });

  // Удаление одного постбека: запись журнала, а с флагом with_event ещё и событие (депозит/комиссия) из базы
  app.delete<{ Params: { id: string }; Querystring: { with_event?: string } }>('/postbacks/:id', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const row = (await db.query('SELECT event_id FROM postback_log WHERE id = $1', [id])).rows[0];
    if (!row) return reply.code(404).send({ error: 'Запись не найдена' });
    let removedEvent = false;
    if (req.query.with_event && row.event_id) {
      const ev = (await db.query('SELECT tg_id, type FROM events WHERE id = $1', [row.event_id])).rows[0];
      removedEvent = ((await db.query('DELETE FROM events WHERE id = $1', [row.event_id])).rowCount ?? 0) > 0;
      // Событие удалено совсем: убираем и его следы у лида (уведомление стримеру, статус и доступ), чтобы счётчики сошлись
      if (removedEvent && ev) await rollbackLeadAfterEventRemoval(Number(ev.tg_id), String(ev.type));
    }
    await db.query('DELETE FROM postback_log WHERE id = $1', [id]);
    return { ok: true, removedEvent };
  });

  // Сколько новых постбеков с прошлого просмотра страницы (без комиссий, импорта и ручных добавлений): цифра у «Постбеки» в меню
  // Тимлид видит постбеки лидов своей команды, без правки и удаления
  const pbScope = (me: Staff) => (me.role === 'teamlead' ? `AND event <> 'comm' AND tg_id IN (SELECT d.tg_id FROM leads d JOIN staff o ON o.id = d.owner_id WHERE o.id = ${me.id} OR o.parent_id = ${me.id})` : '');
  app.get('/postbacks/count', { preHandler: need('admin', 'teamlead') }, async (req) => {
    const seen = (await db.query('SELECT pb_seen_at FROM staff WHERE id = $1', [req.staff!.id])).rows[0]?.pb_seen_at as Date | null;
    if (!seen) {
      await db.query('UPDATE staff SET pb_seen_at = now() WHERE id = $1', [req.staff!.id]);
      return { n: 0 };
    }
    const r = await db.query(
      `SELECT count(*)::int AS n FROM postback_log
        WHERE created_at > $1 AND event <> 'comm' AND coalesce(query->>'imported', '') <> '1' AND coalesce(query->>'manual', '') <> '1' ${pbScope(req.staff!)}`,
      [seen],
    );
    return { n: r.rows[0].n };
  });
  app.post('/postbacks/seen', { preHandler: need('admin', 'teamlead') }, async (req) => {
    await db.query('UPDATE staff SET pb_seen_at = now() WHERE id = $1', [req.staff!.id]);
    return { ok: true };
  });

  // Журнал постбеков для админа
  app.get<{ Querystring: { from?: string; to?: string } }>('/postbacks', { preHandler: need('admin', 'teamlead') }, async (req) => {
    const ok = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
    const from = ok(req.query.from), to = ok(req.query.to);
    const r = await db.query(
      `SELECT id, event, query, tg_id, result, created_at, event_id FROM postback_log
        WHERE ($1::date IS NULL OR (created_at AT TIME ZONE 'Europe/Kyiv')::date >= $1::date)
          AND ($2::date IS NULL OR (created_at AT TIME ZONE 'Europe/Kyiv')::date <= $2::date) ${pbScope(req.staff!)}
        ORDER BY created_at DESC, id DESC LIMIT 5000`,
      [from, to],
    );
    return r.rows;
  });

  // Команды медиа (вкладки в «Медиа»): у каждой свои трейдеры и каналы, новости и отзывы. ?team= / team_id: какая команда, без него Основная
  const teamParam = async (v: unknown): Promise<number | null> => {
    if (v === undefined || v === null || v === '') return mainMediaTeam();
    const id = Number(v);
    return Number.isInteger(id) && (await db.query('SELECT 1 FROM media_teams WHERE id = $1', [id])).rowCount ? id : null;
  };
  // Сколько людей прямо сейчас с открытым Mini App (для плашки «онлайн» на дашборде)
  // Сколько сейчас с открытым Mini App и кто именно. Тимлиду поимённо - только клиенты его команды, остальные числом
  app.get('/online', { preHandler: need('admin', 'teamlead') }, async (req) => {
    const o = onlineNow();
    const lead = req.staff!.role === 'teamlead' ? req.staff!.id : null;
    const ids = o.ids.map((x) => x.id);
    const rows = ids.length
      ? (await db.query(
          `SELECT d.tg_id::text AS tg_id, d.first_name, d.username, d.lead_role, d.status, st.name AS owner_name
             FROM leads d LEFT JOIN staff st ON st.id = d.owner_id
            WHERE d.tg_id = ANY($1::bigint[]) AND ($2::int IS NULL OR d.owner_id = $2 OR st.parent_id = $2)`,
          [ids, lead],
        )).rows
      : [];
    const at = new Map(o.ids.map((x) => [String(x.id), x.at]));
    rows.sort((a, b) => (at.get(b.tg_id) ?? 0) - (at.get(a.tg_id) ?? 0));
    return { total: o.total, staff: o.staff, list: rows, hidden: Math.max(0, o.total - rows.length) };
  });

  app.get('/media/teams', { preHandler: need('admin') }, async () => {
    await mainMediaTeam();
    return (
      await db.query(
        `SELECT t.id, t.title, t.is_main, t.teamlead_id, t.show_traders, t.show_live, s.name AS teamlead_name,
                (SELECT count(*)::int FROM media_items m WHERE m.team_id = t.id) AS items,
                (SELECT count(*)::int FROM news n WHERE n.team_id = t.id) AS news,
                (SELECT count(*)::int FROM reviews r WHERE r.team_id = t.id AND r.status = 'pending') AS pending
           FROM media_teams t LEFT JOIN staff s ON s.id = t.teamlead_id ORDER BY t.is_main DESC, t.id`,
      )
    ).rows;
  });
  app.post('/media/teams', { preHandler: need('admin') }, async (req) => {
    const n = Number((await db.query('SELECT count(*) AS n FROM media_teams')).rows[0].n);
    const title = str(((req.body ?? {}) as Record<string, unknown>).title, 40) || 'Команда ' + (n + 1);
    return { ok: true, id: (await db.query('INSERT INTO media_teams (title) VALUES ($1) RETURNING id', [title])).rows[0].id };
  });
  // Название и тимлидер команды (тимлидер или админ, временно ведущий команду). Тимлидер у одной команды: его клиенты (и клиенты его стримеров) видят медиа этой команды
  app.patch<{ Params: { id: string } }>('/media/teams/:id', { preHandler: need('admin') }, async (req, reply) => {
    const id = Number(req.params.id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const t = (await db.query('SELECT id, is_main FROM media_teams WHERE id = $1', [id])).rows[0];
    if (!t) return reply.code(404).send({ error: 'Команда не найдена' });
    if (b.title !== undefined) {
      const title = str(b.title, 40);
      if (!title) return reply.code(400).send({ error: 'Введите название команды' });
      await db.query('UPDATE media_teams SET title = $2 WHERE id = $1', [id, title]);
    }
    // Показывать ли клиентам блок трейдеров и уведомления об эфирах
    if (typeof b.show_traders === 'boolean') await db.query('UPDATE media_teams SET show_traders = $2 WHERE id = $1', [id, b.show_traders]);
    if (typeof b.show_live === 'boolean') await db.query('UPDATE media_teams SET show_live = $2 WHERE id = $1', [id, b.show_live]);
    if (b.teamlead_id !== undefined) {
      if (t.is_main) return reply.code(400).send({ error: 'Основная команда без тимлидера: её видят органика и клиенты без тимлидера' });
      const lead = b.teamlead_id ? Number(b.teamlead_id) : null;
      if (lead && !(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND role IN ('teamlead', 'admin') AND deleted_at IS NULL`, [lead])).rowCount) return reply.code(400).send({ error: 'Выберите тимлидера или админа' });
      const busy = lead ? (await db.query('SELECT title FROM media_teams WHERE teamlead_id = $1 AND id <> $2', [lead, id])).rows[0] : null;
      if (busy) return reply.code(409).send({ error: `Этот тимлидер уже закреплён за командой «${busy.title}»` });
      await db.query('UPDATE media_teams SET teamlead_id = $2 WHERE id = $1', [id, lead]);
    }
    return { ok: true };
  });
  // Удалить команду вместе с её трейдерами, новостями и отзывами. Её клиенты снова видят Основную
  app.delete<{ Params: { id: string } }>('/media/teams/:id', { preHandler: need('admin') }, async (req, reply) => {
    const r = await db.query('DELETE FROM media_teams WHERE id = $1 AND NOT is_main RETURNING id', [Number(req.params.id)]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Основную команду удалить нельзя' });
    return { ok: true };
  });

  // Новости команды для вкладки «Медиа» в Mini App
  // Ссылка новости (необязательная): пусто → null, не https/http → false (ошибка). t.me/... без протокола дополняем
  const newsUrl = (v: unknown): string | null | false => {
    let u = str(v, 500).trim();
    if (!u) return null;
    if (/^(t\.me|telegram\.me)\//i.test(u)) u = 'https://' + u;
    return /^https?:\/\/[^\s]+\.[^\s]+$/i.test(u) ? u : false;
  };
  // Тексты без английской версии: админ выгружает файл, переводы потом вписываются при запуске (i18nFill.ts)
  app.get('/i18n/export', { preHandler: need('admin') }, async () => exportTexts());
  app.get<{ Querystring: { team?: string } }>('/news', { preHandler: need('admin') }, async (req, reply) => {
    const team = await teamParam(req.query.team);
    if (!team) return reply.code(404).send({ error: 'Команда не найдена' });
    return (await db.query(`SELECT n.id, n.title, n.body, n.title_en, n.body_en, n.url, n.created_at, s.name AS author FROM news n LEFT JOIN staff s ON s.id = n.created_by WHERE n.team_id = $1 ORDER BY n.id DESC LIMIT 200`, [team])).rows;
  });
  app.post('/news', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const title = str(b.title, 120), body = str(b.body, 3000);
    if (!title) return reply.code(400).send({ error: 'Укажите заголовок' });
    if (!body) return reply.code(400).send({ error: 'Напишите текст новости' });
    const team = await teamParam(b.team_id);
    if (!team) return reply.code(404).send({ error: 'Команда не найдена' });
    const url = newsUrl(b.url);
    if (url === false) return reply.code(400).send({ error: 'Ссылка должна начинаться с https://' });
    const r = await db.query('INSERT INTO news (title, body, created_by, team_id, url, title_en, body_en) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [title, body, req.staff!.id, team, url, str(b.title_en, 120), str(b.body_en, 3000)]);
    return { ok: true, id: r.rows[0].id };
  });
  app.put<{ Params: { id: string } }>('/news/:id', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const title = str(b.title, 120), body = str(b.body, 3000);
    if (!title || !body) return reply.code(400).send({ error: 'Заполните заголовок и текст' });
    const url = newsUrl(b.url);
    if (url === false) return reply.code(400).send({ error: 'Ссылка должна начинаться с https://' });
    const r = await db.query('UPDATE news SET title = $2, body = $3, url = $4, title_en = $5, body_en = $6 WHERE id = $1', [Number(req.params.id), title, body, url, str(b.title_en, 120), str(b.body_en, 3000)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Новость не найдена' });
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/news/:id', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM news WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // Медиа для Mini App: трейдеры и каналы
  app.get<{ Querystring: { team?: string } }>('/media', { preHandler: need('admin') }, async (req, reply) => {
    const team = await teamParam(req.query.team);
    if (!team) return reply.code(404).send({ error: 'Команда не найдена' });
    return (await db.query('SELECT id, kind, title, subtitle, url, country, contact_url, staff_id, sort, active FROM media_items WHERE team_id = $1 ORDER BY kind DESC, sort, id', [team])).rows;
  });
  function cleanMedia(b: Record<string, unknown>) {
    const kind = str(b.kind, 10);
    const title = str(b.title, 80);
    const url = str(b.url, 300);
    if (!['trader', 'channel'].includes(kind)) return 'Неверный тип';
    if (!title) return 'Укажите название';
    if (!/^https:\/\/[^\s]+$/.test(url)) return 'Ссылка должна начинаться с https://';
    const country = str(b.country, 2).toUpperCase();
    if (country && !/^[A-Z]{2}$/.test(country)) return 'Неверная страна';
    const contact = str(b.contact_url, 300);
    if (contact && !/^https:\/\/t\.me\/[A-Za-z][A-Za-z0-9_]{3,31}\/?$/.test(contact)) return 'Личка: ссылка вида https://t.me/имя';
    const staffId = Number(b.staff_id);
    return { kind, title, url, subtitle: str(b.subtitle, 80) || null, country: country || null, contact_url: contact || null, staff_id: Number.isInteger(staffId) && staffId > 0 ? staffId : null, sort: Math.trunc(num(b.sort)) };
  }
  // Контакты команды для всех сотрудников: значки Telegram и Discord в меню над именем. Ссылки меняет админ (шестерёнка → «Контакты»)
  app.get('/contacts', { preHandler: auth }, async () => {
    const r = (await db.query(`SELECT key, value FROM app_settings WHERE key IN ('contact_tg','contact_discord')`)).rows as { key: string; value: string }[];
    const v = (k: string) => r.find((x) => x.key === k)?.value || '';
    return { telegram: v('contact_tg'), discord: v('contact_discord') };
  });
  app.put('/contacts', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const out: [string, string][] = [];
    for (const [key, field, name] of [['contact_tg', 'telegram', 'Telegram'], ['contact_discord', 'discord', 'Discord']] as const) {
      let u = str(b[field], 300).trim();
      if (u && /^(t\.me|discord\.gg|discord\.com)\//i.test(u)) u = 'https://' + u;
      if (u && !/^https:\/\/\S+$/i.test(u)) return reply.code(400).send({ error: `${name}: ссылка должна начинаться с https://` });
      out.push([key, u]);
    }
    for (const [key, u] of out)
      await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, u]);
    return { ok: true };
  });

  // Ссылка кнопки «Попробовать демо» в Тренажёре Mini App
  app.get('/app-settings/demo', { preHandler: need('admin') }, async () => {
    const r = (await db.query(`SELECT value FROM app_settings WHERE key = 'demo_url'`)).rows[0];
    return { url: r?.value ?? '' };
  });
  app.put('/app-settings/demo', { preHandler: need('admin') }, async (req, reply) => {
    const url = str(((req.body ?? {}) as Record<string, unknown>).url, 500);
    if (url && !/^https:\/\/\S+$/i.test(url)) return reply.code(400).send({ error: 'Ссылка должна начинаться с https://' });
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('demo_url', $1, now()) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
      [url || null],
    );
    return { ok: true };
  });
  // Сразу перечитать из Telegram названия каналов, подписчиков и аватарки (иначе обновятся сами через 5 минут)
  // Сбросить кэш Telegram и сразу подтянуть название и подписчиков основного канала (первого канала команды)
  app.post('/media/refresh', { preHandler: need('admin') }, async (req) => {
    clearTgCaches();
    const team = await teamParam(((req.body ?? {}) as Record<string, unknown>).team_id);
    const ch = team ? (await db.query(`SELECT id, url FROM media_items WHERE team_id = $1 AND kind = 'channel' ORDER BY sort, id LIMIT 1`, [team])).rows[0] : null;
    return { ok: true, channel: ch ? { id: ch.id, ...(await freshChannelInfo(ch.url)) } : null };
  });
  app.post('/media', { preHandler: need('admin') }, async (req, reply) => {
    const m = cleanMedia((req.body ?? {}) as Record<string, unknown>);
    if (typeof m === 'string') return reply.code(400).send({ error: m });
    const team = await teamParam(((req.body ?? {}) as Record<string, unknown>).team_id);
    if (!team) return reply.code(404).send({ error: 'Команда не найдена' });
    const r = await db.query(
      'INSERT INTO media_items (kind, title, subtitle, url, sort, country, contact_url, staff_id, team_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [m.kind, m.title, m.subtitle, m.url, m.sort, m.country, m.contact_url, m.staff_id, team],
    );
    return { id: r.rows[0].id };
  });
  app.put<{ Params: { id: string } }>('/media/:id', { preHandler: need('admin') }, async (req, reply) => {
    const m = cleanMedia((req.body ?? {}) as Record<string, unknown>);
    if (typeof m === 'string') return reply.code(400).send({ error: m });
    const r = await db.query(
      'UPDATE media_items SET kind=$2, title=$3, subtitle=$4, url=$5, sort=$6, country=$7, contact_url=$8, staff_id=$9 WHERE id=$1',
      [Number(req.params.id), m.kind, m.title, m.subtitle, m.url, m.sort, m.country, m.contact_url, m.staff_id],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Запись не найдена' });
    return { ok: true };
  });
  // Глазик: показывать в Mini App или скрыть (запись остаётся, её можно вернуть)
  app.patch<{ Params: { id: string } }>('/media/:id/visible', { preHandler: need('admin') }, async (req) => {
    await db.query('UPDATE media_items SET active = $2 WHERE id = $1', [Number(req.params.id), Boolean((req.body as any)?.visible)]);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/media/:id', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM media_items WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // Отзывы: админ пишет сам, отзывы клиентов из Mini App проходят проверку и выходят после «Опубликовать»
  const REVIEW_COLS = `id, tg_id, author, rating, body, body_en, reply, reply_en, reply_at, (SELECT name FROM staff WHERE id = reviews.reply_by) AS reply_by_name, status, by_admin, created_at, (photo IS NOT NULL) AS has_photo, photo_key,
    (SELECT username FROM leads l WHERE l.tg_id = reviews.tg_id) AS username`;
  // Сколько отзывов ждут проверки: цифра у пункта «Медиа» в меню
  app.get('/reviews/count', { preHandler: need('admin') }, async () => ({
    pending: Number((await db.query(`SELECT count(*)::int AS n FROM reviews WHERE status = 'pending'`)).rows[0].n),
  }));
  app.get<{ Querystring: { team?: string } }>('/reviews', { preHandler: need('admin') }, async (req, reply) => {
    const team = await teamParam(req.query.team);
    if (!team) return reply.code(404).send({ error: 'Команда не найдена' });
    return (await db.query(`SELECT ${REVIEW_COLS} FROM reviews WHERE team_id = $1 ORDER BY (status = 'pending') DESC, created_at DESC, id DESC`, [team])).rows;
  });
  app.get<{ Params: { id: string } }>('/reviews/:id/photo', { preHandler: need('admin') }, async (req, reply) => {
    const r = (await db.query('SELECT photo, photo_type FROM reviews WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!r?.photo) return reply.code(404).send({ error: 'Не найдено' });
    return reply.type(r.photo_type).header('Cache-Control', 'private, max-age=3600').send(r.photo);
  });
  app.post('/reviews', { preHandler: need('admin'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const author = str(b.author, 60);
    const rating = cleanRating(b.rating);
    const body = cleanReviewText(b.body);
    if (!author) return reply.code(400).send({ error: 'Укажите имя автора' });
    if (!rating) return reply.code(400).send({ error: 'Поставьте оценку от 1 до 5' });
    if (body.length < 2) return reply.code(400).send({ error: 'Напишите текст отзыва' });
    const ph = parseReviewPhoto(b.photo);
    if (typeof ph === 'string') return reply.code(400).send({ error: ph });
    const team = await teamParam(b.team_id);
    if (!team) return reply.code(404).send({ error: 'Команда не найдена' });
    const r = await db.query(
      `INSERT INTO reviews (author, rating, body, photo, photo_type, photo_key, status, by_admin, team_id, body_en) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8,$9) RETURNING id`,
      [author, rating, body, ph?.data ?? null, ph?.type ?? null, ph?.key ?? null, b.status === 'hidden' ? 'hidden' : 'published', team, b.body_en === undefined ? '' : cleanReviewText(b.body_en)],
    );
    return { id: r.rows[0].id };
  });
  app.put<{ Params: { id: string } }>('/reviews/:id', { preHandler: need('admin'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = Number(req.params.id);
    const cur = (await db.query('SELECT id FROM reviews WHERE id = $1', [id])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Отзыв не найден' });
    const author = str(b.author, 60);
    const rating = cleanRating(b.rating);
    const body = cleanReviewText(b.body);
    if (!author) return reply.code(400).send({ error: 'Укажите имя автора' });
    if (!rating) return reply.code(400).send({ error: 'Поставьте оценку от 1 до 5' });
    if (body.length < 2) return reply.code(400).send({ error: 'Напишите текст отзыва' });
    const status = ['pending', 'published', 'hidden'].includes(String(b.status)) ? String(b.status) : null;
    // body_en меняем, только если его прислали: кнопки «Опубликовать» / «Скрыть» его не шлют
    await db.query('UPDATE reviews SET author = $2, rating = $3, body = $4, status = coalesce($5, status), body_en = coalesce($6, body_en) WHERE id = $1', [id, author, rating, body, status, b.body_en === undefined ? null : cleanReviewText(b.body_en)]);
    if (b.remove_photo) await db.query('UPDATE reviews SET photo = NULL, photo_type = NULL, photo_key = NULL WHERE id = $1', [id]);
    const ph = parseReviewPhoto(b.photo);
    if (typeof ph === 'string') return reply.code(400).send({ error: ph });
    if (ph) await db.query('UPDATE reviews SET photo = $2, photo_type = $3, photo_key = $4 WHERE id = $1', [id, ph.data, ph.type, ph.key]);
    await payReview(id);   // опубликован первый отзыв клиента — токены
    return { ok: true };
  });
  // Ответ команды на отзыв: виден в Mini App под отзывом. Пустой текст — ответ удаляется. Автору при первом ответе — сообщение в бота
  app.put<{ Params: { id: string } }>('/reviews/:id/reply', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = Number(req.params.id);
    const cur = (await db.query('SELECT r.id, r.tg_id, r.reply, r.status, r.by_admin, l.lang FROM reviews r LEFT JOIN leads l ON l.tg_id = r.tg_id WHERE r.id = $1', [id])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Отзыв не найден' });
    const text = cleanReviewText(b.reply);
    const textEn = cleanReviewText(b.reply_en);
    if (!text && textEn) return reply.code(400).send({ error: 'Напишите ответ на русском' });
    if (!text) {
      await db.query('UPDATE reviews SET reply = NULL, reply_en = NULL, reply_at = NULL, reply_by = NULL WHERE id = $1', [id]);
      return { ok: true };
    }
    await db.query('UPDATE reviews SET reply = $2, reply_en = $3, reply_at = coalesce(reply_at, now()), reply_by = $4 WHERE id = $1', [id, text, textEn || null, req.staff!.id]);
    let sent = false;
    if (!cur.reply && cur.tg_id && !cur.by_admin && cur.status === 'published') {
      const msg = cur.lang === 'en'
        ? 'Hunter Team replied to your review. Open the app → «Signal» → «Hunter Team — media» at the bottom → «Reviews».'
        : 'Hunter Team ответила на ваш отзыв. Откройте приложение → «Сигнал» → внизу «Hunter Team — медиа» → «Отзывы».';
      try { await bot.api.sendMessage(Number(cur.tg_id), msg); sent = true; } catch { /* бот заблокирован — не страшно */ }
    }
    return { ok: true, sent };
  });
  app.delete<{ Params: { id: string } }>('/reviews/:id', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM reviews WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // Шаблоны сообщений бота: новый сигнал и «стример в эфире»
  const tplKey = (k: string): TemplateKey | null => ((TEMPLATE_KEYS as readonly string[]).includes(k) ? (k as TemplateKey) : null);
  app.get('/push/templates', { preHandler: need('admin') }, async () => {
    const rows = (await db.query(`SELECT key, enabled, text, text_en, buttons, segment, channels, to_staff_channel, (photo IS NOT NULL) AS has_photo, (photo_down IS NOT NULL) AS has_photo_down, updated_at FROM push_templates ORDER BY key DESC`)).rows;
    return rows.map((r) => ({ ...r, text_en: r.text_en || (DEFAULTS[r.key as TemplateKey] && r.text === DEFAULTS[r.key as TemplateKey].text ? DEFAULTS_EN[r.key as TemplateKey] : '') }));
  });
  app.get<{ Params: { key: string } }>('/push/templates/:key/photo', { preHandler: need('admin') }, async (req, reply) => {
    const down = (req.query as Record<string, string>).down === '1';
    const r = (await db.query(down ? 'SELECT photo_down AS photo, photo_down_type AS photo_type FROM push_templates WHERE key = $1' : 'SELECT photo, photo_type FROM push_templates WHERE key = $1', [req.params.key])).rows[0];
    if (!r?.photo) return reply.code(404).send({ error: 'Не найдено' });
    return reply.type(r.photo_type).header('Cache-Control', 'no-cache').send(r.photo);
  });
  app.put<{ Params: { key: string } }>('/push/templates/:key', { preHandler: need('admin'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const key = tplKey(req.params.key);
    if (!key) return reply.code(404).send({ error: 'Шаблон не найден' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = (await db.query('SELECT (photo IS NOT NULL) AS has_photo FROM push_templates WHERE key = $1', [key])).rows[0];
    const text = str(b.text, 4000);
    const buttons = cleanButtons(b.buttons);
    if (typeof buttons === 'string') return reply.code(400).send({ error: buttons });
    const segment = str(b.segment, 20);
    const okSeg = segment === 'none' || (segment === 'own' && key === 'live') || segment in SEGMENTS;
    if (!okSeg) return reply.code(400).send({ error: 'Неизвестный список получателей' });
    const rawCh = Array.isArray(b.channels) ? b.channels : String(b.channels ?? '').split(/[\s,;]+/);
    const channels = [...new Set(rawCh.map((x) => String(x).trim()).filter(Boolean).map((x) => normChannel(x) || x))];
    if (channels.length > 10) return reply.code(400).send({ error: 'Каналов не больше десяти' });
    const badCh = channels.find((c) => !CHANNEL_RE.test(c));
    if (badCh) return reply.code(400).send({ error: `Канал «${badCh}»: укажите @имя_канала или числовой id вида -1001234567890` });
    const ph = parseReviewPhoto(b.photo);
    if (typeof ph === 'string') return reply.code(400).send({ error: ph.replace('Фото', 'Картинка') });
    const hasPhoto = ph ? true : b.remove_photo ? false : Boolean(cur?.has_photo);
    const enabled = Boolean(b.enabled);
    if (enabled && !text && !hasPhoto) return reply.code(400).send({ error: 'Нужен текст или картинка' });
    if (enabled && segment === 'none' && !channels.length && !(key === 'live' && b.to_staff_channel !== false)) return reply.code(400).send({ error: 'Выберите получателей или добавьте канал' });
    await db.query(
      'UPDATE push_templates SET enabled = $2, text = $3, buttons = $4, segment = $5, channels = $6, to_staff_channel = $7, text_en = $8, updated_at = now() WHERE key = $1',
      [key, enabled, text, JSON.stringify(buttons), segment, JSON.stringify(channels), b.to_staff_channel !== false, str(b.text_en, 4000)],
    );
    if (b.remove_photo) await db.query('UPDATE push_templates SET photo = NULL, photo_type = NULL WHERE key = $1', [key]);
    if (ph) await db.query('UPDATE push_templates SET photo = $2, photo_type = $3 WHERE key = $1', [key, ph.data, ph.type]);
    // Шаблон «Новый сигнал»: вторая картинка — для сигнала «вниз»
    if (key === 'signal') {
      const pd = parseReviewPhoto(b.photo_down);
      if (typeof pd === 'string') return reply.code(400).send({ error: pd.replace('Фото', 'Картинка «Вниз»') });
      if (b.remove_photo_down) await db.query('UPDATE push_templates SET photo_down = NULL, photo_down_type = NULL WHERE key = $1', [key]);
      if (pd) await db.query('UPDATE push_templates SET photo_down = $2, photo_down_type = $3 WHERE key = $1', [key, pd.data, pd.type]);
    }
    return { ok: true };
  });
  app.post<{ Params: { key: string } }>('/push/templates/:key/reset', { preHandler: need('admin') }, async (req, reply) => {
    const key = tplKey(req.params.key);
    if (!key) return reply.code(404).send({ error: 'Шаблон не найден' });
    const d = DEFAULTS[key];
    await db.query("UPDATE push_templates SET text = $2, buttons = $3, text_en = '', updated_at = now() WHERE key = $1", [key, d.text, JSON.stringify(d.buttons)]);
    return { ok: true };
  });

  // Ответы бота на кнопки воронки и /start
  const replyKey = (k: string): ReplyKey | null => ((REPLY_KEYS as readonly string[]).includes(k) ? (k as ReplyKey) : null);
  app.get('/bot-replies', { preHandler: need('admin') }, async () => {
    const rows = (await db.query(`SELECT key, text, text_en, buttons, (photo IS NOT NULL) AS has_photo, updated_at FROM bot_replies`)).rows;
    return rows.map((r) => ({ ...r, text_en: r.text_en || (REPLY_DEFAULTS[r.key as ReplyKey] && r.text === REPLY_DEFAULTS[r.key as ReplyKey].text ? REPLY_DEFAULTS_EN[r.key as ReplyKey] : '') }));
  });
  app.get<{ Params: { key: string } }>('/bot-replies/:key/photo', { preHandler: need('admin') }, async (req, reply) => {
    const r = (await db.query('SELECT photo, photo_type FROM bot_replies WHERE key = $1', [req.params.key])).rows[0];
    if (!r?.photo) return reply.code(404).send({ error: 'Не найдено' });
    return reply.type(r.photo_type).header('Cache-Control', 'no-cache').send(r.photo);
  });
  app.put<{ Params: { key: string } }>('/bot-replies/:key', { preHandler: need('admin'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const key = replyKey(req.params.key);
    if (!key) return reply.code(404).send({ error: 'Ответ не найден' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = (await db.query('SELECT (photo IS NOT NULL) AS has_photo FROM bot_replies WHERE key = $1', [key])).rows[0];
    const text = str(b.text, 4000);
    const buttons = cleanButtons(b.buttons);
    if (typeof buttons === 'string') return reply.code(400).send({ error: buttons });
    const ph = parseReviewPhoto(b.photo);
    if (typeof ph === 'string') return reply.code(400).send({ error: ph.replace('Фото', 'Картинка') });
    const hasPhoto = ph ? true : b.remove_photo ? false : Boolean(cur?.has_photo);
    if (!text && !hasPhoto) return reply.code(400).send({ error: 'Нужен текст или картинка' });
    await db.query(
      `INSERT INTO bot_replies (key, text, text_en, buttons, updated_at) VALUES ($1,$2,$4,$3,now())
       ON CONFLICT (key) DO UPDATE SET text = EXCLUDED.text, text_en = EXCLUDED.text_en, buttons = EXCLUDED.buttons, updated_at = now()`,
      [key, text, JSON.stringify(buttons), str(b.text_en, 4000)],
    );
    if (b.remove_photo) await db.query('UPDATE bot_replies SET photo = NULL, photo_type = NULL WHERE key = $1', [key]);
    if (ph) await db.query('UPDATE bot_replies SET photo = $2, photo_type = $3 WHERE key = $1', [key, ph.data, ph.type]);
    return { ok: true };
  });
  app.post<{ Params: { key: string } }>('/bot-replies/:key/reset', { preHandler: need('admin') }, async (req, reply) => {
    const key = replyKey(req.params.key);
    if (!key) return reply.code(404).send({ error: 'Ответ не найден' });
    const d = REPLY_DEFAULTS[key];
    await db.query("UPDATE bot_replies SET text = $2, buttons = $3, text_en = '', photo = NULL, photo_type = NULL, updated_at = now() WHERE key = $1", [key, d.text, JSON.stringify(d.buttons)]);
    return { ok: true };
  });

  // Сигналы. Публикует человек. Случайный режим есть только для тестов и виден только тестовым аккаунтам
  const PAIR = /^[A-Za-z0-9]{2,8}\/[A-Za-z0-9]{2,8}( OTC)?$/;
  const EXPIRY = [1, 2, 3, 5, 10, 15];
  // Пока общие сигналы публикуются только с экспирацией 5 секунд
  const EXPIRY_SEC = [5];

  async function publishSignal(o: { pair: string; direction: 'up' | 'down'; expiry: number; expirySec?: number; enterIn: number; entryAt?: Date; note: string | null; source: 'analyst' | 'test' | 'engine'; isTest: boolean; by: number; push: boolean }) {
    const entryAt = o.entryAt ?? new Date(Date.now() + o.enterIn * 60_000);
    const ins = await db.query(
      `INSERT INTO signals (pair, direction, expiry_min, expiry_sec, entry_at, note, source, is_test, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [o.pair, o.direction, o.expiry, o.expirySec ?? null, entryAt, o.note, o.source, o.isTest, o.by],
    );
    let pushed = 0;
    let chErrors: string[] = [];
    {
      // Текст, кнопки, получатели и каналы берутся из шаблона «Новый сигнал» (Пуши → Шаблоны)
      const r = await dispatchTemplate('signal', {
        vars: {
          'пара': o.pair,
          'направление': o.direction === 'up' ? 'вверх' : 'вниз',
          'экспирация': o.expirySec ? `${o.expirySec} сек` : `${o.expiry} мин`,
          'время': `{время:${entryAt.getTime()}}`,
          'сделка': o.direction === 'up' ? 'BUY (Вверх)' : 'SELL (Вниз)',
          'вход': new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: config.pushTz }).format(entryAt),
        },
        direction: o.direction,
        varsEn: {
          'направление': o.direction === 'up' ? 'up' : 'down',
          'экспирация': o.expirySec ? `${o.expirySec} sec` : `${o.expiry} min`,
          'сделка': o.direction === 'up' ? 'BUY (Up)' : 'SELL (Down)',
        },
        createdBy: o.by,
        channelsOnly: !o.push,
        // Галочка «Отправить пуш»: всем лидам, кто запускал бота, независимо от статуса
        segment: 'all',
      });
      pushed = r.users + r.channels;
      chErrors = r.chErrors ?? [];
    }
    return { id: ins.rows[0].id, pushed, chErrors };
  }

  // Итог сигнала даёт человек: плюс (со входа или с перекрытия №) либо минус. Уходит всем по шаблону «Результат сигнала»
  app.post<{ Params: { id: string } }>('/signals/:id/result', { preHandler: need('admin', 'analyst'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const result = b.result === 'win' || b.result === 'loss' ? b.result : null;
    if (!result) return reply.code(400).send({ error: 'Выберите плюс или минус' });
    const maxEv = Number((await db.query('SELECT max_events FROM signal_settings WHERE id = 1')).rows[0]?.max_events) || 4;
    const step = result === 'win' ? Math.trunc(Number(b.step ?? 0)) : null;
    if (step !== null && !(step >= 0 && step < maxEv)) return reply.code(400).send({ error: 'Неверный шаг: со входа или перекрытие 1–' + (maxEv - 1) });
    const sg = (await db.query('SELECT id, pair, direction, expiry_min, expiry_sec, entry_at, requested_by, is_test, result, gif_kind FROM signals WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!sg) return reply.code(404).send({ error: 'Сигнал не найден' });
    if (sg.gif_kind === 'skip') return reply.code(409).send({ error: 'Сигнал пропущен (ушла гифка «Пропуск»), результат ему не даётся' });
    if (sg.requested_by) return reply.code(400).send({ error: 'Это сигнал по запросу клиента, итог ставит сам клиент' });
    if (sg.result) return reply.code(409).send({ error: 'Результат уже отправлен' });
    if (+new Date(sg.entry_at) > Date.now()) return reply.code(409).send({ error: 'Сигнал ещё не начался' });
    let profit: number | null = null;
    if (result === 'win') {
      profit = Math.round(Number(String(b.profit ?? '').replace(',', '.')) * 100) / 100;
      if (!(profit > 0 && profit < 10_000_000)) return reply.code(400).send({ error: 'Укажите прибыль в долларах' });
    }
    // Плюс не со входа подтверждается скриншотом: он уходит вместе с результатом
    let shot: { data: Buffer; type: string } | null = null;
    if (result === 'win' && step) {
      const ph = parseReviewPhoto(b.screenshot);
      if (!ph) return reply.code(400).send({ error: 'Для плюса с перекрытия прикрепите скриншот' });
      if (typeof ph === 'string') return reply.code(400).send({ error: ph });
      shot = { data: ph.data, type: ph.type };
    }
    await db.query('UPDATE signals SET result = $2, result_step = $3, result_at = now(), result_by = $4, result_shot = $5, result_shot_type = $6 WHERE id = $1', [sg.id, result, step, req.staff!.id, shot?.data ?? null, shot?.type ?? null]);
    let pushed = 0;
    let chErrors: string[] = [];
    {
      const where = step ? `с перекрытия ${step}` : 'со входа';
      // Время отработки по каждому событию: вход и перекрытия через равные интервалы, последнее закрылось в плюс
      const gapSec = Number((await db.query('SELECT overlap_gap_sec FROM signal_settings WHERE id = 1')).rows[0]?.overlap_gap_sec) || 30;
      const hms = (ms: number) => new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: config.pushTz }).format(new Date(ms));
      const entryMs = new Date(sg.entry_at).getTime();
      const worked = Array.from({ length: (step ?? 0) + 1 }, (_, i) => `Время отработки: ${hms(entryMs + i * gapSec * 1000)}/M5 ${i === (step ?? 0) ? '✅' : '🔄'}`).join('\n');
      const key: TemplateKey = result === 'loss' ? 'result' : step ? 'result_step' : 'result_win';
      const r = await dispatchTemplate(key, {
        vars: {
          'пара': sg.pair,
          'направление': sg.direction === 'up' ? 'вверх' : 'вниз',
          'сделка': sg.direction === 'up' ? 'BUY (Вверх)' : 'SELL (Вниз)',
          'экспирация': sg.expiry_sec ? `${sg.expiry_sec} сек` : `${sg.expiry_min} мин`,
          'иконка': result === 'win' ? '✅' : '❌',
          'результат': result === 'win' ? 'плюс' : 'минус',
          'шаг': result === 'win' ? where : '',
          'итог': result === 'win' ? `плюс ${where}` : 'минус',
          'прибыль': profit === null ? '' : String(profit),
          'отработка': worked,
          'время': `{время:${entryMs}}`,
        },
        varsEn: {
          'направление': sg.direction === 'up' ? 'up' : 'down',
          'сделка': sg.direction === 'up' ? 'BUY (Up)' : 'SELL (Down)',
          'экспирация': sg.expiry_sec ? `${sg.expiry_sec} sec` : `${sg.expiry_min} min`,
          'результат': result === 'win' ? 'win' : 'loss',
          'шаг': result === 'win' ? (step ? `on martingale ${step}` : 'on entry') : '',
          'итог': result === 'win' ? `win ${step ? `on martingale ${step}` : 'on entry'}` : 'loss',
          'отработка': Array.from({ length: (step ?? 0) + 1 }, (_, i) => `Worked at: ${hms(entryMs + i * gapSec * 1000)}/M5 ${i === (step ?? 0) ? '✅' : '🔄'}`).join('\n'),
        },
        createdBy: req.staff!.id,
        channelsOnly: b.push === false,
        segment: 'all',
        photo: shot,
      });
      pushed = r.users + r.channels;
      chErrors = r.chErrors ?? [];
    }
    return { ok: true, pushed, chErrors };
  });

  // Гифки «плюс» и «минус»: админ загружает, по кнопке в таблице сигналов уходят в каналы шаблона «Результат сигнала»
  const GIF_MAX = 10 * 1024 * 1024;
  function parseGif(raw: unknown): { data: Buffer; mime: string } | string {
    if (typeof raw !== 'string' || !raw) return 'Выберите файл';
    const data = Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64');
    let mime = '';
    if (data.length > 12) {
      if (data.subarray(0, 4).toString() === 'GIF8') mime = 'image/gif';
      else if (data.subarray(4, 8).toString() === 'ftyp') mime = 'video/mp4';
      else if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) mime = 'video/webm';
    }
    if (!mime) return 'Нужна гифка (GIF), видео MP4 или стикер WEBM';
    if (data.length > GIF_MAX) return 'Файл больше 10 МБ';
    return { data, mime };
  }
  app.get('/signal-gifs', { preHandler: need('admin', 'analyst') }, async () =>
    (await db.query('SELECT kind, mime, length(data) AS size, updated_at FROM signal_gifs')).rows);
  app.get<{ Params: { kind: string } }>('/signal-gifs/:kind/file', { preHandler: need('admin', 'analyst') }, async (req, reply) => {
    const r = (await db.query('SELECT data, mime FROM signal_gifs WHERE kind = $1', [req.params.kind])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Не найдено' });
    return reply.type(r.mime).header('Cache-Control', 'no-cache').send(r.data);
  });
  app.put<{ Params: { kind: string } }>('/signal-gifs/:kind', { preHandler: need('admin'), bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const kind = req.params.kind;
    if (kind !== 'win' && kind !== 'loss' && kind !== 'skip') return reply.code(400).send({ error: 'Неизвестный тип' });
    const g = parseGif((req.body as any)?.file);
    if (typeof g === 'string') return reply.code(400).send({ error: g });
    await db.query(
      `INSERT INTO signal_gifs (kind, data, mime) VALUES ($1,$2,$3)
       ON CONFLICT (kind) DO UPDATE SET data = EXCLUDED.data, mime = EXCLUDED.mime, updated_at = now()`,
      [kind, g.data, g.mime],
    );
    return { ok: true };
  });
  app.delete<{ Params: { kind: string } }>('/signal-gifs/:kind', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM signal_gifs WHERE kind = $1', [req.params.kind]);
    return { ok: true };
  });
  // Отправка гифки в каналы: тип по итогу сигнала, а если итога ещё нет, его выбирает человек
  app.post<{ Params: { id: string } }>('/signals/:id/gif', { preHandler: need('admin', 'analyst') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sg = (await db.query('SELECT id, result, gif_sent_at, requested_by FROM signals WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!sg) return reply.code(404).send({ error: 'Сигнал не найден' });
    if (sg.requested_by) return reply.code(400).send({ error: 'Это сигнал по запросу клиента' });
    if (sg.gif_sent_at) return reply.code(409).send({ error: 'Гифка по этому сигналу уже отправлена' });
    // «Пропуск» (упал процент) только у сигнала без итога
    const kind = sg.result ?? (b.kind === 'win' || b.kind === 'loss' || b.kind === 'skip' ? b.kind : null);
    if (!kind) return reply.code(400).send({ error: 'Выберите плюс, минус или пропуск' });
    const g = (await db.query('SELECT data, mime FROM signal_gifs WHERE kind = $1', [kind])).rows[0];
    if (!g) return reply.code(400).send({ error: `Гифка «${kind === 'win' ? 'плюс' : kind === 'loss' ? 'минус' : 'пропуск'}» не загружена: вкладка «Гифка»` });
    const channels: string[] = (await db.query(`SELECT channels FROM push_templates WHERE key IN ('result','result_win','result_step')`)).rows.flatMap((x) => x.channels as string[]);
    channels.splice(0, channels.length, ...new Set(channels));
    if (!channels.length && b.push !== true) return reply.code(400).send({ error: 'Канал не указан в шаблоне «Результат сигнала»' });
    let sent = 0;
    const errors: string[] = [];
    for (const ch of channels) {
      if (!CHANNEL_RE.test(ch)) { errors.push(`${ch}: не похоже на канал`); continue; }
      const r = await deliverAnimation(ch, g.data, g.mime);
      if (r.ok) sent++;
      else errors.push(`${ch}: ${r.error}`);
    }
    // Галочка «и всем лидам в бот»: гифка уходит всем, кто запускал бота
    let users = 0;
    if (b.push === true) users = (await createBroadcast({ text: '', buttons: [], segment: 'all', createdBy: req.staff!.id, photo: { data: g.data, type: g.mime } })).total;
    if (sent || users) await db.query('UPDATE signals SET gif_kind = $2, gif_sent_at = now() WHERE id = $1', [sg.id, kind]);
    return { ok: sent > 0 || users > 0, sent, users, errors };
  });

  // Итоги общих сигналов (только ручные, не тестовые и не по запросу клиента): плюсы по шагам, минусы, винрейт
  app.get('/signals/stats', { preHandler: need('admin', 'analyst') }, async () => {
    const r = await db.query(
      `SELECT result, coalesce(result_step, 0) AS step, count(*)::int AS n FROM signals
        WHERE result IS NOT NULL AND requested_by IS NULL AND NOT is_test GROUP BY 1, 2`,
    );
    const wins: Record<string, number> = {};
    let loss = 0;
    for (const x of r.rows) {
      if (x.result === 'loss') loss += x.n;
      else wins[x.step] = (wins[x.step] ?? 0) + x.n;
    }
    const win = Object.values(wins).reduce((a, b) => a + b, 0);
    return { wins, win, loss, rate: win + loss ? Math.round((win / (win + loss)) * 1000) / 10 : null };
  });

  // Кто вошёл в сигнал и как оценил: Telegram ID, Pocket ID, оценка
  app.get<{ Params: { id: string }; Querystring: { ids?: string } }>('/signals/:id/takers', { preHandler: need('admin', 'analyst', 'streamer') }, async (req) => {
    // Стример видит только своих клиентов. ids: все сигналы склеенной строки истории
    const mine = req.staff!.role === 'streamer';
    const ids = String(req.query.ids ?? req.params.id).split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
    return (await db.query(
      `SELECT d.tg_id, l.username, l.first_name, l.trader_id, d.result, d.step, d.created_at
         FROM deals d JOIN leads l ON l.tg_id = d.tg_id WHERE d.signal_id = ANY($1::int[]) AND ($2::int IS NULL OR l.owner_id = $2) ORDER BY d.id`,
      [ids.length ? ids : [Number(req.params.id)], mine ? req.staff!.id : null],
    )).rows;
  });
  // Фрод: клиенты, поставившие подряд минус более трёх сигналам
  app.get('/fraud', { preHandler: need('admin', 'streamer') }, async (req) => {
    const me = req.staff!;
    const seen = (await db.query('SELECT fraud_seen_at FROM staff WHERE id = $1', [me.id])).rows[0]?.fraud_seen_at ?? null;
    return (await db.query(
      `SELECT f.tg_id, f.streak, f.ongoing, f.created_at, f.updated_at, ($2::timestamptz IS NULL OR f.updated_at > $2::timestamptz) AS fresh,
              l.username, l.first_name, l.trader_id, o.name AS owner_name,
              (SELECT count(*)::int FROM deals x WHERE x.tg_id = f.tg_id AND x.signal_id IS NOT NULL AND x.result = 'win') AS wins,
              (SELECT count(*)::int FROM deals x WHERE x.tg_id = f.tg_id AND x.signal_id IS NOT NULL AND x.result = 'loss') AS losses
         FROM fraud_alerts f JOIN leads l ON l.tg_id = f.tg_id LEFT JOIN staff o ON o.id = l.owner_id
        WHERE ($1::int IS NULL OR l.owner_id = $1)
        ORDER BY f.updated_at DESC LIMIT 200`,
      [me.role === 'streamer' ? me.id : null, seen],
    )).rows;
  });
  app.get('/fraud/count', { preHandler: need('admin', 'streamer') }, async (req) => {
    const me = req.staff!;
    const r = await db.query(
      `SELECT count(*)::int AS n FROM fraud_alerts f JOIN leads l ON l.tg_id = f.tg_id, staff s
        WHERE s.id = $1 AND ($2::int IS NULL OR l.owner_id = $2) AND (s.fraud_seen_at IS NULL OR f.updated_at > s.fraud_seen_at)`,
      [me.id, me.role === 'streamer' ? me.id : null],
    );
    return { n: Number(r.rows[0].n) };
  });
  app.post('/fraud/seen', { preHandler: need('admin', 'streamer') }, async (req) => {
    await db.query('UPDATE staff SET fraud_seen_at = now() WHERE id = $1', [req.staff!.id]);
    return { ok: true };
  });

  // Итог сигнала в таблице: общий сигнал по результату, который дал человек; сигнал по запросу по оценке самого клиента
  // (шаг с нуля: 0 вход, 1 первое перекрытие; первый плюс решает, иначе минус)
  const OUTCOME_CTE = `
    SELECT s.id, s.requested_by,
           coalesce(s.result, CASE WHEN s.requested_by IS NOT NULL THEN st.res END) AS res,
           coalesce(s.result_step, CASE WHEN s.requested_by IS NOT NULL THEN st.stp END) AS stp
      FROM signals s
      LEFT JOIN LATERAL (
        SELECT CASE WHEN bool_or(t.result = 'win') THEN 'win' WHEN bool_or(t.result = 'loss') THEN 'loss' END AS res,
               min(t.step) FILTER (WHERE t.result = 'win') AS stp
          FROM signal_steps t WHERE t.signal_id = s.id) st ON TRUE`;
  // Сводка по всем сигналам, которые получили и оценили в боте: стримеры, лиды и любые клиенты (тестовые тоже). Одна оценка клиента = одна запись
  app.get('/signals/history-stats', { preHandler: need('admin', 'streamer') }, async () => {
    const tot = (await db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE requested_by IS NOT NULL)::int AS requested FROM signals`)).rows[0];
    const out = (await db.query(`SELECT result, coalesce(step, 0)::int AS step, count(*)::int AS n FROM deals WHERE signal_id IS NOT NULL AND result IN ('win','loss') GROUP BY 1, 2`)).rows;
    let loss = 0;
    const wins: Record<string, number> = {};
    for (const x of out) {
      if (x.result === 'loss') loss += x.n;
      else wins[x.step] = (wins[x.step] ?? 0) + x.n;
    }
    const win = Object.values(wins).reduce((a, b) => a + b, 0);
    return { total: tot.total, requested: tot.requested, rated: win + loss, wins, win, loss, rate: win + loss ? Math.round((win / (win + loss)) * 1000) / 10 : null };
  });
  // История постранично: по 50 последних, дальше можно листать
  // История: сигналы по запросу с одной парой, направлением, экспирацией и временем входа склеиваются в одну строку,
  // и в ней видны оценки всех клиентов, получивших этот вход. Ручные сигналы идут по одному
  const GROUP_KEY = `CASE WHEN s.requested_by IS NOT NULL
      THEN concat_ws(':', 'r', s.pair, s.direction, coalesce(s.expiry_sec, s.expiry_min * 60), extract(epoch FROM s.entry_at)::bigint, s.is_test)
      ELSE 'id:' || s.id END`;
  app.get<{ Querystring: { page?: string } }>('/signals/history', { preHandler: need('admin', 'analyst', 'streamer') }, async (req) => {
    const PER = 50;
    const total = Number((await db.query(`SELECT count(DISTINCT ${GROUP_KEY})::int AS n FROM signals s`)).rows[0].n);
    const pages = Math.max(1, Math.ceil(total / PER));
    const page = Math.min(pages, Math.max(1, Math.trunc(Number(req.query.page)) || 1));
    const r = await db.query(
      `WITH o AS (${OUTCOME_CTE}),
       b AS (
         SELECT ${GROUP_KEY} AS gk, s.id, s.pair, s.direction, s.expiry_min, s.expiry_sec, s.requested_by IS NOT NULL AS requested, s.entry_at, s.note, s.source, s.is_test, s.created_at,
                o.res, o.stp, st.name AS author,
                CASE WHEN s.requested_by IS NOT NULL THEN coalesce(l.lead_role, 'lead')
                     ELSE CASE st.role WHEN 'teamlead' THEN 'moder' WHEN 'admin' THEN 'admin' WHEN 'streamer' THEN 'streamer' WHEN 'buyer' THEN 'buyer' ELSE 'analyst' END END AS source_role
           FROM signals s JOIN o ON o.id = s.id LEFT JOIN staff st ON st.id = s.created_by LEFT JOIN leads l ON l.tg_id = s.requested_by
       ),
       g AS (
         SELECT gk, max(id) AS id, array_agg(id ORDER BY id) AS ids, count(*)::int AS n, min(created_at) AS created_at,
                CASE WHEN bool_or(res = 'win') THEN 'win' WHEN bool_or(res = 'loss') THEN 'loss' END AS res,
                min(stp) FILTER (WHERE res = 'win') AS stp,
                CASE WHEN count(DISTINCT source_role) = 1 THEN min(source_role) ELSE 'lead' END AS source_role
           FROM b GROUP BY gk
       )
       SELECT g.id, g.ids, g.n, g.created_at, g.res, g.stp, g.source_role,
              x.pair, x.direction, x.expiry_min, x.expiry_sec, x.requested, x.entry_at, x.note, x.source, x.is_test, x.author,
              (SELECT count(*)::int FROM deals d WHERE d.signal_id = ANY(g.ids)) AS taken,
              (SELECT count(*)::int FROM deals d WHERE d.signal_id = ANY(g.ids) AND d.result = 'win') AS wins,
              (SELECT count(*)::int FROM deals d WHERE d.signal_id = ANY(g.ids) AND d.result = 'loss') AS losses,
              (SELECT coalesce(json_object_agg(t.step + 1, t.c), '{}'::json) FROM (SELECT step, count(*)::int AS c FROM deals d WHERE d.signal_id = ANY(g.ids) AND d.result = 'win' AND d.step IS NOT NULL GROUP BY step) t) AS win_steps
         FROM g JOIN b x ON x.id = g.id
        ORDER BY g.id DESC LIMIT ${PER} OFFSET ${(page - 1) * PER}`,
    );
    return { rows: r.rows, total, page, pages, per: PER };
  });

  app.get('/signals', { preHandler: need('admin', 'analyst') }, async () => {
    const r = await db.query(
      `SELECT s.id, s.pair, s.direction, s.expiry_min, s.expiry_sec, s.requested_by IS NOT NULL AS requested, s.entry_at, s.note, s.source, s.is_test, s.created_at, s.result, s.result_step, s.result_at, s.gif_kind, s.gif_sent_at, st.name AS author,
              CASE WHEN s.requested_by IS NOT NULL THEN coalesce(l.lead_role, 'lead')
                   ELSE CASE st.role WHEN 'teamlead' THEN 'moder' WHEN 'admin' THEN 'admin' WHEN 'streamer' THEN 'streamer' WHEN 'buyer' THEN 'buyer' ELSE 'analyst' END END AS source_role,
              (SELECT count(*)::int FROM deals x WHERE x.signal_id = s.id) AS taken,
              (SELECT count(*)::int FROM deals x WHERE x.signal_id = s.id AND x.result = 'win') AS wins,
              (SELECT count(*)::int FROM deals x WHERE x.signal_id = s.id AND x.result = 'loss') AS losses,
              (SELECT coalesce(json_object_agg(t.step + 1, t.c), '{}'::json) FROM (SELECT step, count(*)::int AS c FROM deals x WHERE x.signal_id = s.id AND x.result = 'win' AND x.step IS NOT NULL GROUP BY step) t) AS win_steps
         FROM signals s LEFT JOIN staff st ON st.id = s.created_by LEFT JOIN leads l ON l.tg_id = s.requested_by ORDER BY s.id DESC LIMIT 40`,
    );
    return r.rows;
  });

  // Очистка истории: удаляются сигналы, время входа которых уже наступило. Сделки клиентов остаются, у них просто пропадает привязка к сигналу
  app.delete('/signals', { preHandler: need('admin') }, async () => {
    await db.query('UPDATE deals SET signal_id = NULL WHERE signal_id IN (SELECT id FROM signals WHERE entry_at <= now())');
    const r = await db.query('DELETE FROM signals WHERE entry_at <= now()');
    return { ok: true, removed: r.rowCount };
  });

  app.post('/signals', { preHandler: need('admin', 'analyst') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const pair = str(b.pair, 20).toUpperCase();
    let direction = str(b.direction, 4);
    const expirySec = b.expiry_sec === undefined || b.expiry_sec === '' ? null : Number(b.expiry_sec);
    const expiry = expirySec ? 1 : Number(b.expiry_min);
    const enterIn = b.enter_in_min === undefined || b.enter_in_min === '' ? 2 : Math.trunc(Number(b.enter_in_min));
    if (!PAIR.test(pair)) return reply.code(400).send({ error: 'Пара в формате EUR/USD или EUR/USD OTC' });
    // Общий сигнал: только OTC-пары из списка, который клиенты видят в анализе
    if (!(await db.query(`SELECT 1 FROM signal_pairs WHERE enabled AND pair = $1 AND pair LIKE '% OTC'`, [pair])).rowCount) return reply.code(400).send({ error: 'Выберите OTC-пару из списка' });
    let entryAt: Date | undefined;
    if (typeof b.enter_time === 'string' && b.enter_time) {
      const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(b.enter_time.trim());
      if (!m) return reply.code(400).send({ error: 'Время входа в формате чч:мм:сс' });
      // Секунда входа всегда 15, что бы ни прислали
      const hms = `${m[1].padStart(2, '0')}:${m[2]}:15`;
      // Время по Киеву, на сегодня. Если оно уже прошло, сигнал бессмысленен
      const t = (await db.query(`SELECT (((now() AT TIME ZONE 'Europe/Kyiv')::date + $1::time) AT TIME ZONE 'Europe/Kyiv') AS t`, [hms])).rows[0].t as Date;
      if (+t < Date.now() - 5_000) return reply.code(400).send({ error: 'Это время уже прошло. Укажите время входа позже текущего (по Киеву)' });
      entryAt = t;
    }
    // «Авто»: направление выбирается само, как у пар с режимом «Авто» (случайное, своё на каждую минуту входа)
    if (direction === 'auto') {
      const minute = Math.floor((entryAt ? +entryAt : Date.now()) / 60_000);
      direction = createHash('sha256').update(`${pair}:${minute}`).digest()[0] % 2 ? 'up' : 'down';
    }
    if (!['up', 'down'].includes(direction)) return reply.code(400).send({ error: 'Выберите направление' });
    if (expirySec !== null && !EXPIRY_SEC.includes(expirySec)) return reply.code(400).send({ error: 'Пока доступна только экспирация 5 секунд' });
    if (expirySec === null && !EXPIRY.includes(expiry)) return reply.code(400).send({ error: 'Экспирация: 1, 2, 3, 5, 10 или 15 минут' });
    if (!Number.isFinite(enterIn) || enterIn < 0 || enterIn > 60) return reply.code(400).send({ error: 'Вход через 0–60 минут' });
    return publishSignal({ pair, direction: direction as 'up' | 'down', expiry, expirySec: expirySec ?? undefined, enterIn, entryAt, note: str(b.note, 200) || null, source: 'analyst', isTest: false, by: req.staff!.id, push: b.push !== false });
  });

  // Настройка сигналов по запросу клиента: общие параметры, пары и текущее направление по каждой паре
  const PAYOUT_MAX = 100;
  app.get('/signal-config', { preHandler: need('admin', 'analyst') }, async () => {
    const settings = (await db.query('SELECT * FROM signal_settings WHERE id = 1')).rows[0];
    const pairs = (
      await db.query(
        `SELECT p.pair, p.enabled, p.sort, p.auto, p.direction, p.direction_at, st.name AS direction_by,
                (p.direction IS NOT NULL AND p.direction_at > now() - ($1 || ' minutes')::interval) AS fresh
           FROM signal_pairs p LEFT JOIN staff st ON st.id = p.direction_by ORDER BY p.sort, p.pair`,
        [String(settings.direction_ttl_min)],
      )
    ).rows;
    const expiries = (await db.query('SELECT sec FROM signal_expiries ORDER BY sec')).rows.map((x) => x.sec);
    return { settings, pairs, expiries };
  });
  app.put('/signal-config', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const enterIn = Math.trunc(Number(b.enter_in_sec));
    const ttl = b.direction_ttl_min == null ? 10 : Math.trunc(Number(b.direction_ttl_min));
    const cooldown = 0; // паузы между запросами больше нет
    if (!(enterIn >= 30 && enterIn <= 600)) return reply.code(400).send({ error: 'Время до входа: 30–600 секунд' });
    if (!(ttl >= 1 && ttl <= 240)) return reply.code(400).send({ error: 'Срок действия направления: 1–240 минут' });
    const entrySec = Math.trunc(Number(b.entry_second));
    const gap = Math.trunc(Number(b.overlap_gap_sec));
    const maxEv = Math.trunc(Number(b.max_events));
    const mult = Math.trunc(Number(b.overlap_mult));
    if (!(entrySec >= 0 && entrySec <= 59)) return reply.code(400).send({ error: 'Секунда входа: 0–59' });
    if (!(gap >= 10 && gap <= 300)) return reply.code(400).send({ error: 'Интервал между перекрытиями: 10–300 секунд' });
    if (!(maxEv >= 1 && maxEv <= 6)) return reply.code(400).send({ error: 'Событий всего: 1–6' });
    if (!(mult >= 1 && mult <= 5)) return reply.code(400).send({ error: 'Множитель суммы перекрытия: 1–5' });
    const pocket = str(b.pocket_url, 300);
    if (pocket && !/^https:\/\/[^\s]+$/.test(pocket)) return reply.code(400).send({ error: 'Ссылка Pocket Option должна начинаться с https://' });
    await db.query(
      `UPDATE signal_settings SET enabled=$1, enter_in_sec=$2, direction_ttl_min=$3, cooldown_sec=$4,
              entry_second=$5, overlap_gap_sec=$6, max_events=$7, overlap_mult=$8,
              entry_label=$9, stake_label=$10, warning_text=$11, pocket_url=$12 WHERE id = 1`,
      [Boolean(b.enabled), enterIn, ttl, cooldown, entrySec, gap, maxEv, mult,
        str(b.entry_label, 40), str(b.stake_label, 60), str(b.warning_text, 300), pocket],
    );
    return { ok: true };
  });
  // Загрузка списка пар разом: по строке на пару, после пары можно указать выплату («EUR/USD OTC 92»)
  app.post('/signal-pairs/bulk', { preHandler: need('admin') }, async (req, reply) => {
    const lines = str((req.body as any)?.text, 5000).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (!lines.length || lines.length > 100) return reply.code(400).send({ error: 'Вставьте от 1 до 100 строк' });
    const parsed: { pair: string; payout: number }[] = [];
    for (const line of lines) {
      // Выплату в строке (если вписали по привычке) игнорируем: клиент видит её у брокера
      const m = /^(.+?)(?:\s*[;,\t]\s*|\s+)(\d{1,3})\s*%?$/.exec(line);
      const pair = (m ? m[1] : line).trim().toUpperCase();
      const payout = 92;
      if (!PAIR.test(pair)) return reply.code(400).send({ error: `Не понял строку: ${line}` });
      parsed.push({ pair, payout });
    }
    for (const x of parsed) {
      await db.query(
        `INSERT INTO signal_pairs (pair, payout, sort) VALUES ($1,$2,(SELECT coalesce(max(sort),0)+1 FROM signal_pairs))
         ON CONFLICT (pair) DO UPDATE SET payout = EXCLUDED.payout`,
        [x.pair, x.payout],
      );
    }
    return { ok: true, count: parsed.length };
  });
  app.post('/signal-expiries', { preHandler: need('admin') }, async (req, reply) => {
    const sec = Math.trunc(Number((req.body as any)?.sec));
    if (!(sec >= 3 && sec <= 14400)) return reply.code(400).send({ error: 'Экспирация: от 3 секунд до 4 часов' });
    await db.query('INSERT INTO signal_expiries (sec) VALUES ($1) ON CONFLICT DO NOTHING', [sec]);
    return { ok: true };
  });
  app.delete('/signal-expiries', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM signal_expiries WHERE sec = $1', [Math.trunc(Number((req.query as any)?.sec))]);
    return { ok: true };
  });
  app.post('/signal-pairs', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const pair = str(b.pair, 20).toUpperCase();
    if (!PAIR.test(pair)) return reply.code(400).send({ error: 'Пара в формате EUR/USD или EUR/USD OTC' });
    await db.query('INSERT INTO signal_pairs (pair, sort) VALUES ($1, (SELECT coalesce(max(sort),0)+1 FROM signal_pairs)) ON CONFLICT DO NOTHING', [pair]);
    return { ok: true };
  });
  app.put('/signal-pairs', { preHandler: need('admin') }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await db.query('UPDATE signal_pairs SET enabled=$2, sort=$3 WHERE pair=$1', [str(b.pair, 20), Boolean(b.enabled), Math.trunc(num(b.sort))]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Пара не найдена' });
    return { ok: true };
  });
  app.delete('/signal-pairs', { preHandler: need('admin') }, async (req) => {
    await db.query('DELETE FROM signal_pairs WHERE pair = $1', [str((req.query as any)?.pair, 20)]);
    return { ok: true };
  });
  // Аналитик ставит направление по паре (или сбрасывает). Клиент получит именно его, пока оно не устарело
  app.post('/signal-pairs/direction', { preHandler: need('admin', 'analyst') }, async (req, reply) => {
    const d = str((req.body as any)?.direction, 4);
    const pair = str((req.body as any)?.pair, 20);
    if (d && !['up', 'down', 'auto'].includes(d)) return reply.code(400).send({ error: 'Неверное направление' });
    const r = await db.query('UPDATE signal_pairs SET auto = coalesce($2::text = \'auto\', false), direction=CASE WHEN $2::text IN (\'up\',\'down\') THEN $2 END, direction_at=CASE WHEN $2::text IN (\'up\',\'down\') THEN now() END, direction_by=CASE WHEN $2::text IN (\'up\',\'down\') THEN $3::int END WHERE ($1 = \'*\' OR pair = $1)', [pair, d || null, req.staff!.id]); // pair = * — сразу все пары
    if (!r.rowCount) return reply.code(404).send({ error: 'Пара не найдена' });
    return { ok: true };
  });

  app.patch<{ Params: { tgId: string } }>('/leads/:tgId/tester', { preHandler: need('admin') }, async (req, reply) => {
    const on = Boolean((req.body as any)?.value);
    const role = String((req.body as any)?.role ?? 'lead');
    if (on && !['lead', 'test', 'moder', 'admin', 'streamer', 'analyst', 'buyer'].includes(role)) return reply.code(400).send({ error: 'Неизвестная роль' });
    const r = await db.query('UPDATE leads SET is_tester = $2, lead_role = $3 WHERE tg_id = $1 RETURNING tg_id', [Number(req.params.tgId), on, on ? role : 'lead']);
    if (!r.rowCount) return reply.code(404).send({ error: 'Лид не найден' });
    await leadLog(req.params.tgId, 'access', on ? `${req.staff!.name} выдал доступ с ролью «${role}»` : `${req.staff!.name} снял выданный доступ`, req.staff!.id);
    // Тест ведёт себя как обычный лид: доступ открывается депозитом, а не ролью. Снятие роли тест возвращает аккаунт к обычному лиду без доступа
    if (role === 'test' || !on) await db.query(`UPDATE leads SET access = FALSE WHERE tg_id = $1 AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tg_id = leads.tg_id AND e.type IN ('ftd','dep'))`, [Number(req.params.tgId)]);
    return { ok: true };
  });

  // Тестовый аккаунт: админ сам задаёт сумму FTD, сумму всех депозитов, ссылку и дату прихода.
  // Статус и доступ пересчитываются как по настоящему постбеку. В статистику и зарплаты тест не попадает (роль не «лид»)
  app.patch<{ Params: { tgId: string } }>('/leads/:tgId/testdata', { preHandler: need('admin') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = (await db.query(`SELECT tg_id, trader_id FROM leads WHERE tg_id = $1 AND lead_role = 'test'`, [tgId])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Менять данные можно только у тестового аккаунта' });
    // Суммы — на основной Pocket ID (как у постбеков): иначе список и карточка их не видят. Прочие Pocket ID не трогаем
    const pk: string | null = cur.trader_id || null;
    const own = (n: number) => `(pocket IS NOT DISTINCT FROM $${n}::text OR pocket IS NULL)`;
    const money = (v: unknown) => (v === null || v === '' ? 0 : Math.round(Number(v) * 100) / 100);
    const tag = (t: string) => `test:${tgId}:${t}:${Date.now()}`;
    if ('date' in b) {
      const d = String(b.date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return reply.code(400).send({ error: 'Неверная дата' });
      // Сдвигаем и лида, и его события, чтобы фильтр по периоду и воронка видели одну дату
      await db.query(
        `WITH x AS (SELECT (($2::date + (created_at AT TIME ZONE 'Europe/Kyiv')::time) AT TIME ZONE 'Europe/Kyiv') - created_at AS dt FROM leads WHERE tg_id = $1)
         UPDATE events SET created_at = created_at + (SELECT dt FROM x) WHERE tg_id = $1`,
        [tgId, d],
      );
      await db.query(`UPDATE leads SET created_at = ($2::date + (created_at AT TIME ZONE 'Europe/Kyiv')::time) AT TIME ZONE 'Europe/Kyiv' WHERE tg_id = $1`, [tgId, d]);
    }
    if ('link_id' in b) {
      const id = b.link_id ? Number(b.link_id) : null;
      if (id && !(await db.query('SELECT 1 FROM links WHERE id = $1', [id])).rowCount) return reply.code(404).send({ error: 'Ссылка не найдена' });
      await db.query('UPDATE leads SET link_id = $2 WHERE tg_id = $1', [tgId, id]);
    }
    // Комиссия и выводы: одна запись на сумму, 0 убирает
    for (const [k, type] of [['commission', 'comm'], ['wd', 'wd']] as const) {
      if (!(k in b)) continue;
      const v = money(b[k]);
      if (!(v >= 0 && v <= 1e6)) return reply.code(400).send({ error: 'Сумма от $0 до $1 000 000' });
      await db.query(`DELETE FROM events WHERE tg_id = $1 AND type = $2 AND ${own(3)}`, [tgId, type, pk]);
      if (v > 0) await db.query(`INSERT INTO events (tg_id, type, amount, external_id, pocket) VALUES ($1,$2,$3,$4,$5)`, [tgId, type, v, tag(type), pk]);
    }
    if ('ftd' in b || 'deposits' in b) {
      const old = (await db.query(`SELECT coalesce(sum(amount) FILTER (WHERE type = 'ftd'), 0)::float AS ftd, coalesce(sum(amount) FILTER (WHERE type IN ('ftd','dep')), 0)::float AS dep FROM events WHERE tg_id = $1 AND ${own(2)}`, [tgId, pk])).rows[0];
      let ftd = 'ftd' in b ? money(b.ftd) : old.ftd;
      let total = 'deposits' in b ? money(b.deposits) : Math.max(old.dep, ftd);
      if (!(ftd >= 0 && ftd <= 1e6 && total >= 0 && total <= 1e6)) return reply.code(400).send({ error: 'Сумма от $0 до $1 000 000' });
      // Депозиты меньше FTD: значит FTD тоже уменьшили (например, всё в 0)
      if ('deposits' in b && total < ftd) ftd = total;
      if (total < ftd) total = ftd;
      const at = (await db.query(`SELECT coalesce((SELECT min(created_at) FROM events WHERE tg_id = $1 AND type IN ('ftd','dep') AND ${own(2)}), now()) AS at`, [tgId, pk])).rows[0].at;
      await db.query(`DELETE FROM events WHERE tg_id = $1 AND type IN ('ftd','dep') AND ${own(2)}`, [tgId, pk]);
      // Депозит без регистрации не бывает: если её не было, добавляем
      if (total > 0 && !(await db.query(`SELECT 1 FROM events WHERE tg_id = $1 AND type = 'reg' AND ${own(2)}`, [tgId, pk])).rowCount)
        await db.query(`INSERT INTO events (tg_id, type, external_id, created_at, pocket) VALUES ($1,'reg',$2,$3,$4)`, [tgId, tag('reg'), at, pk]);
      if (ftd > 0) await db.query(`INSERT INTO events (tg_id, type, amount, external_id, created_at, pocket) VALUES ($1,'ftd',$2,$3,$4,$5)`, [tgId, ftd, tag('ftd'), at, pk]);
      if (total - ftd > 0) await db.query(`INSERT INTO events (tg_id, type, amount, external_id, created_at, pocket) VALUES ($1,'dep',$2,$3,$4::timestamptz + interval '1 minute',$5)`, [tgId, Math.round((total - ftd) * 100) / 100, tag('dep'), at, pk]);
      // Статус и доступ как у настоящего лида: доступ открывается, когда внесено не меньше нужной суммы (с учётом акции)
      const reg = (await db.query(`SELECT 1 FROM events WHERE tg_id = $1 AND type = 'reg' AND ${own(2)}`, [tgId, pk])).rowCount;
      const enough = total > 0 && total >= (await requiredFor(tgId)).required * TOL;
      const status = enough ? (total - ftd > 0 ? 'active' : 'ftd') : reg ? 'registered' : 'new';
      await db.query(`UPDATE leads SET status = $2, status_before_block = NULL, access = $3, access_until = NULL, access_warned_at = NULL, access_ended_at = NULL WHERE tg_id = $1`, [tgId, status, enough]);
      if (enough) { await markConnected(tgId, total).catch(() => {}); await accrueReferral(tgId).catch(() => {}); }
    }
    return { ok: true };
  });

  // Список Pocket ID из старого бота: по одному в строке (или через запятую/пробел). Дубликаты пропускаются
  app.post('/legacy/bulk', { preHandler: need('admin') }, async (req, reply) => {
    const raw = String((req.body as any)?.text ?? '').slice(0, 200_000);
    const ids = [...new Set(raw.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
    const bad = ids.filter((x) => !/^[A-Za-z0-9_-]{1,40}$/.test(x));
    if (bad.length) return reply.code(400).send({ error: 'Неверный формат: ' + bad.slice(0, 3).join(', ') + (bad.length > 3 ? '…' : '') });
    if (!ids.length) return reply.code(400).send({ error: 'Список пуст' });
    const r = await db.query('INSERT INTO legacy_ids (trader_id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [ids]);
    return { ok: true, added: r.rowCount, skipped: ids.length - (r.rowCount ?? 0) };
  });
  app.get('/legacy', { preHandler: need('admin') }, async () => {
    const r = await db.query('SELECT count(*)::int AS total, count(claimed_by)::int AS claimed FROM legacy_ids');
    return r.rows[0];
  });
  app.delete('/legacy', { preHandler: need('admin') }, async () => {
    const r = await db.query('DELETE FROM legacy_ids WHERE claimed_by IS NULL');
    return { ok: true, removed: r.rowCount };
  });

  // Pocket ID вручную: админ присваивает его лиду сам (пустое значение сбрасывает)
  app.patch<{ Params: { tgId: string } }>('/leads/:tgId/trader', { preHandler: need('admin') }, async (req, reply) => {
    const v = str((req.body as any)?.trader_id, 40);
    if (v && !/^[A-Za-z0-9_-]+$/.test(v)) return reply.code(400).send({ error: 'Pocket ID: только буквы, цифры, - и _' });
    const was = (await db.query('SELECT trader_id FROM leads WHERE tg_id = $1', [Number(req.params.tgId)])).rows[0];
    const r = await db.query('UPDATE leads SET trader_id = $2 WHERE tg_id = $1 RETURNING tg_id', [Number(req.params.tgId), v || null]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Лид не найден' });
    if ((was?.trader_id ?? null) !== (v || null)) await leadLog(req.params.tgId, 'pocket', `${req.staff!.name} вручную поменял Pocket ID: ${was?.trader_id || 'нет'} → ${v || 'нет'}`, req.staff!.id);
    return { ok: true };
  });

  // Очистка журнала. Лиды, события и деньги не затрагиваются
  app.delete('/postbacks', { preHandler: need('admin') }, async () => {
    const r = await db.query('DELETE FROM postback_log');
    return { ok: true, deleted: r.rowCount };
  });

  // Цифры у пункта «Лиды»: всего, регистрации и (фиолетовая) сколько лидов пришло сегодня по Киеву, счётчик обнуляется в 00:00
  // Цифры у пункта «Лиды»: сколько пришло за выбранный в календаре период (по умолчанию текущий месяц), (регистраций за период),
  // мигающая — сколько новых пришло сегодня (по Киеву, обнуляется в 00:00)
  // Незакреплённые лиды (клиенты, не удалены): сколько их и раздать по очереди всем активным стримерам
  const UNOWNED = `owner_id IS NULL AND coalesce(lead_role, 'lead') = 'lead' AND removed_at IS NULL`;
  app.get('/leads/unowned', { preHandler: need('admin') }, async () => ({ n: Number((await db.query(`SELECT count(*)::int AS n FROM leads WHERE ${UNOWNED}`)).rows[0].n) }));
  app.post('/leads/unowned/assign', { preHandler: need('admin') }, async (_req, reply) => {
    const ids = (await db.query(`SELECT tg_id FROM leads WHERE ${UNOWNED} ORDER BY created_at LIMIT 5000`)).rows.map((r) => Number(r.tg_id));
    let done = 0;
    for (const id of ids) {
      const owner = await pickFallbackOwner(id);
      if (!owner) return reply.code(409).send({ error: done ? `Раздано ${done}, дальше некому: нет активных стримеров` : 'Нет активных стримеров, раздавать некому' });
      const n1 = (await db.query(`UPDATE leads SET owner_id = $2 WHERE tg_id = $1 AND owner_id IS NULL`, [id, owner])).rowCount ?? 0;
      if (n1) await syncRefReward(id).catch(() => {});
      if (n1) await leadLog(id, 'owner', `${_req.staff!.name} раздал незакреплённых: лид ушёл ${await staffName(owner)} по общей очереди`, _req.staff!.id);
      done += n1;
    }
    return { ok: true, assigned: done };
  });

  app.get<{ Querystring: { from?: string; to?: string } }>('/leads/today', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    const D = /^\d{4}-\d{2}-\d{2}$/;
    const from = D.test(String(req.query.from)) ? String(req.query.from) : null;
    const to = D.test(String(req.query.to)) ? String(req.query.to) : null;
    const KY = "'Europe/Kyiv'";
    const inR = (col: string) => `(($1::date IS NULL OR (${col} AT TIME ZONE ${KY})::date >= $1::date) AND ($2::date IS NULL OR (${col} AT TIME ZONE ${KY})::date <= $2::date))`;
    const def = from || to ? [from, to] : [null, null];
    const range = from || to ? def : (await db.query(`SELECT to_char(date_trunc('month', now() AT TIME ZONE ${KY}), 'YYYY-MM-DD') AS a, to_char((date_trunc('month', now() AT TIME ZONE ${KY}) + interval '1 month - 1 day'), 'YYYY-MM-DD') AS b`)).rows.map((x) => [x.a, x.b])[0];
    const r = await db.query(
      // Общее число — новые за период без заблокировавших бота (= «Новый N шт» в шапке «Лидов»); мигающее — такие же новые за сегодня
      `SELECT count(*) FILTER (WHERE d.status <> 'churned' AND ${funnelStageEv('d', 'ev')} = 'new' AND ${inR(funnelStageDateEv('d', 'ev'))})::int AS total,
              -- В скобках — кого можно дожать: сейчас на этапе «Регистрация» и бота не заблокировали (как «Регистрация N шт» в шапке «Лидов»)
              count(*) FILTER (WHERE d.status <> 'churned' AND ${funnelStageEv('d', 'ev')} = 'registered' AND ${inR(funnelStageDateEv('d', 'ev'))})::int AS reg,
              count(*) FILTER (WHERE d.status <> 'churned' AND ${funnelStageEv('d', 'ev')} = 'new' AND (d.created_at AT TIME ZONE ${KY})::date = (now() AT TIME ZONE ${KY})::date)::int AS fresh
         FROM leads d ${mainPocketEv('d', 'ev')}
        WHERE d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND ${ownerScope(me, 'd.owner_id')}`,
      range,
    );
    return r.rows[0];
  });

  // Блокировка лида: админ любого, тимлидер — лидов своей команды. За поведение или второй аккаунт. Причина видна в карточке и самому лиду в Mini App
  const banAllowed = async (me: Staff, tgId: number) =>
    me.role === 'admin' || ((await db.query(`SELECT 1 FROM leads d WHERE d.tg_id = $1 AND coalesce(d.lead_role, 'lead') = 'lead' AND ${ownerScope(me, 'd.owner_id')}`, [tgId])).rowCount ?? 0) > 0;
  app.post<{ Params: { tgId: string } }>('/leads/:tgId/ban', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const reason = str((req.body as any)?.reason, 300);
    if (!reason) return reply.code(400).send({ error: 'Укажите причину блокировки' });
    if (!(await banAllowed(req.staff!, Number(req.params.tgId)))) return reply.code(403).send({ error: 'Это лид не вашей команды' });
    const full = (req.body as any)?.full === true;
    const r = await db.query('UPDATE leads SET banned_at = now(), ban_reason = $2, banned_by = $3, ban_full = $4 WHERE tg_id = $1 RETURNING tg_id', [Number(req.params.tgId), reason, req.staff!.id, full]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Лид не найден' });
    await leadLog(req.params.tgId, 'ban', `${req.staff!.name} заблокировал лида${full ? ' полностью (не может писать боту)' : ''}. Причина: ${reason}`, req.staff!.id);
    return { ok: true };
  });
  // Лид забыл доступ к аккаунту Pocket Option: старая регистрация остаётся в базе (Pocket ID в lead_pockets, события на месте),
  // лид снова видит шаг 1 «Зарегистрироваться»; следующая регистрация с его Telegram ID становится основной
  app.post<{ Params: { tgId: string } }>('/leads/:tgId/rereg', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    if (!(await banAllowed(req.staff!, tgId))) return reply.code(403).send({ error: 'Это лид не вашей команды' });
    const L = (await db.query('SELECT status, access, trader_id, lang FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    if (!L) return reply.code(404).send({ error: 'Лид не найден' });
    if (L.status !== 'registered' || L.access) return reply.code(409).send({ error: 'Новую регистрацию можно разрешить только лиду в статусе «Регистрация» без доступа' });
    if (L.trader_id) await db.query('INSERT INTO lead_pockets (trader_id, tg_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [L.trader_id, tgId]);
    await db.query(`UPDATE leads SET trader_id = NULL, status = 'new', rereg_at = now() WHERE tg_id = $1`, [tgId]);
    await leadLog(tgId, 'pocket', `${req.staff!.name} разрешил новую регистрацию` + (L.trader_id ? ` (старый Pocket ID ${L.trader_id} сохранён в карточке)` : ''), req.staff!.id);
    const text = L.lang === 'en'
      ? 'You can register a new Pocket Option account. Open the app and tap «Register»: access opens after the first deposit.'
      : 'Можно зарегистрировать новый аккаунт Pocket Option. Откройте приложение и нажмите «Зарегистрироваться»: доступ откроется после первого пополнения.';
    let sent = true;
    try { await bot.api.sendMessage(tgId, text); } catch { sent = false; }
    return { ok: true, sent };
  });
  // Какой из Pocket ID лида основной: выбранный из списка становится основным, прежний основной уходит в список
  app.patch<{ Params: { tgId: string } }>('/leads/:tgId/main-pocket', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    const trader = str((req.body as any)?.trader_id, 40);
    if (!(await banAllowed(req.staff!, tgId))) return reply.code(403).send({ error: 'Это лид не вашей команды' });
    const L = (await db.query('SELECT trader_id, rereg_at, status FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    if (!L) return reply.code(404).send({ error: 'Лид не найден' });
    if (!(await db.query('SELECT 1 FROM lead_pockets WHERE trader_id = $1 AND tg_id = $2', [trader, tgId])).rowCount) return reply.code(400).send({ error: 'Такого Pocket ID у лида нет' });
    await db.query('DELETE FROM lead_pockets WHERE trader_id = $1 AND tg_id = $2', [trader, tgId]);
    if (L.trader_id) await db.query('INSERT INTO lead_pockets (trader_id, tg_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [L.trader_id, tgId]);
    // Ждал новую регистрацию: выбор основного её завершает, лид снова в «Регистрации»
    await db.query(`UPDATE leads SET trader_id = $2, rereg_at = NULL, status = CASE WHEN rereg_at IS NOT NULL AND status = 'new' THEN 'registered' ELSE status END WHERE tg_id = $1`, [tgId, trader]);
    await leadLog(tgId, 'pocket', `${req.staff!.name} сделал основным Pocket ID ${trader}` + (L.trader_id ? ` (был ${L.trader_id})` : ''), req.staff!.id);
    // Постбеки этого Pocket ID, пропущенные пока он не был основным, теперь засчитываются (на их дату)
    const rp = config.postbackSecret && config.postbackSecret.length >= 16 ? await replaySkipped(trader, tgId, 'пропущен: не основной%') : { applied: 0, left: 0 };
    // Статус и доступ — по событиям нового основного Pocket ID
    const st = await recalcByMainPocket(tgId);
    if (st) await leadLog(tgId, 'pocket', `Статус по Pocket ID ${trader}: ${st}`, req.staff!.id);
    return { ok: true, applied: rp.applied, status: st };
  });
  // Удалить лишний (не основной) Pocket ID лида вместе с его событиями (рег, депозиты, комиссии) — только админ.
  // Журнал постбеков не трогается; статус и доступ пересчитываются по основному Pocket ID
  app.delete<{ Params: { tgId: string; trader: string } }>('/leads/:tgId/pockets/:trader', { preHandler: need('admin') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    const trader = str(req.params.trader, 40);
    const L = (await db.query('SELECT trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    if (!L) return reply.code(404).send({ error: 'Лид не найден' });
    if (L.trader_id === trader) return reply.code(400).send({ error: 'Основной Pocket ID удалить нельзя — сначала сделайте основным другой' });
    if (!(await db.query('SELECT 1 FROM lead_pockets WHERE trader_id = $1 AND tg_id = $2', [trader, tgId])).rowCount) return reply.code(400).send({ error: 'Такого Pocket ID у лида нет' });
    const ev = await db.query(`DELETE FROM events WHERE tg_id = $1 AND pocket = $2 AND type <> 'start' RETURNING type, amount`, [tgId, trader]);
    await db.query('DELETE FROM lead_pockets WHERE trader_id = $1 AND tg_id = $2', [trader, tgId]);
    const sum = ev.rows.reduce((a: number, x: any) => a + (x.type === 'ftd' || x.type === 'dep' ? Number(x.amount) || 0 : 0), 0);
    await leadLog(tgId, 'pocket', `${req.staff!.name} удалил Pocket ID ${trader}` + (ev.rowCount ? ` и его события (${ev.rowCount}${sum ? `, депозиты $${sum}` : ''})` : ''), req.staff!.id);
    const st = await recalcByMainPocket(tgId);
    return { ok: true, events: ev.rowCount, status: st };
  });
  app.delete<{ Params: { tgId: string } }>('/leads/:tgId/ban', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    if (!(await banAllowed(req.staff!, Number(req.params.tgId)))) return reply.code(403).send({ error: 'Это лид не вашей команды' });
    const ub = await db.query('UPDATE leads SET banned_at = NULL, ban_reason = NULL, banned_by = NULL, ban_full = FALSE WHERE tg_id = $1 AND banned_at IS NOT NULL', [Number(req.params.tgId)]);
    if (ub.rowCount) await leadLog(req.params.tgId, 'ban', `${req.staff!.name} разблокировал лида`, req.staff!.id);
    return { ok: true };
  });

  // Карточка лида: откуда пришёл, путь (старт, регистрация, депозиты) и суммы
  // Виджет для Pocket Option: отключить / включить конкретному лиду (админ и тимлид своей команды).
  // При отключении ключ сбрасывается: старый загрузчик перестаёт работать, после включения клиент копирует код заново
  app.post<{ Params: { tgId: string } }>('/leads/:tgId/widget', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const me = req.staff!;
    const tgId = Number(req.params.tgId);
    const blocked = ((req.body ?? {}) as Record<string, unknown>).blocked === true;
    const r = await db.query(
      `UPDATE leads d SET widget_blocked = $2, widget_key = CASE WHEN $2 THEN NULL ELSE d.widget_key END
        WHERE d.tg_id = $1 AND ${ownerScope(me, 'd.owner_id')} RETURNING d.tg_id`,
      [tgId, blocked],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Лид не найден' });
    return { ok: true };
  });
  // Лиды, которых раздали как органику (первый заход без ссылки), хотя ссылка стримера у них записана и владелец другой.
  // Так бывало, когда человек по ссылке открыл бота кнопкой «Открыть» или написал без «Старта». Админ смотрит и переводит
  const MISMATCH = `
    SELECT d.tg_id::text AS tg_id, d.first_name, d.username, d.created_at, d.status, d.trader_id,
           l.slug AS link_slug, lo.id AS link_owner_id, lo.name AS link_owner, coalesce(p.rotate, l.rotate) AS rotate,
           o.id AS owner_id, o.name AS owner_name,
           (SELECT min(a.at) FROM organic_assign a WHERE a.tg_id = d.tg_id) AS organic_at,
           (SELECT coalesce(sum(e.amount), 0) FROM events e WHERE e.tg_id = d.tg_id AND e.type IN ('ftd','dep')) AS deposits,
           (SELECT count(*)::int FROM messages m WHERE m.tg_id = d.tg_id AND m.direction = 'out' AND m.staff_id = d.owner_id) AS owner_msgs,
           EXISTS (SELECT 1 FROM link_pool lp WHERE lp.link_id = coalesce(l.parent_id, l.id) AND lp.staff_id = d.owner_id) AS in_pool
      FROM leads d JOIN links l ON l.id = d.link_id LEFT JOIN links p ON p.id = l.parent_id
      JOIN staff lo ON lo.id = l.owner_id LEFT JOIN staff o ON o.id = d.owner_id
     WHERE d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead'
       AND EXISTS (SELECT 1 FROM organic_assign a WHERE a.tg_id = d.tg_id)
       AND d.owner_id IS DISTINCT FROM l.owner_id`;
  app.get('/leads/mismatch', { preHandler: need('admin') }, async () => {
    const rows = (await db.query(MISMATCH + ' ORDER BY d.created_at DESC LIMIT 500')).rows.filter((r) => !(r.rotate && r.in_pool));
    return { rows };
  });
  // Перевести выбранных владельцам их ссылок (у ссылки «Случайно» — первому из её списка по очереди)
  app.post('/leads/mismatch/fix', { preHandler: need('admin') }, async (req, reply) => {
    const me = req.staff!;
    const ids = Array.isArray((req.body as any)?.tg_ids) ? ((req.body as any).tg_ids as unknown[]).map(Number).filter(Number.isSafeInteger).slice(0, 500) : [];
    if (!ids.length) return reply.code(400).send({ error: 'Не выбраны лиды' });
    const rows = (await db.query(MISMATCH + ' AND d.tg_id = ANY($1::bigint[])', [ids])).rows.filter((r) => !(r.rotate && r.in_pool));
    let done = 0;
    for (const r of rows) {
      let to: number | null = r.link_owner_id;
      if (r.rotate) to = await pickRotationOwner((await db.query('SELECT coalesce(parent_id, id) AS root FROM links WHERE slug = $1', [r.link_slug])).rows[0].root, Number(r.tg_id));
      if (!to || to === r.owner_id) continue;
      const u = await db.query('UPDATE leads SET owner_id = $2, taken_from = NULL WHERE tg_id = $1 AND owner_id IS NOT DISTINCT FROM $3', [r.tg_id, to, r.owner_id]);
      if (!u.rowCount) continue;
      await syncRefReward(Number(r.tg_id)).catch(() => {});
      await leadLog(r.tg_id, 'owner', `${me.name} исправил владельца: лид пришёл по ссылке ${r.link_slug}, но был роздан как органика. ${r.owner_name ?? 'никто'} → ${await staffName(to)}`, me.id);
      done++;
    }
    return { ok: true, moved: done };
  });

  // Журнал лида для админа: текущая ссылка и владелец + вся история по времени. Записи журнала (lead_log) дополняются тем, что
  // уже есть в базе: события постбеков, раздачи «Случайно» и органики, сообщения, блокировки. Так история видна и у старых лидов
  app.get<{ Params: { tgId: string } }>('/leads/:tgId/history', { preHandler: need('admin', 'teamlead') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    if (!Number.isSafeInteger(tgId)) return reply.code(400).send({ error: 'Неверный ID' });
    // Тимлидер видит историю только лидов своей команды
    if (!(await banAllowed(req.staff!, tgId))) return reply.code(403).send({ error: 'Это лид не вашей команды' });
    const L = (await db.query(
      `SELECT d.*, l.slug AS link_slug, l.source AS link_source, lo.name AS link_owner, o.name AS owner_name, tf.name AS taken_from_name,
              bb.name AS banned_by_name, coalesce(p.rotate, l.rotate) AS link_rotate
         FROM leads d LEFT JOIN links l ON l.id = d.link_id LEFT JOIN links p ON p.id = l.parent_id LEFT JOIN staff lo ON lo.id = l.owner_id
         LEFT JOIN staff o ON o.id = d.owner_id LEFT JOIN staff tf ON tf.id = d.taken_from LEFT JOIN staff bb ON bb.id = d.banned_by
        WHERE d.tg_id = $1`, [tgId])).rows[0];
    if (!L) return reply.code(404).send({ error: 'Лид не найден' });
    type Item = { at: string | null; kind: string; text: string; who?: string | null; src: 'log' | 'db' };
    const items: Item[] = [];
    const logs = (await db.query(`SELECT g.created_at, g.kind, g.text, s.name FROM lead_log g LEFT JOIN staff s ON s.id = g.staff_id WHERE g.tg_id = $1 ORDER BY g.id`, [tgId])).rows;
    for (const g of logs) items.push({ at: g.created_at, kind: g.kind, text: g.text, who: g.name, src: 'log' });
    const has = (k: string, re?: RegExp) => logs.some((g) => g.kind === k && (!re || re.test(g.text)));
    // Как пришёл: если журнала ещё не было, собираем из того, что есть
    if (!has('came')) {
      const st = (await db.query(`SELECT min(created_at) AS at FROM events WHERE tg_id = $1 AND type = 'start'`, [tgId])).rows[0]?.at ?? L.created_at;
      const src = L.link_slug ? 'по ссылке ' + L.link_slug + (L.link_owner ? ' (ссылка ' + L.link_owner + ')' : '') : L.referrer_id ? 'по приглашению друга (Telegram ID ' + L.referrer_id + ')' : L.origin === 'site' ? 'с сайта' : 'без ссылки (органика)';
      const ra = (await db.query(`SELECT a.at, s.name, l.slug FROM link_assign a JOIN staff s ON s.id = a.staff_id JOIN links l ON l.id = a.link_id WHERE a.tg_id = $1 ORDER BY a.at`, [tgId])).rows;
      const oa = (await db.query(`SELECT a.at, a.kind, s.name FROM organic_assign a JOIN staff s ON s.id = a.staff_id WHERE a.tg_id = $1 ORDER BY a.at`, [tgId])).rows;
      const first = Math.min(...[st, L.created_at, ...ra.map((x) => x.at), ...oa.map((x) => x.at)].filter(Boolean).map((x) => +new Date(x)));
      items.push({ at: new Date(first - 1).toISOString(), kind: 'came', text: 'Появился в базе, ' + src + (oa.length && L.link_slug ? '. Первый заход был без ссылки (его раздали как органику), ссылка записалась позже' : ''), src: 'db' });
      for (const a of ra) items.push({ at: a.at, kind: 'owner', text: `Раздача «Случайно» со ссылки ${a.slug}: выпал ${a.name}`, src: 'db' });
      for (const a of oa) items.push({ at: a.at, kind: 'owner', text: a.kind === 'any' ? `Владельца не было: по общей очереди достался ${a.name}` : `Органика (${a.kind === 'site' ? 'сайт' : 'нашёл бота сам'}): по настройке «Органика» достался ${a.name}`, src: 'db' });
    }
    if (L.taken_from_name && !has('owner', /забрал/)) items.push({ at: null, kind: 'owner', text: `${L.owner_name ?? 'Сотрудник'} забрал лида у ${L.taken_from_name} в чате (до появления журнала, время неизвестно)`, src: 'db' });
    // Постбеки: регистрации, депозиты, выводы, комиссия
    const EV: Record<string, string> = { reg: 'Регистрация в Pocket Option', ftd: 'Первый депозит', dep: 'Повторный депозит', wd: 'Вывод', comm: 'Комиссия' };
    const ev = (await db.query(`SELECT type, amount, external_id, created_at FROM events WHERE tg_id = $1 AND type <> 'start' ORDER BY created_at`, [tgId])).rows;
    for (const e of ev) {
      const pid = e.type === 'reg' ? String(e.external_id ?? '').split(':')[2] : '';
      items.push({ at: e.created_at, kind: 'pb', text: (EV[e.type] ?? e.type) + (e.amount != null ? ' $' + Number(e.amount).toLocaleString('ru-RU') : '') + (pid && /^\w+$/.test(pid) ? ' · Pocket ID ' + pid : ''), src: 'db' });
    }
    // Чат: первое сообщение лида и первый ответ каждого сотрудника
    const m1 = (await db.query(`SELECT min(created_at) AS at, count(*)::int AS n FROM messages WHERE tg_id = $1 AND direction = 'in'`, [tgId])).rows[0];
    if (m1?.at) items.push({ at: m1.at, kind: 'chat', text: `Первое сообщение от лида (всего от него ${m1.n})`, src: 'db' });
    const mo = (await db.query(`SELECT s.name, min(m.created_at) AS at, count(*)::int AS n FROM messages m JOIN staff s ON s.id = m.staff_id WHERE m.tg_id = $1 AND m.direction = 'out' GROUP BY s.name ORDER BY 2`, [tgId])).rows;
    for (const x of mo) items.push({ at: x.at, kind: 'chat', text: `${x.name} впервые ответил в чате (всего ответов ${x.n})`, who: x.name, src: 'db' });
    // Скидки на подключение: кто отправил или активировал, какая, сработала ли
    const cs = (await db.query(
      `SELECT c.offer_name, c.discount_pct, c.required::float AS required, c.sent_at, c.expires_at, c.delivery, c.error, c.connected_at, c.connected_amount::float AS connected_amount, c.reverted_at, s.name
         FROM connect_sends c LEFT JOIN staff s ON s.id = c.sent_by WHERE c.tg_id = $1 ORDER BY c.sent_at`, [tgId])).rows;
    const usdS = (n: number) => '$' + Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
    const dS = (v: string) => new Date(v).toLocaleString('ru-RU', { timeZone: 'Europe/Kyiv', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    for (const c of cs) {
      const who = c.name ?? 'Автоматически';
      const what = `скидку «${c.offer_name}» −${c.discount_pct}% (подключение от ${usdS(c.required)})`;
      if (c.delivery === 'manual') items.push({ at: c.sent_at, kind: 'access', text: `${who} активировал ${what} вручную: внесено ${usdS(c.connected_amount ?? 0)}, доступ открыт`, who: c.name, src: 'db' });
      else {
        items.push({ at: c.sent_at, kind: 'access', text: `${who} отправил ${what}, действует до ${dS(c.expires_at)}` + (c.delivery === 'failed' || c.error ? ' — не доставлено' + (c.error ? ': ' + String(c.error).slice(0, 80) : '') : ''), who: c.name, src: 'db' });
        if (c.connected_at) items.push({ at: c.connected_at, kind: 'access', text: `Подключился по скидке «${c.offer_name}»: внесено ${usdS(c.connected_amount ?? 0)}`, src: 'db' });
      }
      if (c.reverted_at) items.push({ at: c.reverted_at, kind: 'access', text: `Подключение по скидке «${c.offer_name}» отменено`, src: 'db' });
    }
    if (L.demo_clicked_at) items.push({ at: L.demo_clicked_at, kind: 'other', text: 'Нажал ссылку на демо-счёт', src: 'db' });
    if (L.support_ask_at) items.push({ at: L.support_ask_at, kind: 'chat', text: 'Написал в закрытый чат: бот спросил, нужна ли помощь менеджера', src: 'db' });
    if (L.chat_closed_at && !has('chat', /закрыл/)) items.push({ at: L.chat_closed_at, kind: 'chat', text: 'Чат закрыт', src: 'db' });
    if (L.banned_at && !has('ban')) items.push({ at: L.banned_at, kind: 'ban', text: `Заблокирован${L.banned_by_name ? ' (' + L.banned_by_name + ')' : ''}. Причина: ${L.ban_reason ?? '—'}`, src: 'db' });
    if (L.rereg_at && !has('pocket', /новую регистрацию/)) items.push({ at: L.rereg_at, kind: 'pocket', text: 'Разрешена новая регистрация, ждём новый Pocket ID', src: 'db' });
    if (L.removed_at && !has('removed')) items.push({ at: L.removed_at, kind: 'removed', text: 'Убран из списка лидов', src: 'db' });
    if (L.bot_blocked) items.push({ at: null, kind: 'other', text: 'Сейчас бот у лида заблокирован (сообщения не доходят)', src: 'db' });
    // Сверху самое свежее; записи без времени — в самом низу
    items.sort((a, b) => (b.at ? +new Date(b.at) : -Infinity) - (a.at ? +new Date(a.at) : -Infinity) || 0);
    return {
      now: {
        link: L.link_slug ?? null, link_source: L.link_source ?? null, link_owner: L.link_owner ?? null, link_rotate: !!L.link_rotate,
        origin: L.link_slug ? null : L.referrer_id ? 'ref' : L.origin ?? 'org', owner: L.owner_name ?? null, taken_from: L.taken_from_name ?? null,
        created_at: L.created_at,
      },
      items,
    };
  });

  app.get<{ Params: { tgId: string } }>('/leads/:tgId', { preHandler: auth }, async (req, reply) => {
    const me = req.staff!;
    const tgId = Number(req.params.tgId);
    if (!Number.isSafeInteger(tgId)) return reply.code(400).send({ error: 'Неверный ID' });
    const r = await db.query(
      `SELECT d.tg_id, d.username, d.first_name, d.status, d.access, d.trader_id, d.is_tester, d.lead_role, d.region, d.tz, d.referrer_id,
              (SELECT coalesce(nullif(r.first_name, ''), '@' || r.username) FROM leads r WHERE r.tg_id = d.referrer_id) AS referrer_name,
              d.created_at, d.last_seen_at, d.bot_started, d.bot_blocked, d.owner_id, d.banned_at, d.ban_reason, d.ban_full, d.rereg_at, d.access_until, d.access_ended_at,
              (d.widget_key IS NOT NULL) AS widget_has, d.widget_used_at, d.widget_blocked,
              (SELECT name FROM staff WHERE id = d.banned_by) AS banned_by_name,
              o.name AS owner_name, l.slug AS link_slug, l.source AS link_source, l.campaign AS link_campaign, d.origin
         FROM leads d LEFT JOIN staff o ON o.id = d.owner_id LEFT JOIN links l ON l.id = d.link_id
        WHERE d.tg_id = $1 AND (${ownerScope(me, 'd.owner_id')} OR ${chatScope(me, 'd.owner_id')})`,
      [tgId],
    );
    if (!r.rowCount || (me.role !== 'admin' && r.rows[0].lead_role && r.rows[0].lead_role !== 'lead')) return reply.code(404).send({ error: 'Лид не найден' });
    (r.rows[0] as any).pockets = (await db.query('SELECT trader_id FROM lead_pockets WHERE tg_id = $1 ORDER BY created_at', [tgId])).rows.map((x: any) => x.trader_id);
    const ev = await db.query(
      `SELECT type, amount, created_at, raw->>'country' AS country, raw->>'promo' AS promo, raw->>'ac' AS ac
         FROM events WHERE tg_id = $1 AND type IN ('start','reg','ftd','dep','wd') AND (type = 'start' OR pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1)) ORDER BY created_at, id`,
      [tgId],
    );
    // Стример не видит додепы и выводы
    // Тимлид видит додепы и выводы своей команды; комиссию не видит никто, кроме админа
    if (me.role !== 'admin' && me.role !== 'teamlead') ev.rows = ev.rows.filter((e) => e.type !== 'dep' && e.type !== 'wd');
    const deposits = ev.rows.filter((e) => e.type === 'ftd' || e.type === 'dep');
    const sum = (rows: any[]) => rows.reduce((t, e) => t + Number(e.amount || 0), 0);
    const last = (k: 'country' | 'promo' | 'ac') => [...ev.rows].reverse().find((e) => e[k])?.[k] ?? null;
    // Финансовая плитка: по типам постбеков сумма, количество и даты. Стример видит только сумму FTD, у остальных количество и даты без сумм
    // Путь клиента и финансы — по основному Pocket ID; у прежних Pocket ID своя история (видна, если сделать его основным)
    const fe = (await db.query(`SELECT type, amount::float AS amount, created_at FROM events WHERE tg_id = $1 AND type IN ('ftd','dep','wd','comm') AND pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1) ORDER BY created_at, id`, [tgId])).rows as { type: string; amount: number | null; created_at: string }[];
    // Суммы по постбекам видит только админ, остальные роли видят сумму FTD, у других типов только количество и даты
    const hide = me.role !== 'admin';
    const fin: Record<string, { sum: number | null; count: number; dates: { at: string; amount: number | null }[] }> = {};
    for (const t of ['ftd', 'dep', 'wd', 'comm']) {
      const rows = fe.filter((e) => e.type === t);
      const showSum = !hide || t === 'ftd' || (me.role === 'teamlead' && t !== 'comm');
      if (t === 'comm' && me.role === 'teamlead') { fin[t] = { sum: null, count: 0, dates: [] }; continue; }
      fin[t] = { sum: showSum ? rows.reduce((a, e) => a + Number(e.amount || 0), 0) : null, count: rows.length, dates: rows.map((e) => ({ at: e.created_at, amount: showSum ? Number(e.amount || 0) : null })) };
    }
    // Бонусы из розыгрышей, которые клиент забрал: сумма, дата и время видны всем ролям
    const gb = (await db.query(`SELECT prize::float AS amount, claimed_at FROM giveaway_draws WHERE tg_id = $1 AND claimed_at IS NOT NULL ORDER BY claimed_at`, [tgId])).rows;
    fin.bonus = { sum: gb.reduce((a, x) => a + Number(x.amount), 0), count: gb.length, dates: gb.map((x) => ({ at: x.claimed_at, amount: Number(x.amount) })) };
    // Рефералы: кого клиент привёл по своей ссылке. По этапам: старт (Telegram ID), регистрация (дата и Pocket ID),
    // первый депозит (дата, Pocket ID и сумма FTD). Сумму FTD видят все роли
    const refs = (
      await db.query(
        `SELECT d.tg_id, d.trader_id,
                (SELECT min(e.created_at) FROM events e WHERE e.tg_id = d.tg_id AND e.type = 'reg') AS reg_at,
                f.created_at AS ftd_at, f.amount::float AS ftd_amount,
                coalesce((SELECT min(e.created_at) FROM events e WHERE e.tg_id = d.tg_id AND e.type = 'start'), d.created_at) AS start_at
           FROM leads d
           LEFT JOIN LATERAL (SELECT e.created_at, e.amount FROM events e WHERE e.tg_id = d.tg_id AND e.type = 'ftd' ORDER BY e.created_at LIMIT 1) f ON TRUE
          WHERE d.referrer_id = $1 ORDER BY d.created_at DESC LIMIT 500`,
        [tgId],
      )
    ).rows;
    // Градации додепов (без порогов) и состояние запроса бонуса
    let tier: unknown = null;
    if (!r.rows[0].lead_role || r.rows[0].lead_role === 'lead' || r.rows[0].lead_role === 'test') {
      const cfg = await loadDepConfig();
      const st = await leadTierState(tgId, cfg);
      const reqs = (await db.query(`SELECT tier, status, reject_reason FROM dep_bonus_requests WHERE tg_id = $1 ORDER BY id`, [tgId])).rows as { tier: number; status: string; reject_reason: string | null }[];
      tier = {
        tiers: st.tiers,
        reached: st.reached,
        eligible: st.eligible ? { tier: st.eligible, name: cfg.tiers[st.eligible - 1].name } : null,
        requests: reqs.map((q) => ({ ...q, name: cfg.tiers[q.tier - 1]?.name })),
        canRequest: me.role === 'streamer' && r.rows[0].owner_id === me.id && Boolean(st.eligible),
      };
    }
    // Стример открыл карточку своего лида: отказы по бонусам считаются просмотренными, уведомление исчезает
    if (me.role === 'streamer' && r.rows[0].owner_id === me.id) {
      await db.query(`UPDATE dep_bonus_requests SET seen_at = now() WHERE tg_id = $1 AND staff_id = $2 AND status = 'rejected' AND seen_at IS NULL`, [tgId, me.id]);
      await db.query(`UPDATE lead_notices SET seen_at = now() WHERE tg_id = $1 AND staff_id = $2 AND seen_at IS NULL`, [tgId, me.id]);
    }
    // Подключение: сколько нужно внести, действующая акция, прошлые отправки (админу, а стримеру только у его лидов)
    // Стример видит блок только у своих лидов и без суммы внесённых депозитов
    const ownerId = r.rows[0].owner_id as number | null;
    // Скидку предлагают: админ любому; стример своим лидам; тимлид своим и лидам своей команды
    const connectOk = me.role === 'admin' || (me.role === 'streamer' && ownerId === me.id)
      || (me.role === 'teamlead' && ownerId !== null && (ownerId === me.id || (await db.query('SELECT 1 FROM staff WHERE id = $1 AND parent_id = $2', [ownerId, me.id])).rowCount! > 0));
    const connect = connectOk && (!r.rows[0].lead_role || r.rows[0].lead_role === 'lead' || r.rows[0].lead_role === 'test') ? await connectInfo(tgId, me.role === 'streamer') : null;
    return {
      fin,
      refs,
      // Сколько клиент заработал за приглашённых друзей (реферальный баланс, начислено за всё время)
      refEarned: Number((await db.query('SELECT coalesce(sum(lead_amount), 0)::float AS s FROM referral_rewards WHERE referrer_id = $1', [tgId])).rows[0].s),
      tier,
      connect,
      lead: r.rows[0],
      country: last('country'),
      promo: last('promo'),
      ac: last('ac'),
      events: ev.rows,
      depositsTotal: sum(deposits),
      depositsCount: deposits.length,
      withdrawTotal: sum(ev.rows.filter((e) => e.type === 'wd')),
    };
  });

  // Лиды
  app.get<{ Querystring: { status?: string; from?: string; to?: string; q?: string } }>('/leads', { preHandler: auth }, async (req) => {
    const me = req.staff!;
    const status = str(req.query.status, 20);
    const vals: unknown[] = [];
    let extra = '';
    if (status) {
      vals.push(status);
      extra = ` AND d.status = $${vals.length}`;
    }
    // Период по Киеву: FTD и активные по дате первого депозита, остальные по дате прихода. Сотрудников (админ состав) не фильтруем
    const D = /^\d{4}-\d{2}-\d{2}$/;
    // Поиск идёт по всем лидам независимо от периода: ник, имя, Telegram ID, Pocket ID (в том числе второй)
    const qs = str(req.query.q, 60).replace(/^@/, '').toLowerCase();
    if (qs) {
      vals.push('%' + qs.replace(/[\\%_]/g, (c) => '\\' + c) + '%');
      extra += ` AND (lower(coalesce(d.username,'')) LIKE $${vals.length} OR lower(coalesce(d.first_name,'')) LIKE $${vals.length} OR d.tg_id::text LIKE $${vals.length}
                      OR coalesce(d.trader_id,'') LIKE $${vals.length} OR EXISTS (SELECT 1 FROM lead_pockets lp WHERE lp.tg_id = d.tg_id AND lp.trader_id LIKE $${vals.length}))`;
    } else if (D.test(String(req.query.from)) && D.test(String(req.query.to))) {
      const [a, b] = String(req.query.from) <= String(req.query.to) ? [req.query.from, req.query.to] : [req.query.to, req.query.from];
      vals.push(a, b);
      extra += ` AND (coalesce(d.lead_role, 'lead') <> 'lead' OR (${funnelStageDateEv('d', 'ev')} AT TIME ZONE 'Europe/Kyiv')::date BETWEEN $${vals.length - 1}::date AND $${vals.length}::date)`;
    }
    const DT = depTypes(me);
    // Код кампании демо-ссылки из тренажёра (параметр ac): лид без ссылки, зарегистрированный через демо, показывается как этот код (например demo)
    const demoUrl = (await db.query(`SELECT value FROM app_settings WHERE key = 'demo_url'`)).rows[0]?.value as string | undefined;
    let demoAc: string | null = null;
    try { demoAc = demoUrl ? new URL(demoUrl).searchParams.get('ac') : null; } catch { demoAc = null; }
    vals.push(demoAc);
    const demoP = `$${vals.length}::text`;
    const r = await db.query(
      `SELECT d.tg_id, d.trader_id, d.is_tester,
              (SELECT e.raw->>'ac' FROM events e WHERE e.tg_id = d.tg_id AND ${demoP} IS NOT NULL AND lower(e.raw->>'ac') = lower(${demoP}) LIMIT 1) AS po_ac, d.lead_role, d.origin, d.username, d.first_name, d.status, d.access, d.access_until, d.access_ended_at, d.created_at, d.owner_id, (d.banned_at IS NOT NULL) AS banned, ${funnelStageDateEv('d', 'ev')} AS status_at,
              ${shownStageEv('d', 'ev')} AS stage,
              s.name AS owner_name, l.slug AS link_slug,
              ev.ftd_amount, ev.deposits, ${me.role === 'streamer' || me.role === 'teamlead' ? '0' : 'ev.commission'} AS commission
         FROM leads d
         ${mainPocketEv('d', 'ev', DT)}
         LEFT JOIN staff s ON s.id = d.owner_id
         LEFT JOIN links l ON l.id = d.link_id
        WHERE d.removed_at IS NULL AND ${ownerScope(me, 'd.owner_id')}${me.role === 'admin' ? '' : " AND coalesce(d.lead_role, 'lead') = 'lead'"}${extra}
        ORDER BY (coalesce(d.lead_role, 'lead') <> 'lead') DESC, status_at DESC LIMIT 3000`,
      vals,
    );
    // Сотрудники (админ состав) идут первыми, чтобы предел строк их никогда не отрезал; лидов за период до 3000
    // Сотрудники в списке лидов: свой владелец (его можно менять, он же менеджер в Mini App); без владельца — создатель компании. Деньги и результаты нулевые
    const main = (
      await db.query(
        `SELECT s.id, s.name, (SELECT slug FROM links WHERE owner_id = s.id ORDER BY id LIMIT 1) AS slug
           FROM staff s WHERE s.role = 'admin' ORDER BY (lower(s.login) = lower($1)) DESC, s.id LIMIT 1`,
        [config.adminLogin ?? ''],
      )
    ).rows[0];
    // Прежние Pocket ID лида — отдельными строками: старый аккаунт остаётся на своей дате (рег/FTD), новый — основной строкой.
    // Строка только для показа: доступ и удаление — у основной строки
    const pv: unknown[] = [];
    let pw = '';
    if (qs) {
      pv.push('%' + qs.replace(/[\\%_]/g, (c) => '\\' + c) + '%');
      pw = ` AND (lower(coalesce(d.username,'')) LIKE $1 OR lower(coalesce(d.first_name,'')) LIKE $1 OR d.tg_id::text LIKE $1 OR p.pocket LIKE $1 OR coalesce(d.trader_id,'') LIKE $1)`;
    } else if (D.test(String(req.query.from)) && D.test(String(req.query.to))) {
      const [a, b] = String(req.query.from) <= String(req.query.to) ? [req.query.from, req.query.to] : [req.query.to, req.query.from];
      pv.push(a, b);
      pw = ` AND (coalesce(p.ftd_at, p.reg_at) AT TIME ZONE 'Europe/Kyiv')::date BETWEEN $1::date AND $2::date`;
    }
    if (status) { pv.push(status); pw += ` AND (CASE WHEN p.ftd_at IS NOT NULL THEN (CASE WHEN p.dep THEN 'active' ELSE 'ftd' END) ELSE 'registered' END) = $${pv.length}`; }
    const old = (await db.query(
      `WITH p AS (
         SELECT e.tg_id, e.pocket,
                min(e.created_at) FILTER (WHERE e.type = 'ftd') AS ftd_at, max(e.created_at) FILTER (WHERE e.type = 'reg') AS reg_at,
                (array_agg(e.amount ORDER BY e.created_at, e.id) FILTER (WHERE e.type = 'ftd'))[1] AS ftd_amount,
                coalesce(sum(e.amount) FILTER (WHERE e.type IN ${DT}), 0) AS deposits,
                coalesce(sum(e.amount) FILTER (WHERE e.type = 'comm'), 0) AS commission,
                coalesce(bool_or(e.type = 'dep' AND coalesce(e.amount, 0) > 0), false) AS dep
           FROM events e JOIN leads d0 ON d0.tg_id = e.tg_id
          WHERE e.pocket IS NOT NULL AND e.pocket IS DISTINCT FROM d0.trader_id AND e.type IN ('reg','ftd','dep','wd','comm')
          GROUP BY 1, 2)
       SELECT d.tg_id, p.pocket AS trader_id, d.is_tester, d.lead_role, d.origin, d.username, d.first_name, d.status, false AS access, d.created_at, d.owner_id,
              (d.banned_at IS NOT NULL) AS banned, coalesce(p.ftd_at, p.reg_at) AS status_at,
              CASE WHEN p.ftd_at IS NOT NULL THEN (CASE WHEN p.dep THEN 'active' ELSE 'ftd' END) ELSE 'registered' END AS stage,
              s.name AS owner_name, l.slug AS link_slug, p.ftd_amount, p.deposits,
              ${me.role === 'streamer' || me.role === 'teamlead' ? '0' : 'p.commission'} AS commission, true AS old_pocket
         FROM p JOIN leads d ON d.tg_id = p.tg_id LEFT JOIN staff s ON s.id = d.owner_id LEFT JOIN links l ON l.id = d.link_id
        WHERE coalesce(p.ftd_at, p.reg_at) IS NOT NULL AND d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') IN ('lead','test') AND ${ownerScope(me, 'd.owner_id')}${pw}
        LIMIT 500`,
      pv,
    )).rows;
    if (old.length) {
      r.rows.push(...old);
      // Порядок как у основного списка: сотрудники первыми, дальше по дате этапа, свежие сверху
      const staffFirst = (x: any) => (x.lead_role && x.lead_role !== 'lead' && x.lead_role !== 'test' ? 1 : 0);
      r.rows.sort((x: any, y: any) => staffFirst(y) - staffFirst(x) || new Date(y.status_at ?? y.created_at).getTime() - new Date(x.status_at ?? x.created_at).getTime());
    }
    // Лид без ссылки пришёл сам: с кнопки на сайте — метка site, иначе (поиск по нику в Telegram) органика miniapp-org
    return r.rows.map((x) =>
      x.lead_role && x.lead_role !== 'lead' && x.lead_role !== 'test' ? { ...x, deposits: 0, commission: 0, owner_id: x.owner_id ?? main?.id ?? null, owner_name: x.owner_id ? x.owner_name : main?.name ?? null, link_slug: x.link_slug ?? main?.slug ?? null } : x.link_slug ? x : { ...x, link_slug: x.origin === 'ref' ? 'ref' : x.po_ac || x.origin || 'miniapp-org' }, // po_ac только код демо-ссылки
    );
  });

  // Удаление лида: mode=revoke — снять с миниапп, события и постбеки остаются (по ним считаются зарплаты);
  // mode=full — стереть лида и всё, что с ним связано, включая постбеки
  app.delete<{ Params: { tgId: string }; Querystring: { mode?: string } }>('/leads/:tgId', { preHandler: need('admin') }, async (req, reply) => {
    const tgId = Number(req.params.tgId);
    const lead = (await db.query('SELECT lead_role, trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    if (!lead) return reply.code(404).send({ error: 'Лид не найден' });
    if (lead.lead_role && lead.lead_role !== 'lead') return reply.code(400).send({ error: 'Сотрудника из админ состава удалить нельзя: сначала снимите ему доступ' });
    if (req.query.mode === 'revoke') {
      await db.query(`UPDATE leads SET access = FALSE, is_tester = FALSE, removed_at = now() WHERE tg_id = $1`, [tgId]);
      await leadLog(tgId, 'removed', `${req.staff!.name} отозвал доступ и убрал лида из списка (постбеки сохранены)`, req.staff!.id);
      await db.query(`UPDATE legacy_ids SET claimed_by = NULL, claimed_at = NULL WHERE claimed_by = $1`, [tgId]);
      return { ok: true, mode: 'revoke' };
    }
    if (req.query.mode !== 'full') return reply.code(400).send({ error: 'Укажите режим удаления' });
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      for (const t of ['events', 'deals', 'lesson_progress', 'messages', 'push_log', 'broadcast_jobs', 'signal_steps', 'postback_log', 'lead_log']) {
        await c.query(`DELETE FROM ${t} WHERE tg_id = $1`, [tgId]);
      }
      await c.query(`UPDATE legacy_ids SET claimed_by = NULL, claimed_at = NULL WHERE claimed_by = $1`, [tgId]);
      await c.query('DELETE FROM leads WHERE tg_id = $1', [tgId]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    return { ok: true, mode: 'full' };
  });

  await accountingRoutes(app, { need, str, num });
  await erpRoutes(app, need);
  await pcodesRoutes(app, need, checkCode);
  await ttaccRoutes(app, need);
  // Порядок вкладок «Сотрудники» / «Моя команда» по ролям: задаёт только админ (в т. ч. в режиме «как сотрудник»), видят все этой роли
  app.get('/ui/tab-order', { preHandler: need() }, async () => {
    const v = (await db.query(`SELECT value FROM app_settings WHERE key = 'staff_tab_order'`)).rows[0]?.value;
    try { return v ? JSON.parse(v) : {}; } catch { return {}; }
  });
  app.put('/ui/tab-order', { preHandler: need() }, async (req, reply) => {
    const me = req.staff!;
    if (me.role !== 'admin' && !me.actor) return reply.code(403).send({ error: 'Порядок вкладок меняет только админ' });
    const b = (req.body ?? {}) as { role?: string; order?: unknown };
    const role = String(b.role ?? '');
    if (!['admin', 'teamlead'].includes(role) || !Array.isArray(b.order)) return reply.code(400).send({ error: 'Неверные данные' });
    const order = (b.order as unknown[]).map(String).filter((x) => /^[a-z]{2,10}$/.test(x)).slice(0, 30);
    const cur = (await db.query(`SELECT value FROM app_settings WHERE key = 'staff_tab_order'`)).rows[0]?.value;
    let all: Record<string, string[]> = {};
    try { all = cur ? JSON.parse(cur) : {}; } catch { all = {}; }
    all[role] = order;
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('staff_tab_order', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(all)]);
    return all;
  });
  await monoRoutes(app, { need, str });
  await connectRoutes(app, { need, str });
  await referralOfficeRoutes(app, { need, str });
  await pointsOfficeRoutes(app, { need, str });
}

/** После полного удаления события пересчитываем то, что оно меняло у лида: уведомление стримеру, статус, доступ */
export async function rollbackLeadAfterEventRemoval(tgId: number, type: string): Promise<void> {
  if (['reg', 'ftd', 'dep', 'wd'].includes(type)) {
    await db.query(
      `DELETE FROM lead_notices WHERE id = (SELECT id FROM lead_notices WHERE tg_id = $1 AND kind = $2 ORDER BY id DESC LIMIT 1)`,
      [tgId, type],
    );
  }
  if (!['reg', 'ftd', 'dep'].includes(type)) return;
  await recalcLeadAccess(tgId);
}

/** Статус и доступ лида заново по его депозитам и сумме, которую нужно внести (с учётом сработавшей акции) */
export async function recalcLeadAccess(tgId: number): Promise<void> {
  // У лида в «Отвале» из-за блокировки бота пересчитываем прежний статус (он вернётся, когда лид снова запустит бота)
  const lead = (await db.query('SELECT coalesce(status_before_block, status) AS status, status_before_block IS NOT NULL AS blocked, removed_at, trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0];
  if (!lead || lead.removed_at || !['registered', 'ftd', 'active'].includes(lead.status)) return;
  const e = (
    await db.query(
      `SELECT bool_or(type = 'reg') AS reg, bool_or(type = 'ftd') AS ftd, bool_or(type = 'dep') AS dep, bool_or(type = 'dep' AND coalesce(amount, 0) > 0) AS dep_paid,
              bool_or(type = 'comm' AND amount > 0) AS comm,
              coalesce(sum(amount) FILTER (WHERE type IN ('ftd','dep')), 0)::float AS tot
         FROM events WHERE tg_id = $1`,
      [tgId],
    )
  ).rows[0];
  const hasPay = Boolean(e.ftd || e.dep);
  // Комиссия по клиенту значит, что он торгует на своих депозитах (перенос из старого бота): остаётся активным
  if (!hasPay && e.comm) return;
  const enough = hasPay && Number(e.tot) >= (await paidRequired(tgId)) * TOL;
  const next = enough ? (e.dep_paid ? 'active' : 'ftd') : e.reg || hasPay || lead.trader_id ? 'registered' : 'new';
  if (next === lead.status) return;
  const paid = next === 'ftd' || next === 'active';
  await db.query(`UPDATE leads SET ${lead.blocked ? 'status_before_block' : 'status'} = $2${paid ? '' : ', access = FALSE, access_until = NULL, access_warned_at = NULL, access_ended_at = NULL'} WHERE tg_id = $1`, [tgId, next]);
  // Депозит удалён, лид снова не подключён: отмечаем подключение отменённым, чтобы акцию можно было предложить заново
  if (!paid) {
    await db.query(
      `UPDATE connect_sends SET connected_at = NULL, connected_amount = NULL, reverted_at = now(), expires_at = LEAST(expires_at, now())
        WHERE id = (SELECT id FROM connect_sends WHERE tg_id = $1 AND connected_at IS NOT NULL ORDER BY id DESC LIMIT 1)`,
      [tgId],
    );
  }
}
