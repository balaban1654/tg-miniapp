import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { markLeadBlocked } from './leadblock.js';
import { db } from './db.js';
import { buildKeyboard, deliver, loadTarget, pickText, processLead, renderText, type Button } from './push.js';
import { accrueReferral } from './referral.js';
import { leadLog } from './leadlog.js';
import { startPromoTerm } from './promoaccess.js';

import type { Role } from './auth.js';
type Need = (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** Допуск: депозит засчитывается, если он не меньше 90% нужной суммы (курс брокера, округления) */
export const TOL = 0.9;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r2 = (n: number) => Math.round(n * 100) / 100;

export async function getMinDeposit(): Promise<number> {
  const v = Number((await db.query('SELECT min_deposit FROM connect_settings WHERE id = 1')).rows[0]?.min_deposit);
  return v > 0 ? v : 50;
}

export interface Required {
  /** сколько нужно внести лиду (с учётом его акции, если она действует) */
  required: number;
  /** общий порог без акции */
  base: number;
  offer: { id: number | null; name: string; pct: number; until: string } | null;
}

/** Сумма для подключения именно этого лида: общий порог или цена по действующей акции */
export async function requiredFor(tgId: number | string): Promise<Required> {
  const base = await getMinDeposit();
  const s = (
    await db.query(
      `SELECT offer_id, offer_name, discount_pct, required, expires_at FROM connect_sends
        WHERE tg_id = $1 AND delivery <> 'failed' AND connected_at IS NULL AND expires_at > now() ORDER BY id DESC LIMIT 1`,
      [tgId],
    )
  ).rows[0];
  if (!s) return { required: base, base, offer: null };
  return { required: Number(s.required), base, offer: { id: s.offer_id, name: s.offer_name, pct: s.discount_pct, until: new Date(s.expires_at).toISOString() } };
}

/** Сколько нужно было внести для доступа: цена сработавшей акции (если лид подключился по скидке), иначе как сейчас */
export async function paidRequired(tgId: number | string): Promise<number> {
  const c = (await db.query(`SELECT required FROM connect_sends WHERE tg_id = $1 AND connected_at IS NOT NULL AND reverted_at IS NULL ORDER BY id DESC LIMIT 1`, [tgId])).rows[0];
  const now = (await requiredFor(tgId)).required;
  return c ? Math.min(Number(c.required), now) : now;
}

/** Доступ лиду открыт: действующая акция сработала */
export async function markConnected(tgId: number | string, total: number): Promise<void> {
  const r = await db.query(
    `UPDATE connect_sends SET connected_at = now(), connected_amount = $2
      WHERE tg_id = $1 AND delivery <> 'failed' AND connected_at IS NULL AND expires_at > now()`,
    [tgId, total],
  );
  // По акции доступ на 1 месяц (внёс полную сумму — без срока)
  if (r.rowCount) await startPromoTerm(tgId, total);
}

const usd = (n: number) => '$' + String(r2(n)).replace('.', ',');
const kyivDate = (d: Date) => new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Kyiv' }).format(d);

export const DEFAULT_OFFER_TEXT = '🔥 Для вас скидка {скидка}%: подключитесь всего от **{сумма}**! Предложение действует до {дата}.';
export const DEFAULT_OFFER_TEXT_EN = '🔥 A {скидка}% discount for you: get connected from just **{сумма}**! The offer is valid until {дата}.';
const OFFER_BUTTONS: Button[] = [{ label: 'Активировать скидку', label_en: 'Activate discount', type: 'miniapp', style: 'success' }];

interface Offer {
  id: number;
  name: string;
  discount_pct: number;
  days: number;
  text: string;
  text_en?: string;
}

function fillText(text: string, o: { pct: number; required: number; until: Date }): string {
  return text.replaceAll('{скидка}', String(o.pct)).replaceAll('{сумма}', usd(o.required)).replaceAll('{дата}', kyivDate(o.until));
}

/** Отправляет одну акцию одному лиду. Запись об отправке создаётся до отправки, результат дописывается после */
async function sendOffer(o: Offer, tgId: string, by: number | null): Promise<{ ok: boolean; error?: string; blocked?: boolean }> {
  const base = await getMinDeposit();
  const required = r2(base * (1 - o.discount_pct / 100));
  const until = new Date(Date.now() + o.days * 86_400_000);
  const ins = await db.query(
    `INSERT INTO connect_sends (offer_id, offer_name, tg_id, discount_pct, required, expires_at, sent_by, delivery)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'queued') RETURNING id`,
    [o.id, o.name, tgId, o.discount_pct, required, until, by],
  );
  const id = ins.rows[0].id as number;
  const t = await loadTarget(tgId);
  // Английский: свой текст акции, иначе стандартный перевод, если русский текст стандартный
  const en = o.text_en || (o.text === DEFAULT_OFFER_TEXT ? DEFAULT_OFFER_TEXT_EN : '');
  const text = renderText(fillText(pickText(o.text, en, t?.lang), { pct: o.discount_pct, required, until }), t);
  const kb = buildKeyboard(OFFER_BUTTONS, t);
  let res = await deliver(tgId, text, kb);
  if (!res.ok && res.retry) {
    await sleep(2000);
    res = await deliver(tgId, text, kb);
  }
  if (res.ok) await db.query(`UPDATE connect_sends SET delivery = 'sent' WHERE id = $1`, [id]);
  else {
    await db.query(`UPDATE connect_sends SET delivery = 'failed', error = $2 WHERE id = $1`, [id, res.error.slice(0, 300)]);
    if (res.blocked) await markLeadBlocked(tgId);
  }
  return res.ok ? { ok: true } : { ok: false, error: res.error, blocked: res.blocked };
}

/** Лиды команды тимлида (его и его стримеров); админу все */
export const teamOf = (me: { id: number; role: string }, d = 'd') =>
  me.role === 'teamlead' ? `(${d}.owner_id = ${Number(me.id)} OR ${d}.owner_id IN (SELECT id FROM staff WHERE parent_id = ${Number(me.id)}))` : 'TRUE';
const NOT_CONNECTED = `d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') IN ('lead','test') AND d.status IN ('new','registered') AND NOT d.access AND d.banned_at IS NULL`;
/** Повторно акцию можно дать, когда прошлая закончилась: срок вышел, отменена или не дошла */
const LIVE = `s.delivery <> 'failed' AND s.reverted_at IS NULL AND s.connected_at IS NULL AND s.expires_at > now()`;
const GAP = `NOT EXISTS (SELECT 1 FROM connect_sends s WHERE s.tg_id = d.tg_id AND ${LIVE})`;

/** Данные для карточки лида: сколько нужно, что внесено, действующая акция, прошлые отправки */
export async function connectInfo(tgId: number, hideDeposit = false) {
  const rq = await requiredFor(tgId);
  const dep = Number((await db.query(`SELECT coalesce(sum(amount),0) AS s FROM events WHERE tg_id = $1 AND type IN ('ftd','dep') AND pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1)`, [tgId])).rows[0].s);
  const offers = (await db.query(`SELECT id, name, discount_pct, days, text FROM connect_offers WHERE active ORDER BY id`)).rows as Offer[];
  const sends = (
    await db.query(
      `SELECT id, offer_name, discount_pct, required, sent_at, expires_at, delivery, connected_at, reverted_at, connected_amount::float AS connected_amount
         FROM connect_sends WHERE tg_id = $1 ORDER BY id DESC LIMIT 5`,
      [tgId],
    )
  ).rows;
  const live = (await db.query(`SELECT max(s.expires_at) AS until FROM connect_sends s WHERE s.tg_id = $1 AND ${LIVE}`, [tgId])).rows[0]?.until ?? null;
  return {
    required: rq.required,
    base: rq.base,
    from: r2(rq.required * TOL),
    offer: rq.offer,
    deposited: hideDeposit ? null : r2(dep),
    offers: offers.map((o) => ({ id: o.id, name: o.name, pct: o.discount_pct, days: o.days, text: o.text, required: r2(rq.base * (1 - o.discount_pct / 100)) })),
    sends,
    liveUntil: live,
    // Депозит уже пришёл, но меньше порога: акцию можно «активировать» задним числом (админ и тимлид)
    hasDeposit: dep > 0,
  };
}

export async function connectRoutes(app: FastifyInstance, h: { need: Need; str: (v: unknown, max: number) => string }): Promise<void> {
  const admin = h.need('admin');
  // Тимлид видит «Подключение» в пределах своей команды: акции, рассылку своим, отправленные и рефералов. Порог меняет только админ
  const lead = h.need('admin', 'teamlead');
  const { str } = h;

  app.get('/connect', { preHandler: lead }, async (req) => {
    const me = (req as any).staff as { id: number; role: string };
    const base = await getMinDeposit();
    const offers = (await db.query(`SELECT id, name, discount_pct, days, text, text_en, active FROM connect_offers ORDER BY id`)).rows;
    const aud = (
      await db.query(
        `SELECT d.owner_id, o.name AS owner_name, count(*)::int AS n,
                count(*) FILTER (WHERE ${GAP})::int AS ready,
                count(*) FILTER (WHERE d.status = 'new')::int AS fresh,
                count(*) FILTER (WHERE d.status = 'registered')::int AS reg
           FROM leads d LEFT JOIN staff o ON o.id = d.owner_id
          WHERE ${NOT_CONNECTED} AND d.bot_started AND NOT d.bot_blocked AND ${teamOf(me)} GROUP BY 1, 2 ORDER BY n DESC`,
      )
    ).rows;
    return {
      minDeposit: base,
      tolerance: Math.round((1 - TOL) * 100),
      from: r2(base * TOL),
      offers: offers.map((o) => ({ ...o, required: r2(base * (1 - o.discount_pct / 100)) })),
      audience: aud,
      defaultText: DEFAULT_OFFER_TEXT,
      defaultTextEn: DEFAULT_OFFER_TEXT_EN,
      canEdit: me.role === 'admin',
    };
  });

  app.put('/connect/settings', { preHandler: admin }, async (req, reply) => {
    const v = Number((req.body as any)?.min_deposit);
    if (!(v >= 1 && v <= 100000)) return reply.code(400).send({ error: 'Сумма от $1 до $100 000' });
    await db.query('UPDATE connect_settings SET min_deposit = $1 WHERE id = 1', [r2(v)]);
    return { ok: true, minDeposit: r2(v), from: r2(v * TOL) };
  });

  const readOffer = (b: Record<string, unknown>) => {
    const name = str(b.name, 60);
    const pct = Math.round(Number(b.discount_pct));
    const days = Math.round(Number(b.days));
    const text = str(b.text, 800);
    const textEn = str(b.text_en, 800);
    if (!name) return { error: 'Назовите акцию' };
    if (!(pct >= 1 && pct <= 95)) return { error: 'Скидка от 1 до 95%' };
    if (!(days >= 1 && days <= 60)) return { error: 'Срок от 1 до 60 дней' };
    if (text.length < 5) return { error: 'Напишите текст пуша' };
    return { name, pct, days, text, textEn };
  };

  app.post('/connect/offers', { preHandler: lead }, async (req, reply) => {
    const o = readOffer((req.body ?? {}) as Record<string, unknown>);
    if ('error' in o) return reply.code(400).send({ error: o.error });
    const r = await db.query(`INSERT INTO connect_offers (name, discount_pct, days, text, text_en) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [o.name, o.pct, o.days, o.text, o.textEn]);
    return { id: r.rows[0].id };
  });

  app.patch<{ Params: { id: string } }>('/connect/offers/:id', { preHandler: lead }, async (req, reply) => {
    const o = readOffer((req.body ?? {}) as Record<string, unknown>);
    if ('error' in o) return reply.code(400).send({ error: o.error });
    const r = await db.query(`UPDATE connect_offers SET name = $2, discount_pct = $3, days = $4, text = $5, text_en = $6 WHERE id = $1 RETURNING id`, [Number(req.params.id), o.name, o.pct, o.days, o.text, o.textEn]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Акция не найдена' });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/connect/offers/:id', { preHandler: lead }, async (req, reply) => {
    const r = await db.query('DELETE FROM connect_offers WHERE id = $1 RETURNING id', [Number(req.params.id)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Акция не найдена' });
    return { ok: true };
  });

  // Отправка акции: одному лиду (tg_id), себе для проверки (test) или всем «не подключившимся» (по желанию одного стримера)
  // Стример предлагает скидку только своим лидам и только по одному, из карточки лида. Тест и массовая рассылка у админа
  app.post<{ Params: { id: string } }>('/connect/offers/:id/send', { preHandler: h.need('admin', 'streamer', 'teamlead') }, async (req, reply) => {
    const me = (req as any).staff as { id: number; role: string; tg_username?: string | null };
    const b = (req.body ?? {}) as Record<string, unknown>;
    // Стример предлагает скидку только из карточки своего лида. Тимлид из карточки и рассылкой, но только своей команде
    const mine = me.role === 'streamer' || me.role === 'teamlead';
    if (me.role === 'streamer' && (b.test === true || b.tg_id === undefined || b.tg_id === null || b.tg_id === '')) return reply.code(403).send({ error: 'Стример предлагает скидку из карточки своего лида' });
    const o = (await db.query(`SELECT id, name, discount_pct, days, text, text_en FROM connect_offers WHERE id = $1 AND active`, [Number(req.params.id)])).rows[0] as Offer | undefined;
    if (!o) return reply.code(404).send({ error: 'Акция не найдена' });

    if (b.test === true) {
      const un = (await db.query('SELECT tg_username FROM staff WHERE id = $1', [me.id])).rows[0]?.tg_username as string | null;
      let lead = un ? (await db.query(`SELECT tg_id FROM leads WHERE lower(username) = lower($1) AND bot_started AND NOT bot_blocked LIMIT 1`, [String(un).replace(/^@/, '')])).rows[0] : null;
      // Telegram в профиле не указан: если в админ составе ровно один админ, это вы
      if (!lead) {
        const adm = (await db.query(`SELECT d.tg_id, lower(coalesce(d.first_name, '')) = lower(s.name) AS same FROM leads d, staff s
            WHERE s.id = $1 AND d.lead_role = 'admin' AND d.bot_started AND NOT d.bot_blocked AND d.removed_at IS NULL`, [me.id])).rows as { tg_id: string; same: boolean }[];
        lead = adm.find((x) => x.same) ?? (adm.length === 1 ? adm[0] : null);
      }
      if (!lead) return reply.code(404).send({ error: 'Не нашёл вас в боте. Впишите свой Telegram в карточке сотрудника (шестерёнка внизу слева) и нажмите «Старт» у бота' });
      // Тест не создаёт акцию лиду: отправляем сообщение напрямую
      const base = await getMinDeposit();
      const required = r2(base * (1 - o.discount_pct / 100));
      const until = new Date(Date.now() + o.days * 86_400_000);
      const t = await loadTarget(lead.tg_id);
      const res = await deliver(String(lead.tg_id), renderText(fillText(pickText(o.text, o.text_en || (o.text === DEFAULT_OFFER_TEXT ? DEFAULT_OFFER_TEXT_EN : ''), t?.lang), { pct: o.discount_pct, required, until }), t), buildKeyboard(OFFER_BUTTONS, t));
      if (!res.ok) return reply.code(422).send({ error: 'Не удалось отправить: ' + res.error });
      return { ok: true, test: true };
    }

    if (b.tg_id !== undefined && b.tg_id !== null && b.tg_id !== '') {
      const tgId = Number(b.tg_id);
      const d = (await db.query(`SELECT d.tg_id, d.bot_started, d.bot_blocked FROM leads d WHERE d.tg_id = $1 AND ${NOT_CONNECTED} AND ($2::int IS NULL OR d.owner_id = $2 OR ($3 AND d.owner_id IN (SELECT id FROM staff WHERE parent_id = $2)))`, [tgId, mine ? me.id : null, me.role === 'teamlead'])).rows[0];
      if (!d) return reply.code(409).send({ error: mine ? 'Лид не найден среди ваших или уже подключён: скидка ему не нужна' : 'Лид уже подключён или не найден: скидка ему не нужна' });
      if (!d.bot_started || d.bot_blocked) return reply.code(409).send({ error: 'Лид не запускал бота или заблокировал его: пуш не дойдёт' });
      const live = (await db.query(`SELECT 1 FROM connect_sends s WHERE s.tg_id = $1 AND ${LIVE} LIMIT 1`, [tgId])).rowCount;
      if (live) return reply.code(409).send({ error: 'У лида уже действует акция. Новую можно дать, когда её срок закончится' });
      const res = await sendOffer(o, String(tgId), me.id);
      if (!res.ok) return reply.code(422).send({ error: 'Не удалось отправить: ' + (res.error ?? 'ошибка Telegram') });
      return { ok: true, total: 1 };
    }

    const owner = b.owner_id ? Number(b.owner_id) : null;
    const rows = (
      await db.query(
        `SELECT d.tg_id FROM leads d WHERE ${NOT_CONNECTED} AND d.bot_started AND NOT d.bot_blocked AND ${GAP} AND ${teamOf(me)}
            AND ($1::int IS NULL OR d.owner_id = $1) ORDER BY d.tg_id`,
        [owner],
      )
    ).rows as { tg_id: string }[];
    // Рассылка идёт в фоне: ответ сразу, ход виден во вкладке «Отправленные»
    void (async () => {
      for (const r of rows) {
        try {
          await sendOffer(o, String(r.tg_id), me.id);
        } catch (e) {
          console.error('Акция «Подключение»: сбой отправки', e);
        }
        await sleep(60);
      }
    })();
    return { ok: true, total: rows.length };
  });

  // Акцию забыли отправить, а лид уже пополнил меньше порога: применяем скидку к уже внесённому и открываем доступ.
  // Только админ и тимлид (своей команде). Нужен постбек депозита и сумма не меньше цены по акции (с запасом 10%)
  app.post<{ Params: { id: string } }>('/connect/offers/:id/activate', { preHandler: h.need('admin', 'teamlead') }, async (req, reply) => {
    const me = (req as any).staff as { id: number; role: string };
    const tgId = Number(((req.body ?? {}) as Record<string, unknown>).tg_id);
    if (!tgId) return reply.code(400).send({ error: 'Не указан лид' });
    const o = (await db.query(`SELECT id, name, discount_pct, days FROM connect_offers WHERE id = $1 AND active`, [Number(req.params.id)])).rows[0] as Offer | undefined;
    if (!o) return reply.code(404).send({ error: 'Акция не найдена' });
    const d = (await db.query(`SELECT d.tg_id FROM leads d WHERE d.tg_id = $1 AND ${NOT_CONNECTED} AND ${teamOf(me)}`, [tgId])).rows[0];
    if (!d) return reply.code(409).send({ error: 'Лид не найден в вашей команде или уже подключён' });
    const ev = (await db.query(`SELECT coalesce(sum(amount), 0)::float AS tot, bool_or(type = 'dep') AS dep, count(*)::int AS n FROM events WHERE tg_id = $1 AND type IN ('ftd','dep') AND pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1)`, [tgId])).rows[0];
    if (!ev.n) return reply.code(409).send({ error: 'Постбека о депозите ещё нет: активировать нечего. Отправьте акцию лиду' });
    const required = r2((await getMinDeposit()) * (1 - o.discount_pct / 100));
    if (Number(ev.tot) < required * TOL) return reply.code(409).send({ error: `Внесено ${usd(ev.tot)}, а по акции «${o.name}» нужно от ${usd(required * TOL)}. Выберите акцию с большей скидкой` });
    // Запись об акции (как отправленной и сразу сработавшей), затем доступ — так же, как при постбеке
    await db.query(
      `INSERT INTO connect_sends (offer_id, offer_name, tg_id, discount_pct, required, expires_at, sent_by, delivery, connected_at, connected_amount)
       VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval, $7, 'manual', now(), $8)`,
      [o.id, o.name, tgId, o.discount_pct, required, String(o.days), me.id, ev.tot],
    );
    await db.query(`UPDATE leads SET status = $2, access = (removed_at IS NULL) WHERE tg_id = $1`, [tgId, ev.dep ? 'active' : 'ftd']);
    await startPromoTerm(tgId, Number(ev.tot));
    await accrueReferral(tgId).catch((e) => console.error('Реферальный бонус: сбой', e));
    await processLead(tgId).catch(() => {}); // пуши по событию, например «Депозит получен, доступ открыт»
    return { ok: true };
  });

  // Удалить акцию у лида: дальше ему нужно внести полную сумму. Если он уже подключился по этой скидке и внёс меньше полной —
  // статус и доступ пересчитываются (доступ закроется). Админ — любую, тимлидер — своей команды
  app.delete<{ Params: { id: string } }>('/connect/sends/:id', { preHandler: lead }, async (req, reply) => {
    const me = (req as any).staff as { id: number; role: string };
    const s = (
      await db.query(
        `SELECT s.id, s.tg_id, s.offer_name, s.discount_pct, s.connected_at FROM connect_sends s LEFT JOIN leads d ON d.tg_id = s.tg_id
          WHERE s.id = $1 AND ${teamOf(me)}`,
        [Number(req.params.id)],
      )
    ).rows[0];
    if (!s) return reply.code(404).send({ error: 'Акция не найдена или это лид не вашей команды' });
    await db.query('DELETE FROM connect_sends WHERE id = $1', [s.id]);
    const tgId = Number(s.tg_id);
    await leadLog(tgId, 'access', `Акция «${s.offer_name}» (−${s.discount_pct}%) удалена${s.connected_at ? ': подключение по скидке отменено, нужна полная сумма' : ''}`, me.id);
    let access: boolean | null = null;
    if (s.connected_at) {
      const { recalcLeadAccess } = await import('./office.js');
      await recalcLeadAccess(tgId);
      access = Boolean((await db.query('SELECT access FROM leads WHERE tg_id = $1', [tgId])).rows[0]?.access);
    }
    return { ok: true, connected: Boolean(s.connected_at), access };
  });

  app.get('/connect/sends', { preHandler: lead }, async (req) => {
    const me = (req as any).staff as { id: number; role: string };
    const r = await db.query(
      `SELECT s.id, s.tg_id, s.offer_name, s.discount_pct, s.required::float AS required, s.sent_at, s.expires_at, s.delivery, s.error,
              s.connected_at, s.reverted_at, s.connected_amount::float AS connected_amount, d.access_until, d.access_ended_at,
              coalesce(nullif(d.first_name,''), nullif(d.username,''), s.tg_id::text) AS lead_name, d.username, st.name AS by_name
         FROM connect_sends s LEFT JOIN leads d ON d.tg_id = s.tg_id LEFT JOIN staff st ON st.id = s.sent_by
        WHERE ${teamOf(me)}
        ORDER BY s.id DESC LIMIT 300`,
    );
    return r.rows.map((x) => ({ ...x, state: x.delivery === 'failed' ? 'failed' : x.delivery === 'queued' ? 'queued' : x.reverted_at ? 'reverted' : x.connected_at ? 'connected' : new Date(x.expires_at) < new Date() ? 'expired' : 'pending' }));
  });
}
