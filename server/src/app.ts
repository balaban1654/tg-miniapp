import { fraudCheck } from './fraud.js';
import { referralAppRoutes } from './referral.js';
import { pointsRoutes, pointsOpen, dailyOf, lessonReg, reviewBonus, LESSON_TOK } from './points.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { db, attachLead } from './db.js';
import { bot, giveMenu } from './bot.js';
import { InputFile } from 'grammy';
import { config } from './config.js';
import { loadDepConfig, leadTierState } from './depbonus.js';
import { requiredFor } from './connect.js';
import { parseReviewPhoto, cleanReviewText, cleanRating } from './reviews.js';
import { mediaTeamOf } from './mediaTeams.js';
import { widgetKeyFor, widgetAllowed, loaderCode } from './widget.js';
import { GROUPS, poolWhere, drawState, sendClaim, CLAIM_SEC } from './giveaway.js';

export interface TgUser {
  id: number;
  first_name?: string;
  username?: string;
  language_code?: string;
}

/** Проверка подписи initData по правилам Telegram Mini Apps. */
export function verifyInitData(initData: string, botToken: string, maxAgeSec = 86400): TgUser | null {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = createHmac('sha256', secret).update(check).digest();
  const given = Buffer.from(hash, 'hex');
  if (given.length !== calc.length || !timingSafeEqual(given, calc)) return null;
  const age = Date.now() / 1000 - Number(params.get('auth_date') ?? 0);
  if (!(age >= 0 || age > -60) || age > maxAgeSec) return null;
  try {
    const u = JSON.parse(params.get('user') ?? '');
    return Number.isSafeInteger(u?.id) ? u : null;
  } catch {
    return null;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    tg?: TgUser;
  }
}

/** Добавляет click_id (Telegram ID клиента) к партнёрской ссылке. */
export function withClickId(url: string, tgId: number | string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return null;
    u.searchParams.set('click_id', String(tgId));
    return u.toString();
  } catch {
    return null;
  }
}

export const LESSONS = [
  {
    id: 1,
    title: 'Вход на 0:45',
    sub: 'настроим терминал и зайдём по сигналу',
    steps: [
      'Откройте терминал и выберите актив из сигнала.',
      'Выставьте время экспирации так же, как в сигнале.',
      'Сумма сделки: не больше 1–2% от вашего депозита. Это правило важнее любого сигнала.',
      'Дождитесь, когда таймер свечи покажет 0:45, и нажмите «Вверх» или «Вниз», как в сигнале.',
      'Когда сделка закроется, вернитесь в приложение и отметьте результат в разделе «Мои сделки».',
    ],
  },
  {
    id: 2,
    title: 'Перекрытие',
    sub: 'что делать, если сделка ушла в минус',
    steps: [
      'Минус в серии сделок бывает у всех. Это обычная часть торговли.',
      'Чтобы перекрыть минус, повторно зайдите на 0:15 и увеличьте сумму в 2 раза: выплата 92% от удвоенной ставки покроет прошлый минус.',
      'Перекрывайте минус только один раз подряд: если и вторая сделка в минус, потери вырастут вдвое. Не «отыгрывайтесь» дальше.',
      'После двух минусов подряд сделайте перерыв и заранее решите дневной лимит потерь.',
    ],
  },
  {
    id: 3,
    title: 'Возврат',
    sub: 'цена закрылась на уровне входа',
    steps: [
      'Если цена закрытия равна цене входа, сделка закрывается без результата, а сумма ставки возвращается на баланс в полном объёме.',
      'Чтобы получить возврат, свеча должна вернуться к точке входа и ненадолго остановиться на ней.',
      'После возврата можно зайти ещё раз на ту же сумму (на 0:15), не увеличивая её. В приложении такую сделку без результата пропустите или отметьте «Не входил».',
    ],
  },
];


/** Название канала и число подписчиков берём из Telegram по ссылке. Кэш на 5 минут (сменили название: в Mini App через 5 минут или сразу по «Обновить из Telegram» в кабинете) */
const tgInfoCache = new Map<string, { until: number; title: string | null; members: number | null }>();
async function tgInfo(handle: string): Promise<{ title: string | null; members: number | null }> {
  const hit = tgInfoCache.get(handle);
  if (hit && hit.until > Date.now()) return hit;
  let title: string | null = null;
  let members: number | null = null;
  if (!config.disableBot) {
    try {
      const chat = await bot.api.getChat('@' + handle);
      title = 'title' in chat ? (chat.title ?? null) : null;
      members = await bot.api.getChatMemberCount('@' + handle);
    } catch {
      /* бот не видит чат: оставим то, что успели получить */
    }
  }
  const out = { until: Date.now() + (title && members !== null ? 300_000 : 120_000), title, members };
  tgInfoCache.set(handle, out);
  return out;
}

const photoCache = new Map<string, { until: number; data: Buffer | null; type: string; ver?: string }>();
// Версия аватарки для адреса картинки: меняется вместе с самой картинкой, поэтому Telegram у клиента не держит старую
function photoVer(id: number, handle: string): string {
  const hit = photoCache.get(`${id}:${handle}`);
  // Кэш устарел: новый адрес, чтобы Mini App не показывала старую картинку из своего кэша
  return hit && hit.until > Date.now() && hit.ver ? hit.ver : 't' + Math.floor(Date.now() / 300_000);
}
/** «Обновить из Telegram» в кабинете: сбросить кэш названий, подписчиков и аватарок */
export function clearTgCaches(): void {
  tgInfoCache.clear();
  photoCache.clear();
}
/** «Обновить из Telegram» для основного канала: свежие название и подписчики прямо сейчас (кэш сброшен) */
export async function freshChannelInfo(url: string): Promise<{ handle: string | null; title: string | null; members: number | null }> {
  const handle = tgHandle(url);
  if (!handle) return { handle: null, title: null, members: null };
  const i = await tgInfo(handle);
  return { handle, title: i.title, members: i.members };
}
/** Фото профиля, если бот его не видит (личные аккаунты): берём картинку со страницы t.me/имя */
/** Фото по @имени: сначала через бота (каналы, боты, публичные чаты), иначе со страницы t.me/имя (там фото людей, если не скрыто). Кеш 30 минут */
async function photoByHandle(handle: string): Promise<{ data: Buffer | null; type: string; ver?: string }> {
  const key = 'h:' + handle.toLowerCase();
  let hit = photoCache.get(key);
  if (hit && hit.until > Date.now()) return hit;
  hit = { until: Date.now() + 30 * 60_000, data: null, type: 'image/jpeg' };
  try {
    if (!config.disableBot) {
      const chat = await bot.api.getChat('@' + handle).catch(() => null);
      const fid = chat && 'photo' in chat ? chat.photo?.small_file_id : undefined;
      if (fid) {
        const f = await bot.api.getFile(fid);
        const resp = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${f.file_path}`);
        if (resp.ok) {
          hit.data = Buffer.from(await resp.arrayBuffer());
          if (f.file_path?.endsWith('.png')) hit.type = 'image/png';
        }
      }
    }
    if (!hit.data) {
      const s = await scrapeTgPhoto(handle);
      if (s) { hit.data = s.data; hit.type = s.type; }
    }
  } catch {
    /* нет фото — останется буква */
  }
  if (hit.data) hit.ver = createHash('md5').update(hit.data).digest('hex').slice(0, 10);
  photoCache.set(key, hit);
  return hit;
}
async function scrapeTgPhoto(handle: string): Promise<{ data: Buffer; type: string } | null> {
  const page = await fetch(`https://t.me/${handle}`, { signal: AbortSignal.timeout(5000) });
  if (!page.ok) return null;
  const m = /<meta[^>]+property="og:image"[^>]+content="([^"]+)"/.exec(await page.text());
  if (!m) return null;
  const u = new URL(m[1].replaceAll('&amp;', '&'));
  if (u.protocol !== 'https:' || !/(^|\.)(telegram\.org|telesco\.pe|t\.me)$/.test(u.hostname) || u.pathname.includes('/img/t_logo')) return null;
  const img = await fetch(u, { signal: AbortSignal.timeout(5000) });
  if (!img.ok) return null;
  const type = img.headers.get('content-type') ?? '';
  if (!type.startsWith('image/')) return null;
  return { data: Buffer.from(await img.arrayBuffer()), type };
}
/** @имя из ссылки https://t.me/имя. Приватные приглашения (+...) и ссылки на посты не подходят */
function tgHandle(url: string): string | null {
  const m = /^https:\/\/t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/.exec(url);
  return m ? m[1] : null;
}

/** Кто сейчас с открытым Mini App (по отметкам /ping за последние 70 секунд) */
const appOnline = new Map<number, { at: number; staff: boolean }>();
export function onlineNow(): { total: number; staff: number; ids: { id: number; at: number }[] } {
  const edge = Date.now() - 70_000;
  let total = 0, staff = 0;
  const ids: { id: number; at: number }[] = [];
  for (const [id, v] of appOnline) {
    if (v.at < edge) { appOnline.delete(id); continue; }
    total++;
    if (v.staff) staff++;
    ids.push({ id, at: v.at });
  }
  return { total, staff, ids };
}

export async function appRoutes(app: FastifyInstance): Promise<void> {
  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const h = String(req.headers.authorization ?? '');
    const initData = h.startsWith('tma ') ? h.slice(4) : '';
    const user = initData ? verifyInitData(initData, config.botToken) : null;
    if (!user) return reply.code(401).send({ error: 'Откройте приложение из Telegram' });
    req.tg = user;
    // Если человек открыл приложение, не нажимая /start, всё равно заводим лида.
    // Ссылка вида t.me/<бот>?startapp=s_<ссылка> открывает приложение сразу, метка ссылки приходит в start_param:
    // по ней закрепляем лида за ссылкой (только пока ссылки у него нет, чтобы не трогать базу на каждом запросе)
    const sp = /^[sb]_([a-zA-Z0-9_-]{1,64})$/.exec(new URLSearchParams(initData).get('start_param') ?? '')?.[1] ?? null;
    let appSlug: string | null = null;
    if (sp) {
      const cur = (await db.query('SELECT link_id FROM leads WHERE tg_id = $1', [user.id])).rows[0];
      if (!cur || cur.link_id == null) appSlug = sp;
    }
    await attachLead(user.id, user.username, user.first_name, appSlug, null, null, appSlug ? 'applink' : 'app', req.ip);
    if (appSlug) void giveMenu(user.id);
    // Заблокированный админом лид в Mini App не попадает: показываем причину и поддержку
    const ban = (await db.query('SELECT ban_reason, ban_full FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL', [user.id])).rows[0];
    if (ban) return reply.code(403).send({ error: 'Доступ заблокирован', banned: true, reason: ban.ban_reason ?? null, full: !!ban.ban_full, botUsername: ban.ban_full ? null : config.botUsername });
    // Часовой пояс устройства клиента: по нему показываем время сигналов в пушах
    const tzHeader = String(req.headers['x-tz'] ?? '');
    if (tzHeader && tzHeader.length < 60) {
      try {
        new Intl.DateTimeFormat('ru-RU', { timeZone: tzHeader });
        await db.query('UPDATE leads SET tz = $2 WHERE tg_id = $1 AND tz IS DISTINCT FROM $2', [user.id, tzHeader]);
      } catch {
        /* неизвестный пояс, игнорируем */
      }
    }
    await db.query(`UPDATE leads SET last_seen_at = now() WHERE tg_id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '10 minutes')`, [user.id]);
    // Админ смотрит приложение глазами другого пользователя (заголовок X-View-As): только просмотр, менять ничего нельзя
    const asId = Number(req.headers['x-view-as'] ?? 0);
    if (asId && !req.url.includes('/view-as/')) {
      const adm = (await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND lead_role = 'admin'`, [user.id])).rowCount;
      if (!adm) return reply.code(403).send({ error: 'Просмотр доступен только админу' });
      if (req.method !== 'GET') {
        if (req.url.endsWith('/ping')) return reply.send({ ok: true });
        return reply.code(403).send({ error: 'Режим просмотра: менять ничего нельзя', viewOnly: true });
      }
      const v = (await db.query('SELECT tg_id, username, first_name FROM leads WHERE tg_id = $1', [asId])).rows[0];
      if (!v) return reply.code(404).send({ error: 'Пользователь не найден' });
      req.tg = { id: Number(v.tg_id), username: v.username ?? undefined, first_name: v.first_name ?? '' } as TgUser;
    }
  };

  // Случайный пользователь для просмотра (только админ): обычный лид, не удалён, нажимал «Старт»
  app.get<{ Querystring: { not?: string } }>('/view-as/random', { preHandler: auth }, async (req, reply) => {
    const adm = (await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND lead_role = 'admin'`, [req.tg!.id])).rowCount;
    if (!adm) return reply.code(403).send({ error: 'Только для админа' });
    const r = (await db.query(
      `SELECT tg_id::text AS id, first_name, username, coalesce(status_before_block, status) AS status, access FROM leads
        WHERE coalesce(lead_role, 'lead') = 'lead' AND removed_at IS NULL AND bot_started AND tg_id <> $1 ORDER BY random() LIMIT 1`,
      [Number(req.query.not) || 0])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Пользователей пока нет' });
    return r;
  });

  // Онлайн: Mini App открыт на экране (отметка раз в 30 с). Храним в памяти: tg_id → время и сотрудник ли это
  await referralAppRoutes(app, auth);
  await pointsRoutes(app, auth);

  // ---- Демонстрация новой воронки: админ, стримеры и аналитики проходят её один раз, регистрация и пополнение «приходят» через 5 секунд ----
  // Демонстрация для сотрудников (один раз): у клиентов воронка работает по-настоящему. Выключить — пустой массив
  const DEMO_ROLES: string[] = ['admin', 'streamer', 'analyst'];
  const DEMO_WAIT_MS = 5000;
  type FunnelDemo = { stage: 'new' | 'wait' | 'trial' | 'done3' | 'depwait'; used: number; region?: string; due?: string };
  /** Текущее состояние демонстрации или null (не положена, уже пройдена). Просроченное ожидание сразу переводит дальше */
  async function funnelDemoOf(tgId: number): Promise<(FunnelDemo & { lesson1: boolean; finished?: boolean }) | null> {
    const l = (await db.query('SELECT lead_role, funnel_demo, funnel_demo_done_at FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    if (!l || !DEMO_ROLES.includes(l.lead_role) || l.funnel_demo_done_at) return null;
    let st: FunnelDemo = l.funnel_demo ?? { stage: 'new', used: 0 };
    const due = st.due ? Date.parse(st.due) : 0;
    if (st.stage === 'wait' && due && Date.now() >= due) { st = { stage: 'trial', used: 0, region: st.region }; await db.query('UPDATE leads SET funnel_demo = $2 WHERE tg_id = $1', [tgId, st]); }
    if (st.stage === 'depwait' && due && Date.now() >= due) {
      // «Пополнение пришло» — демонстрация закончена, дальше обычное приложение
      await db.query('UPDATE leads SET funnel_demo_done_at = now() WHERE tg_id = $1', [tgId]);
      return null;
    }
    const lesson1 = Boolean((await db.query('SELECT 1 FROM lesson_progress WHERE tg_id = $1 AND lesson = 1', [tgId])).rowCount);
    return { ...st, lesson1 };
  }
  // ---- Новая воронка у настоящих клиентов (без доступа): этап считается из статуса, выбора региона и учебных сигналов ----
  const TRIAL_MAX = 3;
  async function funnelOf(tgId: number): Promise<{ stage: 'new' | 'wait' | 'trial' | 'done3'; used: number; region: string | null } | null> {
    // Статус как на экране: у заблокировавшего и вернувшегося в бота — статус до блокировки
    const l = (await db.query(`SELECT coalesce(status_before_block, status) AS status, access, is_tester, lead_role, region, funnel_reg_at, banned_at FROM leads WHERE tg_id = $1`, [tgId])).rows[0];
    if (!l || l.banned_at || !['lead', 'test'].includes(l.lead_role ?? 'lead')) return null;
    if (l.access || (l.is_tester && l.lead_role !== 'test')) return null;
    if (l.status === 'registered') {
      const used = Number((await db.query(
        `SELECT count(*)::int AS n FROM signals s WHERE s.requested_by = $1 AND s.trial
            AND NOT EXISTS (SELECT 1 FROM signal_steps t WHERE t.signal_id = s.id AND t.tg_id = $1 AND t.result = 'skip')`, [tgId])).rows[0].n);
      return { stage: used >= TRIAL_MAX ? 'done3' : 'trial', used: Math.min(used, TRIAL_MAX), region: l.region };
    }
    if (l.status !== 'new') return null;
    // Выбрал регион и ушёл регистрироваться: трое суток показываем «Ожидаем регистрацию»
    const wait = l.funnel_reg_at && Date.now() - new Date(l.funnel_reg_at).getTime() < 3 * 86400_000;
    return { stage: wait ? 'wait' : 'new', used: 0, region: l.region };
  }
  app.post<{ Body: { action?: string; region?: string } }>('/funnel', { preHandler: auth }, async (req, reply) => {
    const a = String(req.body?.action ?? '');
    if (a === 'region') {
      const region = String(req.body?.region ?? '');
      if (!['ru', 'ww'].includes(region)) return reply.code(400).send({ error: 'Неверный регион' });
      await db.query(`UPDATE leads SET region = $2, funnel_reg_at = now() WHERE tg_id = $1 AND status = 'new'`, [req.tg!.id, region]);
    } else if (a === 'back') await db.query('UPDATE leads SET funnel_reg_at = NULL WHERE tg_id = $1', [req.tg!.id]);
    else return reply.code(400).send({ error: 'Неизвестное действие' });
    return { ok: true, funnel: await funnelOf(req.tg!.id) };
  });

  app.post<{ Body: { action?: string; region?: string } }>('/funnel-demo', { preHandler: auth }, async (req, reply) => {
    const cur = await funnelDemoOf(req.tg!.id);
    if (!cur) return reply.code(409).send({ error: 'Демонстрация уже пройдена' });
    const a = String(req.body?.action ?? '');
    const due = () => new Date(Date.now() + DEMO_WAIT_MS).toISOString();
    let next: FunnelDemo | null = null;
    if (a === 'region' && cur.stage === 'new') next = { stage: 'wait', used: 0, region: req.body?.region === 'ru' ? 'ru' : 'ww', due: due() };
    else if (a === 'back' && cur.stage === 'wait') next = { stage: 'new', used: 0 };
    else if (a === 'used' && cur.stage === 'trial') { const used = Math.min(3, cur.used + 1); next = { stage: used >= 3 ? 'done3' : 'trial', used, region: cur.region }; }
    else if (a === 'deposit' && cur.stage === 'done3') next = { stage: 'depwait', used: 3, region: cur.region, due: due() };
    else if (a === 'exit') { await db.query('UPDATE leads SET funnel_demo_done_at = now() WHERE tg_id = $1', [req.tg!.id]); return { ok: true, demo: null }; }
    if (!next) return reply.code(400).send({ error: 'Сейчас это действие недоступно' });
    await db.query('UPDATE leads SET funnel_demo = $2 WHERE tg_id = $1', [req.tg!.id, next]);
    return { ok: true, demo: await funnelDemoOf(req.tg!.id) };
  });

  app.post('/ping', { preHandler: auth }, async (req) => {
    const r = (await db.query(`SELECT coalesce(lead_role, 'lead') NOT IN ('lead','test') AS staff FROM leads WHERE tg_id = $1`, [req.tg!.id])).rows[0];
    appOnline.set(req.tg!.id, { at: Date.now(), staff: Boolean(r?.staff) });
    return { ok: true };
  });

  app.get('/me', { preHandler: auth }, async (req) => {
    const u = req.tg!;
    const r = await db.query(
      `SELECT coalesce(d.status_before_block, d.status) AS status, d.access, d.access_until, d.access_ended_at, d.is_tester, d.lead_role, d.region, d.lang, d.theme, d.created_at, d.trader_id, d.profile_tour_at, d.tour_replay_at, d.profile_hint_at, d.welcome_at, o.name AS manager,
              o.po_promo, o.po_promo_note, o.po_link, o.po_link_ru, o.tg_username AS manager_tg, o.tg_link AS manager_link, d.owner_id, o.live_channel AS manager_channel
         FROM leads d LEFT JOIN staff o ON o.id = d.owner_id WHERE d.tg_id = $1`,
      [u.id],
    );
    const l = r.rows[0];
    // Внесено — по основному Pocket ID (старый аккаунт не в счёт)
    const dep = await db.query(`SELECT coalesce(sum(amount), 0) AS s, count(*)::int AS c FROM events WHERE tg_id = $1 AND type IN ('ftd','dep') AND pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1)`, [u.id]);
    const rq = await requiredFor(u.id);
    const st = await db.query(
      `SELECT count(*) FILTER (WHERE result IS NOT NULL AND result <> 'skip')::int AS deals,
              count(*) FILTER (WHERE result = 'win')::int AS wins,
              count(*) FILTER (WHERE result = 'loss')::int AS losses
         FROM deals WHERE tg_id = $1`,
      [u.id],
    );
    const s = st.rows[0];
    // Статус клиента в профиле: градация по сумме всех его депозитов (Бронза, Серебро, Золото, Диамант)
    let tier: { name: string; idx: number } | null = null;
    if (!l.lead_role || l.lead_role === 'lead' || l.lead_role === 'test') {
      const ts = await leadTierState(u.id, await loadDepConfig());
      tier = ts.reached ? { name: ts.tiers[ts.reached - 1].name, idx: ts.reached } : null;
    }
    const guess = ['ru', 'be', 'kk', 'ky', 'uz', 'tg', 'hy', 'az', 'uk'].includes(u.language_code ?? '') ? 'ru' : 'ww';
    return {
      now: new Date().toISOString(),
      tgId: u.id,
      name: u.first_name || u.username || 'Клиент',
      username: u.username ?? null,
      since: l.created_at,
      status: l.status,
      access: Boolean(l.access || (l.is_tester && l.lead_role !== 'test')), // сотрудник с доступом: как у клиента; тест открывает доступ депозитом, как обычный лид
      isTester: Boolean(l.is_tester),
      leadRole: l.lead_role || 'lead',
      lang: l.lang ?? null,
      profileTour: !!l.profile_tour_at,
      profileHint: !!l.profile_hint_at,
      // Праздничное окно «Вы в команде» — один раз, когда клиент получил доступ пополнением
      welcome: Boolean(l.access && !l.welcome_at && ['lead', 'test'].includes(l.lead_role || 'lead')),
      // Демонстрация новой воронки (админ и стримеры, один раз). В «смотреть как» тут обычный лид — её нет
      funnelDemo: await funnelDemoOf(u.id),
      // Новая воронка у клиента без доступа: new | wait | trial | done3 (null — доступ открыт или сотрудник)
      funnel: await funnelOf(u.id),
      // Админ может один раз заново посмотреть подсказки профиля
      tourReplay: l.lead_role === 'admin' && !l.tour_replay_at,
      theme: l.theme ?? null,
      tier,
      pocketId: l.trader_id,
      points: await pointsOpen(),
      // Подарок за каждый день: день серии и забрал ли сегодня (null — подарков нет)
      daily: await dailyOf(u.id),
      widget: await widgetAllowed(u.id),
      manager: l.manager,
      managerTg: l.manager_tg ?? null,
      managerLink: l.manager_link ?? (l.manager_tg ? 'https://t.me/' + l.manager_tg : null),
      // Фото трейдера из Telegram (по его @нику); если фото скрыто — в профиле остаётся буква
      managerPhoto: l.manager_tg && l.owner_id ? `/api/app/trader/${l.owner_id}/photo` : null,
      // Канал трейдера (из карточки сотрудника): кнопка «Канал» в профиле. Только публичный @канал — по числовому ID ссылку не построить
      managerChannel: /^@[A-Za-z0-9_]{4,}$/.test(String(l.manager_channel ?? '').trim()) ? 'https://t.me/' + String(l.manager_channel).trim().slice(1) : null,
      deposited: Number(dep.rows[0].s),
      depositCount: dep.rows[0].c,
      minDeposit: rq.required,
      // Доступ по акции — на месяц: до какого числа; accessEnded — месяц закончился, полная сумма не набрана
      accessUntil: l.access && l.access_until ? l.access_until : null,
      accessEnded: Boolean(!l.access && l.access_ended_at),
      offer: rq.offer ? { pct: rq.offer.pct, until: rq.offer.until } : null,
      promo: l.po_promo,
      promoNote: l.po_promo_note,
      region: l.region,
      regionGuess: guess,
      registerUrl: {
        ru: withClickId(l.po_link_ru || config.defaultPoLinkRu || l.po_link || config.defaultPoLink, u.id),
        ww: withClickId(l.po_link || config.defaultPoLink || l.po_link_ru || config.defaultPoLinkRu, u.id),
      },
      botUsername: config.botUsername,
      stats: { deals: s.deals, wins: s.wins, losses: s.losses, rate: s.deals ? Math.round((s.wins / s.deals) * 100) : null },
    };
  });

  // Язык клиента из Mini App: пуши и бот дальше пишут ему на этом языке
  // Тема Mini App: сохраняется на сервере, чтобы была одинаковой на всех устройствах клиента
  app.post('/theme', { preHandler: auth }, async (req, reply) => {
    const theme = (req.body as any)?.theme;
    if (theme !== 'light' && theme !== 'dark') return reply.code(400).send({ error: 'Неизвестная тема' });
    await db.query('UPDATE leads SET theme = $2 WHERE tg_id = $1', [req.tg!.id, theme]);
    return { ok: true };
  });

  // Виджет для Pocket Option: загрузчик с личным ключом (клиенту с доступом и сотрудникам)
  app.get('/widget', { preHandler: auth }, async (req) => {
    const key = await widgetKeyFor(req.tg!.id);
    return key ? { ok: true, loader: loaderCode(key) } : { ok: false };
  });

  app.post('/lang', { preHandler: auth }, async (req, reply) => {
    const lang = (req.body as any)?.lang;
    if (lang !== 'ru' && lang !== 'en') return reply.code(400).send({ error: 'Неизвестный язык' });
    await db.query('UPDATE leads SET lang = $2 WHERE tg_id = $1', [req.tg!.id, lang]);
    return { ok: true };
  });

  // Подсказки в профиле просмотрены (нажал «Далее» или «Пропустить»): больше не показываем
  app.post('/welcome', { preHandler: auth }, async (req) => {
    await db.query('UPDATE leads SET welcome_at = coalesce(welcome_at, now()) WHERE tg_id = $1', [req.tg!.id]);
    return { ok: true };
  });
  app.post('/profile-hint', { preHandler: auth }, async (req) => {
    await db.query('UPDATE leads SET profile_hint_at = coalesce(profile_hint_at, now()) WHERE tg_id = $1', [req.tg!.id]);
    return { ok: true };
  });
  app.post('/profile-tour', { preHandler: auth }, async (req) => {
    await db.query('UPDATE leads SET profile_tour_at = coalesce(profile_tour_at, now()) WHERE tg_id = $1', [req.tg!.id]);
    return { ok: true };
  });
  // Админ: «Показать подсказки ещё раз» — один раз, потом кнопка пропадает
  app.post('/profile-tour/replay', { preHandler: auth }, async (req, reply) => {
    const r = await db.query(`UPDATE leads SET tour_replay_at = now() WHERE tg_id = $1 AND lead_role = 'admin' AND tour_replay_at IS NULL RETURNING tg_id`, [req.tg!.id]);
    if (!r.rowCount) return reply.code(409).send({ error: 'Уже показывали' });
    return { ok: true };
  });
  app.post('/region', { preHandler: auth }, async (req, reply) => {
    const region = String((req.body as any)?.region ?? '');
    if (!['ru', 'ww'].includes(region)) return reply.code(400).send({ error: 'Неверный регион' });
    await db.query('UPDATE leads SET region = $2 WHERE tg_id = $1', [req.tg!.id, region]);
    return { ok: true };
  });

  // Период для сделок: from/to (даты YYYY-MM-DD в часовом поясе клиента), all=1 или старое period=7|30|all
  const dealRange = async (q: { period?: string; from?: string; to?: string; all?: string; tz?: string }) => {
    const okD = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
    let tz = 'UTC';
    if (q.tz && /^[A-Za-z0-9_\/+-]{1,40}$/.test(q.tz) && (await db.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [q.tz])).rowCount) tz = q.tz;
    const from = okD(q.from), to = okD(q.to);
    const all = q.all === '1' || q.period === 'all';
    const dayExpr = `(created_at AT TIME ZONE $2)::date`;
    // условие и параметры после $1 (tg_id): $2 = пояс, $3 = с, $4 = по
    if (all) return { tz, sql: 'TRUE', args: [tz], all: true, custom: true };
    if (from && to && from <= to) return { tz, sql: `${dayExpr} BETWEEN $3::date AND $4::date`, args: [tz, from, to], all: false, custom: true };
    const days = q.period === '30' ? 30 : 7;
    return { tz, sql: `created_at > now() - interval '${days} days'`, args: [tz], all: false, custom: false };
  };

  app.get<{ Querystring: { period?: string; from?: string; to?: string; all?: string; tz?: string } }>('/deals', { preHandler: auth }, async (req) => {
    const r = await dealRange(req.query);
    const rows = (
      await db.query(
        `SELECT id, pair, direction, expiry_min, coalesce((SELECT s.expiry_sec FROM signals s WHERE s.id = deals.signal_id), expiry_min * 60) AS expiry_sec, result, created_at FROM deals
          WHERE tg_id = $1 AND $2::text IS NOT NULL AND ${r.sql} ORDER BY id DESC LIMIT 200`,
        [req.tg!.id, ...r.args],
      )
    ).rows;
    const by = await db.query(
      `SELECT to_char((created_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS day,
              count(*) FILTER (WHERE result = 'win')::int AS wins,
              count(*) FILTER (WHERE result = 'loss')::int AS losses
         FROM deals WHERE tg_id = $1 AND ${r.sql} GROUP BY 1 ORDER BY 1`,
      [req.tg!.id, ...r.args],
    );
    // Плюсы по шагам: 0 = вход, 1.. = перекрытия; период тот же, что у списка
    const st = await db.query(
      `SELECT step, count(*)::int AS c FROM deals
        WHERE tg_id = $1 AND $2::text IS NOT NULL AND result = 'win' AND step IS NOT NULL AND ${r.sql} GROUP BY step`,
      [req.tg!.id, ...r.args],
    );
    const maxEv = Number((await db.query('SELECT max_events FROM signal_settings WHERE id = 1')).rows[0]?.max_events) || 4;
    const winSteps = Array.from({ length: maxEv }, (_, i) => Number(st.rows.find((r) => r.step === i)?.c || 0));
    return {
      deals: rows,
      winSteps,
      wins: rows.filter((x) => x.result === 'win').length,
      losses: rows.filter((x) => x.result === 'loss').length,
      total: rows.filter((x) => x.result && x.result !== 'skip').length,
      byDay: by.rows,
      tz: r.tz,
      all: r.all,
    };
  });

  // Перенос из старого бота: клиент вводит свой Pocket ID из загруженного списка. Доступ откроется не сразу, а после постбека с пополнением (от $10)
  // Перенос из старого бота закончен: Pocket ID вручную больше не вводится, он приходит постбеком при регистрации
  app.post('/legacy/claim', { preHandler: auth }, async (_req, reply) =>
    reply.code(410).send({ error: 'Pocket ID добавляется автоматически после регистрации по ссылке' }));

  // Очистка истории сделок: за выбранный период (from/to) или за всё время (all=1, либо без параметров). Статистика клиента пересчитывается
  app.delete<{ Querystring: { from?: string; to?: string; all?: string; tz?: string } }>('/deals', { preHandler: auth }, async (req, reply) => {
    const hasRange = Boolean(req.query.from || req.query.to);
    if (!hasRange) {
      const r = await db.query('DELETE FROM deals WHERE tg_id = $1', [req.tg!.id]);
      return { ok: true, removed: r.rowCount };
    }
    const r0 = await dealRange(req.query);
    if (!r0.custom || r0.all) return reply.code(400).send({ error: 'Неверный период' });
    const r = await db.query(`DELETE FROM deals WHERE tg_id = $1 AND $2::text IS NOT NULL AND ${r0.sql}`, [req.tg!.id, ...r0.args]);
    return { ok: true, removed: r.rowCount };
  });

  app.post<{ Params: { id: string } }>('/deals/:id/result', { preHandler: auth }, async (req, reply) => {
    const result = String((req.body as any)?.result ?? '');
    if (!['win', 'loss', 'skip'].includes(result)) return reply.code(400).send({ error: 'Неверный результат' });
    const r = await db.query('UPDATE deals SET result = $3 WHERE id = $1 AND tg_id = $2 AND result IS NULL RETURNING id', [
      Number(req.params.id),
      req.tg!.id,
      result,
    ]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Сделка не найдена или уже отмечена' });
    return { ok: true };
  });

  // Ссылка кнопки «Попробовать демо» в Тренажёре (админ задаёт в кабинете, «Медиа»). Пусто: кнопки нет
  // Ссылка «Попробовать демо» общая для всех, но с меткой click_id = Telegram ID: если клиент зарегистрируется через демо,
  // постбек найдёт его в боте (владелец остаётся тот, что был; без владельца — по настройкам органики)
  app.get('/trainer/demo', { preHandler: auth }, async (req) => {
    const r = (await db.query(`SELECT value FROM app_settings WHERE key = 'demo_url'`)).rows[0];
    return { url: r?.value ? withClickId(r.value, req.tg!.id) ?? r.value : null };
  });
  app.get('/trainer', { preHandler: auth }, async (req) => {
    const done = new Map<number, number>((await db.query('SELECT lesson, tokens FROM lesson_progress WHERE tg_id = $1', [req.tg!.id])).rows.map((x) => [x.lesson, x.tokens]));
    const reg = await lessonReg(req.tg!.id);
    // paid — токены начислены; wait — урок пройден, токены придут после регистрации
    return LESSONS.map((l) => { const t = (done.get(l.id) ?? 0) > 0; return { ...l, done: done.has(l.id), tok: LESSON_TOK, reg, paid: t && reg, wait: t && !reg }; });
  });

  app.post<{ Params: { id: string } }>('/trainer/:id/done', { preHandler: auth }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!LESSONS.some((l) => l.id === id)) return reply.code(404).send({ error: 'Урок не найден' });
    // Токены — один раз за урок: повторное прохождение начисляет, только если за него ещё не платили (прошёл до 25.12)
    const r = await db.query(
      `INSERT INTO lesson_progress (tg_id, lesson, tokens, tok_at) VALUES ($1,$2,$3,now())
       ON CONFLICT (tg_id, lesson) DO UPDATE SET tokens = excluded.tokens, tok_at = now() WHERE lesson_progress.tokens = 0`, [req.tg!.id, id, LESSON_TOK]);
    return { ok: true, tokens: r.rowCount ? LESSON_TOK : 0, wait: !(await lessonReg(req.tg!.id)) };
  });

  // Активные сигналы клиента. Общий (от аналитика) работает так же, как сигнал по запросу: свёрнутая карточка, полный экран с
  // расписанием входа и перекрытий, оценка или «Пропустить». Общий сигнал живёт, пока не пройдут все события расписания плюс 5 минут.
  // Сигнал по запросу остаётся у клиента, пока он его не оценит. Обычные видят все клиенты, тестовые только тестовые аккаунты
  const VIS = `(s.requested_by = d.tg_id
       OR (s.requested_by IS NULL AND s.created_at > now() - interval '2 hours'
           AND s.entry_at + make_interval(secs => (SELECT max_events * overlap_gap_sec + 300 FROM signal_settings WHERE id = 1)) > now()
           AND NOT s.is_test))`;
  const ACTIVE = `${VIS} AND NOT EXISTS (SELECT 1 FROM signal_steps t WHERE t.signal_id = s.id AND t.tg_id = d.tg_id)`;
  app.get('/signals/active', { preHandler: auth }, async (req) => {
    const r = await db.query(
      `SELECT s.id, s.pair, s.direction, s.expiry_min, s.expiry_sec, s.entry_at, s.note, s.source, s.is_test, s.requested_by,
              EXISTS (SELECT 1 FROM deals x WHERE x.signal_id = s.id AND x.tg_id = d.tg_id) AS taken
         FROM signals s JOIN leads d ON d.tg_id = $1 WHERE ${ACTIVE} ORDER BY s.entry_at, s.id LIMIT 6`,
      [req.tg!.id],
    );
    const signals = r.rows;
    const set = (await db.query('SELECT * FROM signal_settings WHERE id = 1')).rows[0];
    return { signal: signals[0] ?? null, signals, steps: [], cfg: cfgOf(set), now: new Date().toISOString() };
  });

  // Прошедшие сигналы. Показываем ВСЕ завершённые, без отбора. Итог считается по отметкам клиентов
  app.get<{ Querystring: { limit?: string } }>('/signals/past', { preHandler: auth }, async (req) => {
    const lim = Math.min(200, Math.max(5, Math.trunc(Number(req.query.limit)) || 20));
    // В истории: сигналы аналитика с итогами и все реальные сигналы по запросу. Клиентские сигналы по одной паре в одну минуту
    // сводим в одну строку; если исходы разные (и плюс, и минус), публикуем только плюс (positive), минус не показываем
    const r = await db.query(
      `SELECT * FROM (
         SELECT s.id::text AS id, s.pair, s.direction, s.entry_at, s.is_test,
                (SELECT count(*)::int FROM deals x WHERE x.signal_id = s.id AND x.result = 'win') + coalesce((s.demo_result = 'win')::int, 0) AS wins,
                (SELECT count(*)::int FROM deals x WHERE x.signal_id = s.id AND x.result = 'loss') + coalesce((s.demo_result = 'loss')::int, 0) AS losses,
                -- Разные исходы (есть и плюс, и минус): как и у клиентских сигналов, показываем плюс
                (EXISTS (SELECT 1 FROM deals x WHERE x.signal_id = s.id AND x.result = 'win') OR s.demo_result = 'win')
                  AND (EXISTS (SELECT 1 FROM deals x WHERE x.signal_id = s.id AND x.result = 'loss') OR s.demo_result = 'loss') AS positive
           FROM signals s
          WHERE NOT s.is_test AND s.requested_by IS NULL
            AND s.entry_at + make_interval(secs => coalesce(s.expiry_sec, s.expiry_min * 60)) < now()
         UNION ALL
         SELECT 'c' || md5(s.pair || s.direction || date_trunc('minute', s.entry_at)::text) AS id, s.pair, s.direction,
                date_trunc('minute', s.entry_at) AS entry_at, FALSE AS is_test,
                count(*) FILTER (WHERE d.result = 'win')::int AS wins,
                count(*) FILTER (WHERE d.result = 'loss')::int AS losses,
                (count(*) FILTER (WHERE d.result = 'win') > 0 AND count(*) FILTER (WHERE d.result = 'loss') > 0) AS positive
           FROM signals s JOIN deals d ON d.signal_id = s.id
          WHERE s.requested_by IS NOT NULL
            AND s.entry_at + make_interval(secs => coalesce(s.expiry_sec, s.expiry_min * 60)) < now()
          GROUP BY s.pair, s.direction, date_trunc('minute', s.entry_at)
       ) q
        WHERE q.wins + q.losses > 0
        ORDER BY q.entry_at DESC LIMIT $1`,
      [lim],
    );
    if (r.rowCount) return r.rows;
    return [];
  });

  // Сводка по всем оценкам клиентов (плюсы по месту входа, минусы, винрейт): показывается под списком прошедших сигналов
  app.get('/signals/stats', { preHandler: auth }, async () => {
    const out = (await db.query(`SELECT result, coalesce(step, 0)::int AS step, count(*)::int AS n FROM deals WHERE signal_id IS NOT NULL AND result IN ('win','loss') GROUP BY 1, 2`)).rows;
    let loss = 0;
    const wins: Record<string, number> = {};
    for (const x of out) {
      if (x.result === 'loss') loss += x.n;
      else wins[x.step] = (wins[x.step] ?? 0) + x.n;
    }
    const win = Object.values(wins).reduce((a, b) => a + b, 0);
    return { rated: win + loss, wins, win, loss, rate: win + loss ? Math.round((win / (win + loss)) * 1000) / 10 : null };
  });

  // Сигнал по запросу клиента. Направление берётся из того, что поставил человек в Office, и действует ограниченное время
  /** Что нужно клиенту, чтобы нарисовать карточку и расписание входа с перекрытиями */
  const cfgOf = (set: Record<string, any>) => ({
    gapSec: set.overlap_gap_sec, maxEvents: set.max_events, overlapMult: set.overlap_mult,
    entryLabel: set.entry_label, stakeLabel: set.stake_label, warning: set.warning_text, pocketUrl: set.pocket_url,
  });
  const requestRules = async (tgId: number) => {
    const set = (await db.query('SELECT * FROM signal_settings WHERE id = 1')).rows[0];
    const lead = (await db.query('SELECT access, is_tester, lead_role FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    const full = Boolean(lead && (lead.access || (lead.is_tester && lead.lead_role !== 'test')) && set.enabled);
    // Новая воронка: зарегистрированный клиент без пополнения получает TRIAL_MAX учебных анализов (пропущенные не считаются)
    const fn = !full && set.enabled ? await funnelOf(tgId) : null;
    const trial = Boolean(fn && fn.stage === 'trial');
    const allowed = full || trial;
    // Пропущенный сигнал паузу не включает: можно сразу запросить новый
    const last = (await db.query(`SELECT extract(epoch FROM now() - created_at)::int AS ago FROM signals s WHERE requested_by = $1 AND NOT EXISTS (SELECT 1 FROM signal_steps t WHERE t.signal_id = s.id AND t.tg_id = $1 AND t.result = 'skip') ORDER BY id DESC LIMIT 1`, [tgId])).rows[0];
    const cooldownLeft = last ? Math.max(0, set.cooldown_sec - last.ago) : 0;
    const open = (await db.query('SELECT 1 FROM signals s WHERE s.requested_by = $1 AND NOT EXISTS (SELECT 1 FROM signal_steps t WHERE t.signal_id = s.id AND t.tg_id = $1) LIMIT 1', [tgId])).rowCount;
    return { set, lead, allowed, trial, cooldownLeft, open: Boolean(open) };
  };

  app.get('/signals/request', { preHandler: auth }, async (req) => {
    const { set, lead, allowed: realAllowed, cooldownLeft: realCd } = await requestRules(req.tg!.id);
    // В демонстрации воронки пары нужны и тем, у кого нет доступа (сигнал там учебный, на сервер не пишется)
    const demo = !realAllowed && set.enabled ? await funnelDemoOf(req.tg!.id) : null;
    // До регистрации клиент тоже выбирает пару: анализ покажется «под замком» с просьбой зарегистрироваться
    const fnNew = !realAllowed && !demo && set.enabled ? await funnelOf(req.tg!.id) : null;
    const allowed = realAllowed || Boolean(demo) || Boolean(fnNew && ['new', 'wait'].includes(fnNew.stage)), cooldownLeft = realAllowed ? realCd : 0;
    if (!allowed) return { enabled: false, pairs: [], cooldownLeft: 0, enterInSec: set.enter_in_sec, expiryMin: set.expiry_min, cfg: cfgOf(set) };
    const pairs = (
      await db.query(
        // «Авто» доступно всем, у кого открыта выдача, но такой сигнал всегда тестовый
        `SELECT pair, (CASE WHEN auto THEN TRUE ELSE (direction IS NOT NULL AND direction_at > now() - ($1 || ' minutes')::interval) END) AS available
           FROM signal_pairs WHERE enabled
          ORDER BY (SELECT count(*) FROM signals q WHERE q.pair = signal_pairs.pair AND q.requested_by IS NOT NULL AND q.created_at > now() - interval '30 days') DESC, sort, pair`,
        [String(set.direction_ttl_min)],
      )
    ).rows;
    const expiries = (await db.query('SELECT sec FROM signal_expiries ORDER BY sec')).rows.map((x) => x.sec);
    return { enabled: true, pairs, expiries, cooldownLeft, enterInSec: set.enter_in_sec, cfg: cfgOf(set) };
  });

  app.post<{ Body: { pair?: string; expiry_sec?: number } }>('/signals/request', { preHandler: auth }, async (req, reply) => {
    const { set, lead, allowed, trial, cooldownLeft, open } = await requestRules(req.tg!.id);
    if (!allowed) return reply.code(403).send({ error: 'Сигналы по запросу пока недоступны' });
    if (open) return reply.code(409).send({ error: 'Сначала оцените предыдущий сигнал' });
    if (cooldownLeft > 0) return reply.code(429).send({ error: `Следующий сигнал можно получить через ${cooldownLeft} сек.`, cooldownLeft });
    const p = (
      await db.query(
        `SELECT pair, direction, direction_by, auto FROM signal_pairs
          WHERE pair = $1 AND enabled AND (auto OR (direction IS NOT NULL AND direction_at > now() - ($2 || ' minutes')::interval))`,
        [String(req.body?.pair ?? ''), String(set.direction_ttl_min)],
      )
    ).rows[0];
    if (!p) return reply.code(409).send({ error: 'По этой паре сейчас нет подходящего входа. Попробуйте другую пару или чуть позже.' });
    const expirySec = Math.trunc(Number(req.body?.expiry_sec));
    const okExp = await db.query('SELECT 1 FROM signal_expiries WHERE sec = $1', [expirySec]);
    if (!okExp.rowCount) return reply.code(400).send({ error: 'Выберите время экспирации из списка' });
    // Вход: ближайший момент не раньше «через enter_in_sec», когда секундная стрелка стоит на entry_second (например 23:42:15)
    const es = set.entry_second * 1000;
    const entryMs = Math.ceil((Date.now() + set.enter_in_sec * 1000 - es) / 60_000) * 60_000 + es;
    // Авто: направление случайное, но одно на пару и минуту входа: у всех, кто получил вход в 16:38:15 по одной паре, оно одинаковое
    // (раньше считалось от минуты запроса, и запросы в 16:36:50 и 16:37:20 с одним входом получали разное). Сигнал тестовый, в статистику не идёт
    if (p.auto) {
      p.direction = createHash('sha256').update(`${p.pair}:${Math.floor(entryMs / 60_000)}`).digest()[0] % 2 ? 'up' : 'down';
    }
    const ins = await db.query(
      `INSERT INTO signals (pair, direction, expiry_min, expiry_sec, entry_at, note, source, is_test, created_by, requested_by, trial)
       VALUES ($1,$2,$3,$4,$5,NULL,CASE WHEN $6 THEN 'test' ELSE 'analyst' END,$6,$7,$8,$9) RETURNING id, pair, direction, expiry_min, expiry_sec, entry_at, is_test, source, requested_by, trial`,
      [p.pair, p.direction, Math.max(1, Math.ceil(expirySec / 60)), expirySec, new Date(entryMs), Boolean(p.auto), p.direction_by, req.tg!.id, trial],
    );
    return { signal: { ...ins.rows[0], taken: false }, steps: [], cfg: cfgOf(set), now: new Date().toISOString() };
  });

  // Пропустить сигнал: доступно всем. Сигнал закрывается без оценки и без статистики, можно запросить новый
  app.post<{ Params: { id: string } }>('/signals/:id/skip', { preHandler: auth }, async (req, reply) => {
    const id = Number(req.params.id);
    const sg = (await db.query(`SELECT s.id FROM signals s JOIN leads d ON d.tg_id = $2 WHERE s.id = $1 AND ${VIS}`, [id, req.tg!.id])).rows[0];
    if (!sg) return reply.code(404).send({ error: 'Сигнал не найден' });
    if ((await db.query('SELECT 1 FROM signal_steps WHERE signal_id = $1 AND tg_id = $2 LIMIT 1', [id, req.tg!.id])).rowCount) return reply.code(409).send({ error: 'Сигнал уже закрыт' });
    await db.query(`INSERT INTO signal_steps (signal_id, tg_id, step, result) VALUES ($1,$2,0,'skip') ON CONFLICT DO NOTHING`, [id, req.tg!.id]);
    return { ok: true };
  });

  // Клиент оценивает сигнал: минус, либо плюс с номером шага (1 = со входа, 2..4 = с перекрытия). Идёт в статистику
  app.post<{ Params: { id: string } }>('/signals/:id/rate', { preHandler: auth }, async (req, reply) => {
    const id = Number(req.params.id);
    const result = String((req.body as any)?.result ?? '');
    const step = Math.trunc(Number((req.body as any)?.step)); // 1..max
    const set = (await db.query('SELECT max_events FROM signal_settings WHERE id = 1')).rows[0];
    if (!['win', 'loss'].includes(result)) return reply.code(400).send({ error: 'Неверная оценка' });
    if (result === 'win' && !(step >= 1 && step <= set.max_events)) return reply.code(400).send({ error: 'Укажите, с какого шага зашёл плюс' });
    const sg = (await db.query(`SELECT s.id, s.pair, s.direction, s.expiry_min, s.entry_at <= now() AS started FROM signals s JOIN leads d ON d.tg_id = $2 WHERE s.id = $1 AND ${VIS}`, [id, req.tg!.id])).rows[0];
    if (!sg) return reply.code(404).send({ error: 'Сигнал не найден' });
    if (!sg.started) return reply.code(409).send({ error: 'Оценить можно после времени входа' });
    if ((await db.query('SELECT 1 FROM signal_steps WHERE signal_id = $1 AND tg_id = $2 LIMIT 1', [id, req.tg!.id])).rowCount) return reply.code(409).send({ error: 'Сигнал уже оценён' });
    // Минусы на всех шагах до плюса и сам плюс. Минус: все шаги в минус
    const last = result === 'win' ? step : set.max_events;
    for (let i = 1; i <= last; i++) {
      const r = result === 'win' && i === last ? 'win' : 'loss';
      await db.query('INSERT INTO signal_steps (signal_id, tg_id, step, result) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [id, req.tg!.id, i - 1, r]);
    }
    await db.query(
      `INSERT INTO deals (tg_id, pair, direction, expiry_min, signal_id, result, step) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tg_id, signal_id) WHERE signal_id IS NOT NULL DO UPDATE SET result = EXCLUDED.result, step = EXCLUDED.step WHERE deals.result IS NULL`,
      [req.tg!.id, sg.pair, sg.direction, sg.expiry_min, id, result, result === 'win' ? step - 1 : null],
    );
    // Серия минусов подряд попадает во вкладку «Фрод» в Office
    await fraudCheck(req.tg!.id).catch(() => {});
    return { ok: true };
  });

  // Клиент отмечает, что вошёл в сделку по сигналу. Дальше он отмечает итог
  app.post<{ Params: { id: string } }>('/signals/:id/take', { preHandler: auth }, async (req, reply) => {
    const r = await db.query(
      `SELECT s.id, s.pair, s.direction, s.expiry_min FROM signals s JOIN leads d ON d.tg_id = $1
        WHERE s.id = $2 AND ${ACTIVE}`,
      [req.tg!.id, Number(req.params.id)],
    );
    const sig = r.rows[0];
    if (!sig) return reply.code(404).send({ error: 'Сигнал уже неактуален' });
    await db.query(
      `INSERT INTO deals (tg_id, pair, direction, expiry_min, signal_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [req.tg!.id, sig.pair, sig.direction, sig.expiry_min, sig.id],
    );
    return { ok: true };
  });

  // Медиа по командам: клиент видит новости, трейдеров и отзывы своей команды (см. mediaTeamOf)
  // Новости команды: свежие сверху
  app.get('/news', { preHandler: auth }, async (req) =>
    (await db.query('SELECT id, title, body, title_en, body_en, url, created_at FROM news WHERE team_id = $1 ORDER BY created_at DESC, id DESC LIMIT 30', [await mediaTeamOf(req.tg!.id)])).rows);

  app.get('/media', { preHandler: auth }, async (req) => {
    const team = await mediaTeamOf(req.tg!.id);
    // live: ссылка на эфир, пока у привязанного стримера идёт смена
    const r = await db.query(
      `SELECT m.id, m.kind, m.title, m.subtitle, m.url, m.country, m.contact_url,
              (SELECT s.stream_url FROM shift_reports s WHERE s.staff_id = m.staff_id AND s.status = 'live' AND NOT s.team ORDER BY s.id DESC LIMIT 1) AS live_url
         FROM media_items m WHERE m.active AND m.team_id = $1 ORDER BY m.sort, m.id`,
      [team],
    );
    const rows = await Promise.all(
      r.rows.map(async (x) => {
        const handle = tgHandle(x.url);
        const info = handle ? await Promise.race([tgInfo(handle), new Promise<null>((ok) => setTimeout(() => ok(null), 3000))]) : null;
        const contact = x.contact_url ? tgHandle(x.contact_url) : null;
        // Аватарка трейдера: его личный аккаунт, если ссылка указана, иначе канал
        return { ...x, contact_url: undefined, live_url: undefined, live: /^https?:\/\//i.test(x.live_url ?? '') ? x.live_url : null, contact: contact ? { handle: contact, url: x.contact_url } : null, photo: handle || contact ? `/api/app/media/${x.id}/photo?v=${photoVer(x.id, (contact ?? handle)!)}` : null, channelTitle: info?.title ?? null, members: info?.members ?? null };
      }),
    );
    // Настройки команды в Office: блок трейдеров можно скрыть, уведомления об эфирах (LIVE) отключить
    // Трейдеров в Mini App больше нет: только каналы (основной канал). Записи трейдеров в базе остаются, но не показываются
    const ts = { show_traders: false, show_live: false };
    const out = ts.show_live ? rows : rows.map((x) => ({ ...x, live: null }));
    return { traders: ts.show_traders ? out.filter((x) => x.kind === 'trader') : [], channels: out.filter((x) => x.kind === 'channel'), showTraders: ts.show_traders };
  });

  // Отзывы. Видны опубликованные и свои на проверке. Фото отдаётся по случайному ключу (для <img> без заголовков)
  // Аватарка автора из Telegram. Скрытое приватностью фото повторно пробуем раз в сутки, найденное обновляем раз в неделю
  const ensureAvatars = async (ids: string[]) => {
    if (config.disableBot || !ids.length) return;
    const have = (await db.query(`SELECT tg_id, (photo IS NOT NULL) AS has, fetched_at FROM tg_avatars WHERE tg_id = ANY($1::bigint[])`, [ids])).rows as { tg_id: string; has: boolean; fetched_at: Date }[];
    const fresh = new Set(have.filter((x) => Date.now() - +new Date(x.fetched_at) < (x.has ? 7 * 86_400_000 : 86_400_000)).map((x) => String(x.tg_id)));
    const todo = ids.filter((i) => !fresh.has(i)).slice(0, 12);
    await Promise.allSettled(
      todo.map(async (id) => {
        let data: Buffer | null = null;
        let type = 'image/jpeg';
        try {
          const ph = await bot.api.getUserProfilePhotos(Number(id), { limit: 1 });
          const sizes = ph.photos[0];
          const pick = sizes ? sizes[Math.min(1, sizes.length - 1)] : null;
          if (pick) {
            const f = await bot.api.getFile(pick.file_id);
            const resp = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${f.file_path}`);
            if (resp.ok) {
              data = Buffer.from(await resp.arrayBuffer());
              if (f.file_path?.endsWith('.png')) type = 'image/png';
            }
          }
        } catch (e) {
          req_log(String(e));
        }
        await db.query(
          `INSERT INTO tg_avatars (tg_id, photo, photo_type, key, fetched_at) VALUES ($1,$2,$3,$4,now())
           ON CONFLICT (tg_id) DO UPDATE SET photo = EXCLUDED.photo, photo_type = EXCLUDED.photo_type, fetched_at = now()`,
          [id, data, data ? type : null, randomBytes(12).toString('hex')],
        );
      }),
    );
  };
  const req_log = (m: string) => console.warn('avatar:', m);
  app.get('/reviews', { preHandler: auth }, async (req) => {
    const team = await mediaTeamOf(req.tg!.id);
    const r = await db.query(
      `SELECT id, tg_id, author, rating, body, body_en, reply, reply_en, reply_at, status, created_at, photo_key, (tg_id = $1) AS mine
         FROM reviews WHERE (status = 'published' AND team_id = $2) OR (tg_id = $1 AND status = 'pending')
        ORDER BY created_at DESC, id DESC LIMIT 100`,
      [req.tg!.id, team],
    );
    const ids = [...new Set(r.rows.map((x) => x.tg_id).filter(Boolean).map(String))] as string[];
    await Promise.race([ensureAvatars(ids).catch(() => {}), new Promise((res) => setTimeout(res, 4000))]);
    const av = new Map<string, string>();
    if (ids.length) for (const a of (await db.query(`SELECT tg_id, key FROM tg_avatars WHERE tg_id = ANY($1::bigint[]) AND photo IS NOT NULL`, [ids])).rows) av.set(String(a.tg_id), a.key);
    const rows = r.rows.map((x) => ({ ...x, tg_id: undefined, photo_key: undefined, avatar: x.tg_id && av.has(String(x.tg_id)) ? `/api/app/avatar/${av.get(String(x.tg_id))}` : null, photo: x.photo_key ? `/api/app/reviews/photo/${x.photo_key}` : null }));
    const stats = (await db.query(`SELECT count(*)::int AS n, coalesce(round(avg(rating)::numeric, 1), 0)::float AS avg FROM reviews WHERE status = 'published' AND team_id = $1`, [team])).rows[0];
    // Сколько отзывов на каждую оценку (для полосок 5…1 в «Медиа»)
    const dist: Record<string, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const x of (await db.query(`SELECT rating, count(*)::int AS n FROM reviews WHERE status = 'published' AND team_id = $1 GROUP BY 1`, [team])).rows) dist[x.rating] = x.n;
    return { items: rows, count: stats.n, avg: stats.avg, dist, bonus: await reviewBonus(req.tg!.id) };
  });
  app.get<{ Params: { key: string } }>('/avatar/:key', async (req, reply) => {
    if (!/^[0-9a-f]{24}$/.test(req.params.key)) return reply.code(404).send();
    const r = (await db.query('SELECT photo, photo_type FROM tg_avatars WHERE key = $1 AND photo IS NOT NULL', [req.params.key])).rows[0];
    if (!r) return reply.code(404).send();
    return reply.type(r.photo_type ?? 'image/jpeg').header('Cache-Control', 'public, max-age=86400').header('X-Content-Type-Options', 'nosniff').send(r.photo);
  });
  app.get<{ Params: { key: string } }>('/reviews/photo/:key', async (req, reply) => {
    if (!/^[0-9a-f]{24}$/.test(req.params.key)) return reply.code(404).send();
    const r = (await db.query('SELECT photo, photo_type FROM reviews WHERE photo_key = $1', [req.params.key])).rows[0];
    if (!r?.photo) return reply.code(404).send();
    return reply.type(r.photo_type).header('Cache-Control', 'public, max-age=86400').send(r.photo);
  });
  app.post('/reviews', { preHandler: auth, bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const rating = cleanRating(b.rating);
    const body = cleanReviewText(b.body);
    if (!rating) return reply.code(400).send({ error: 'Поставьте оценку от 1 до 5 звёзд' });
    if (body.length < 5) return reply.code(400).send({ error: 'Напишите хотя бы пару слов' });
    const ph = parseReviewPhoto(b.photo);
    if (typeof ph === 'string') return reply.code(400).send({ error: ph });
    const recent = (await db.query(`SELECT count(*)::int AS n FROM reviews WHERE tg_id = $1 AND created_at > now() - interval '1 day'`, [req.tg!.id])).rows[0].n;
    if (recent >= 3) return reply.code(429).send({ error: 'Сегодня вы уже оставили несколько отзывов. Попробуйте завтра' });
    const lead = (await db.query('SELECT first_name, username FROM leads WHERE tg_id = $1', [req.tg!.id])).rows[0];
    const author = (lead?.first_name || lead?.username || 'Клиент').slice(0, 60);
    await db.query(
      `INSERT INTO reviews (tg_id, author, rating, body, photo, photo_type, photo_key, status, team_id) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8)`,
      [req.tg!.id, author, rating, body, ph?.data ?? null, ph?.type ?? null, ph?.key ?? null, await mediaTeamOf(req.tg!.id)],
    );
    return { ok: true };
  });

  // ----- Розыгрыш (только админ Mini App): участники по группам, призы по местам, барабан, сообщение победителю -----
  const gwAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = (await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND lead_role = 'admin'`, [req.tg!.id])).rowCount;
    if (!r) return reply.code(403).send({ error: 'Розыгрыш доступен только админу' });
  };
  const groupsOf = (v: unknown) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map(String).filter((g) => g in GROUPS))];
  // Карточка участника для барабана: имя, Pocket ID, аватарка из Telegram
  const gwCards = async (ids: string[]) => {
    if (!ids.length) return new Map<string, any>();
    await Promise.race([ensureAvatars(ids).catch(() => {}), new Promise((res) => setTimeout(res, 2500))]);
    const rows = (
      await db.query(
        `SELECT d.tg_id, coalesce(nullif(d.first_name, ''), d.username, 'Клиент') AS name, d.username, d.trader_id, a.key
           FROM leads d LEFT JOIN tg_avatars a ON a.tg_id = d.tg_id AND a.photo IS NOT NULL WHERE d.tg_id = ANY($1::bigint[])`,
        [ids],
      )
    ).rows;
    return new Map(rows.map((x) => [String(x.tg_id), { name: x.name, username: x.username, pocketId: x.trader_id ?? null, avatar: x.key ? `/api/app/avatar/${x.key}` : null }]));
  };
  // Сколько участников в выбранных группах
  app.get<{ Querystring: { groups?: string } }>('/giveaway/pool', { preHandler: [auth, gwAdmin] }, async (req) => {
    const w = poolWhere(groupsOf(req.query.groups));
    if (!w.statuses.length) return { count: 0 };
    return { count: Number((await db.query(`SELECT count(*)::int AS n FROM leads d WHERE ${w.sql}`, [w.statuses])).rows[0].n) };
  });
  // Новый розыгрыш: группы и приз за каждое место
  app.post('/giveaway', { preHandler: [auth, gwAdmin] }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const groups = groupsOf(b.groups);
    if (!groups.length) return reply.code(400).send({ error: 'Выберите, среди кого розыгрыш' });
    const prizes = (Array.isArray(b.prizes) ? b.prizes : []).map(Number);
    if (!prizes.length || prizes.length > 20 || prizes.some((x) => !Number.isFinite(x) || x <= 0 || x > 1_000_000)) return reply.code(400).send({ error: 'Укажите сумму приза для каждого места' });
    const w = poolWhere(groups);
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM leads d WHERE ${w.sql}`, [w.statuses])).rows[0].n);
    if (!n) return reply.code(400).send({ error: 'В выбранных группах нет участников' });
    const r = await db.query('INSERT INTO giveaways (created_by, groups, prizes) VALUES ($1,$2,$3) RETURNING id', [req.tg!.id, groups, prizes]);
    return { id: r.rows[0].id, count: n };
  });
  // Выбрать победителя места: случайный участник, который ещё не выпадал в этом розыгрыше. reel: карточки для барабана, победитель на позиции at
  app.post<{ Params: { id: string } }>('/giveaway/:id/draw', { preHandler: [auth, gwAdmin] }, async (req, reply) => {
    const g = (await db.query('SELECT id, groups, prizes FROM giveaways WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!g) return reply.code(404).send({ error: 'Розыгрыш не найден' });
    const place = Number(((req.body ?? {}) as Record<string, unknown>).place);
    const prizes = (g.prizes as string[]).map(Number);
    if (!Number.isInteger(place) || place < 1 || place > prizes.length) return reply.code(400).send({ error: 'Неверное место' });
    const w = poolWhere(g.groups);
    const winner = (
      await db.query(`SELECT d.tg_id FROM leads d WHERE ${w.sql} AND NOT EXISTS (SELECT 1 FROM giveaway_draws x WHERE x.giveaway_id = $2 AND x.tg_id = d.tg_id) ORDER BY random() LIMIT 1`, [
        w.statuses,
        g.id,
      ])
    ).rows[0];
    if (!winner) return reply.code(409).send({ error: 'Участники закончились: все уже выпадали в этом розыгрыше' });
    const others = (await db.query(`SELECT d.tg_id FROM leads d WHERE ${w.sql} AND d.tg_id <> $2 ORDER BY random() LIMIT 40`, [w.statuses, winner.tg_id])).rows.map((x) => String(x.tg_id));
    const d = (await db.query('INSERT INTO giveaway_draws (giveaway_id, place, tg_id, prize) VALUES ($1,$2,$3,$4) RETURNING id', [g.id, place, winner.tg_id, prizes[place - 1]])).rows[0];
    const cards = await gwCards([String(winner.tg_id), ...others]);
    // Барабан: случайные участники по кругу (если их мало, повторяются), победитель ближе к концу ленты
    const pool = others.length ? others : [String(winner.tg_id)];
    const reel: any[] = [];
    const at = 46;
    for (let i = 0; i < at + 6; i++) reel.push(i === at ? cards.get(String(winner.tg_id)) : cards.get(pool[i % pool.length]));
    return { drawId: d.id, place, prize: prizes[place - 1], winner: cards.get(String(winner.tg_id)), reel, at };
  });
  // Итоги: прошлые розыгрыши (сколько мест, сколько бонусов забрали и на какую сумму)
  app.get('/giveaway/history', { preHandler: [auth, gwAdmin] }, async () => {
    const rows = (
      await db.query(
        `SELECT g.id, g.created_at, g.groups, g.prizes,
                (SELECT count(*)::int FROM giveaway_draws x WHERE x.giveaway_id = g.id AND x.claimed_at IS NOT NULL) AS won,
                (SELECT coalesce(sum(x.prize), 0)::float FROM giveaway_draws x WHERE x.giveaway_id = g.id AND x.claimed_at IS NOT NULL) AS paid
           FROM giveaways g WHERE EXISTS (SELECT 1 FROM giveaway_draws x WHERE x.giveaway_id = g.id) ORDER BY g.id DESC LIMIT 50`,
      )
    ).rows;
    return rows.map((g) => ({ id: g.id, created_at: g.created_at, groups: g.groups, places: g.prizes.length, prizes: g.prizes.map(Number), won: g.won, paid: g.paid }));
  });
  // Итоги одного розыгрыша: победители, которые забрали бонус, по местам
  app.get<{ Params: { id: string } }>('/giveaway/:id/result', { preHandler: [auth, gwAdmin] }, async (req, reply) => {
    const g = (await db.query('SELECT id, created_at, groups, prizes FROM giveaways WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!g) return reply.code(404).send({ error: 'Розыгрыш не найден' });
    const draws = (await db.query('SELECT place, prize::float AS prize, tg_id, claimed_at FROM giveaway_draws WHERE giveaway_id = $1 AND claimed_at IS NOT NULL ORDER BY place, claimed_at', [g.id])).rows;
    const cards = await gwCards(draws.map((d) => String(d.tg_id)));
    return {
      id: g.id,
      created_at: g.created_at,
      groups: g.groups,
      prizes: g.prizes.map(Number),
      winners: draws.map((d) => ({ place: d.place, prize: d.prize, claimed_at: d.claimed_at, ...cards.get(String(d.tg_id)) })),
    };
  });
  // Картинка итогов (собирается в Mini App): бот публикует её в канал итогов
  app.post<{ Params: { id: string } }>('/giveaway/:id/poster', { preHandler: [auth, gwAdmin], bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const img = String(((req.body ?? {}) as Record<string, unknown>).image ?? '');
    const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(img);
    if (!m) return reply.code(400).send({ error: 'Картинка не собралась, попробуйте ещё раз' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 6 * 1024 * 1024) return reply.code(400).send({ error: 'Картинка слишком большая' });
    // Канал для итогов: app_settings.giveaway_channel (по умолчанию канал команды). Бот должен быть админом канала с правом публикации
    const ch = (await db.query(`SELECT value FROM app_settings WHERE key = 'giveaway_channel'`)).rows[0]?.value || '-1004359729515';
    try {
      await bot.api.sendPhoto(ch, new InputFile(buf, `giveaway-${req.params.id}.${m[1] === 'png' ? 'png' : 'jpg'}`), { caption: '🎁 Итоги розыгрыша Hunter AI' });
    } catch (e) {
      const why = (e as { description?: string }).description ?? String(e);
      req.log.warn({ err: why, channel: ch }, 'giveaway poster: не удалось отправить в канал');
      return reply.code(422).send({
        error: /chat not found|not enough rights|not a member|have no rights|CHAT_ADMIN_REQUIRED/i.test(why)
          ? 'Бот не может публиковать в канале: добавьте бота в канал админом с правом «Публикация сообщений»'
          : 'Telegram не принял картинку: ' + why,
      });
    }
    return { ok: true };
  });
  // Отправить победителю сообщение с кнопкой «Забрать бонус»: с этой секунды идут 15 секунд
  app.post<{ Params: { id: string } }>('/giveaway/draws/:id/send', { preHandler: [auth, gwAdmin] }, async (req, reply) => {
    const r = await sendClaim(Number(req.params.id));
    if ('error' in r) return reply.code(400).send({ error: r.error });
    return { ok: true, leftMs: Math.max(0, +new Date(r.deadline) - Date.now()), seconds: CLAIM_SEC };
  });
  // Состояние победителя для экрана админа: отправлено, забрал, время вышло, сколько осталось
  app.get<{ Params: { id: string } }>('/giveaway/draws/:id', { preHandler: [auth, gwAdmin] }, async (req, reply) => {
    const d = (await db.query('SELECT id, sent_at, deadline, claimed_at FROM giveaway_draws WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!d) return reply.code(404).send({ error: 'Не найдено' });
    return { state: drawState(d), leftMs: d.deadline ? Math.max(0, +new Date(d.deadline) - Date.now()) : null };
  });

  // Фото трейдера для блока «Ваш трейдер» в профиле (публичная картинка, как аватарки каналов)
  app.get<{ Params: { id: string } }>('/trader/:id/photo', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(404).send();
    const u = String((await db.query('SELECT tg_username FROM staff WHERE id = $1', [id])).rows[0]?.tg_username ?? '').replace(/^@/, '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(u)) return reply.code(404).send();
    const hit = await photoByHandle(u);
    if (!hit.data) return reply.code(404).send();
    return reply.header('Cache-Control', 'public, max-age=1800').header('X-Content-Type-Options', 'nosniff').type(hit.type).send(hit.data);
  });
  // Аватарки каналов и трейдеров берём из Telegram. Картинка публичная, отдаём без авторизации, чтобы работал <img>
  app.get<{ Params: { id: string } }>('/media/:id/photo', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(404).send();
    const m = await db.query('SELECT url, contact_url FROM media_items WHERE id = $1 AND active', [id]);
    const handle = m.rowCount ? (m.rows[0].contact_url ? tgHandle(m.rows[0].contact_url) : null) ?? tgHandle(m.rows[0].url) : null;
    const key = `${id}:${handle}`;
    let hit = photoCache.get(key);
    if (!hit || hit.until < Date.now()) {
      // Аватарку перечитываем из Telegram раз в 5 минут: сменили фото, и через 5 минут оно уже в Mini App
      hit = { until: Date.now() + 300_000, data: null, type: 'image/jpeg' };
      try {
        if (handle && !config.disableBot) {
          const chat = await bot.api.getChat('@' + handle).catch(() => null);
          const fid = chat?.photo?.small_file_id;
          if (!fid) req.log.warn({ handle }, 'avatar: у чата нет фото или бот его не видит');
          if (fid) {
            const f = await bot.api.getFile(fid);
            const resp = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${f.file_path}`);
            if (!resp.ok) req.log.warn({ handle, status: resp.status }, 'avatar: Telegram не отдал файл');
            if (resp.ok) {
              hit.data = Buffer.from(await resp.arrayBuffer());
              if (f.file_path?.endsWith('.png')) hit.type = 'image/png';
            }
          }
          if (!hit.data) {
            const s = await scrapeTgPhoto(handle);
            if (s) {
              hit.data = s.data;
              hit.type = s.type;
            } else req.log.warn({ handle }, 'avatar: на t.me/имя нет фото (возможно скрыто настройками приватности)');
          }
        }
      } catch (e) {
        req.log.warn({ err: String(e) }, 'avatar: ошибка запроса к Telegram');
        hit.until = Date.now() + 300_000;
      }
      if (hit.data) hit.ver = createHash('md5').update(hit.data).digest('hex').slice(0, 10);
      photoCache.set(key, hit);
    }
    if (!hit.data) return reply.code(404).send();
    return reply.header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').type(hit.type).send(hit.data);
  });
}
