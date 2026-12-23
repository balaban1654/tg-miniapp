import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db.js';
import { deliver } from './push.js';
import type { Role } from './auth.js';

/**
 * Hunter Points — программа лояльности (вариант «Ранги охотника»).
 * Настройки (Office → Магазин → Настройка, app_settings.points_settings): HP за $1 депозита, за регистрацию, за первый депозит,
 * курс обмена реферального баланса на HP, ранги; «Открыт всем» — иначе магазин видят только админы Mini App.
 * Баллы: депозиты (FTD и додепы с суммой, только основной Pocket ID) × множитель ранга на момент пополнения; бонусы за регистрацию
 * и первый депозит — без множителя; обмен реферальных $ и ручные начисления.
 * Ранг (с 23.12, решение владельца) — по сумме депозитов в $ (FTD и додепы основного Pocket ID), как градации в KPI: Rank.from — $.
 * Клиенту суммы не показываем: прогресс ранга — в «очках ранга» = $ × rankPts (rankPts клиенту не сообщается), HP — только на покупки.
 */
type Need = (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export type Rank = { key: string; icon: string; name: string; from: number; mult: number; perk: string };
export type PointsSettings = { open: boolean; perUsd: number; reg: number; ftd: number; refOn: boolean; refRate: number; rankPts: number; rankUsd?: boolean; ranks: Rank[] };
const DEFAULTS: PointsSettings = {
  open: false,
  perUsd: 10,
  reg: 100,
  ftd: 300,
  refOn: true,
  refRate: 100,
  rankPts: 10,
  rankUsd: true,
  ranks: [
    { key: 'novice', icon: '🌱', name: 'Новичок', from: 0, mult: 1, perk: '' },
    { key: 'bronze', icon: '🥉', name: 'Бронза', from: 500, mult: 1.2, perk: '' },
    { key: 'silver', icon: '🥈', name: 'Серебро', from: 1000, mult: 1.5, perk: '' },
    { key: 'gold', icon: '🥇', name: 'Золото', from: 3000, mult: 2, perk: 'разбор с трейдером раз в месяц' },
    { key: 'diamond', icon: '💎', name: 'Диамант', from: 5000, mult: 3, perk: 'VIP-чат и худи' },
  ],
};
// Первые продукты (разово в points_items, дальше — только из Office)
const SEED = [
  { icon: '⚡', name: 'Анализ без паузы на 24 ч', price: 300, rank: 0, auto: false },
  { icon: '🎟', name: 'Билет в розыгрыш $500', price: 200, rank: 0, auto: true },
  { icon: '🎯', name: 'Разбор сделок с трейдером, 15 мин', price: 800, rank: 0, auto: false },
  { icon: '💸', name: 'Кешбэк $25 на счёт', price: 3000, rank: 2, auto: false },
  { icon: '👑', name: 'VIP-чат на месяц', price: 2500, rank: 3, auto: false },
  { icon: '🧥', name: 'Худи Hunter AI', price: 15000, rank: 4, auto: false },
];

export async function pointsSettings(): Promise<PointsSettings> {
  const v = (await db.query(`SELECT value FROM app_settings WHERE key = 'points_settings'`)).rows[0]?.value;
  let s: Partial<PointsSettings> = {};
  try { s = v ? JSON.parse(v) : {}; } catch { s = {}; }
  const r = { ...DEFAULTS, ...s };
  if (!Array.isArray(r.ranks) || !r.ranks.length) r.ranks = DEFAULTS.ranks;
  r.ranks = [...r.ranks].sort((a, b) => a.from - b.from);
  // Прежние настройки — пороги в HP: переводим в $ депозитов. Пять рангов — как градации KPI ($500/$1000/$3000/$5000), иначе HP ÷ HP за $1
  if (!s.rankUsd) {
    const kpi = [0, 500, 1000, 3000, 5000];
    r.ranks = r.ranks.map((x, i) => ({ ...x, from: r.ranks.length === 5 ? kpi[i] : Math.round(x.from / (r.perUsd || 10)) }));
    r.rankUsd = true;
  }
  if (!(r.rankPts > 0)) r.rankPts = DEFAULTS.rankPts;
  r.ranks[0].from = 0;
  return r;
}
const rankAt = (ranks: Rank[], xp: number) => ranks.reduce((r, x, i) => (xp >= x.from ? i : r), 0);
const r2 = (n: number) => Math.round(n * 100) / 100;

type Entry = { at: string; hp: number; text: string; xp: boolean; kind: string; usd?: number };
/** Все начисления и траты по клиентам (одним проходом). tgIds = null — по всем клиентам */
async function ledgers(tgIds: number[] | null, s: PointsSettings): Promise<Map<string, Entry[]>> {
  const ids = tgIds ? tgIds.map(String) : null;
  const ev = (await db.query(
    `SELECT e.tg_id::text AS tg, e.type, coalesce(e.amount, 0)::float AS amount, e.created_at
       FROM events e JOIN leads d ON d.tg_id = e.tg_id
      WHERE e.type IN ('reg','ftd','dep') AND e.pocket IS NOT DISTINCT FROM d.trader_id AND d.trader_id IS NOT NULL
        AND ($1::text[] IS NULL OR e.tg_id::text = ANY($1))
      ORDER BY e.tg_id, e.created_at, e.id`, [ids])).rows as { tg: string; type: string; amount: number; created_at: string }[];
  const adj = (await db.query(
    `SELECT tg_id::text AS tg, hp, kind, comment, usd::float AS usd, created_at FROM points_adj WHERE ($1::text[] IS NULL OR tg_id::text = ANY($1))`, [ids])).rows;
  const ord = (await db.query(
    `SELECT tg_id::text AS tg, title, price, status, answer, created_at FROM points_orders WHERE ($1::text[] IS NULL OR tg_id::text = ANY($1))`, [ids])).rows;
  const raw = new Map<string, { at: string; kind: string; amount?: number; hp?: number; text?: string }[]>();
  const add = (tg: string, x: { at: string; kind: string; amount?: number; hp?: number; text?: string }) => {
    if (!raw.has(tg)) raw.set(tg, []);
    raw.get(tg)!.push(x);
  };
  const seen = new Set<string>();
  for (const e of ev) {
    if (e.type === 'reg') {
      if (!seen.has(e.tg + 'r') && s.reg > 0) add(e.tg, { at: e.created_at, kind: 'reg', hp: s.reg, text: 'Регистрация на Pocket Option' });
      seen.add(e.tg + 'r');
      continue;
    }
    if (!(e.amount > 0)) continue;
    const first = e.type === 'ftd' && !seen.has(e.tg + 'f');
    if (e.type === 'ftd') seen.add(e.tg + 'f');
    add(e.tg, { at: e.created_at, kind: first ? 'ftd' : 'dep', amount: e.amount });
  }
  for (const a of adj) add(a.tg, { at: a.created_at, kind: a.kind === 'ref' ? 'ref' : 'adj', hp: a.hp, text: a.kind === 'ref' ? `Обмен реферального баланса` : a.comment || (a.hp >= 0 ? 'Начисление от команды' : 'Списание') });
  for (const o of ord) {
    const st = o.status === 'new' ? ' · в обработке' : o.status === 'rejected' ? ' · отклонён, баллы возвращены' : '';
    add(o.tg, { at: o.created_at, kind: o.status === 'rejected' ? 'ret' : 'buy', hp: o.status === 'rejected' ? 0 : -o.price, text: o.title + st + (o.answer ? ' — ' + o.answer : '') });
  }
  const out = new Map<string, Entry[]>();
  for (const [tg, list] of raw) {
    list.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    let usd = 0; // депозиты до этого пополнения: по ним ранг и множитель
    const res: Entry[] = [];
    for (const x of list) {
      if (x.kind === 'ftd' || x.kind === 'dep') {
        const mult = s.ranks[rankAt(s.ranks, usd)].mult;
        const hp = Math.round((x.amount ?? 0) * s.perUsd * mult);
        usd += x.amount ?? 0;
        res.push({ at: x.at, hp, xp: true, kind: x.kind, usd: x.amount ?? 0, text: x.kind === 'ftd' ? 'Первое пополнение' : 'Пополнение счёта' });
        if (x.kind === 'ftd' && s.ftd > 0) res.push({ at: x.at, hp: s.ftd, xp: true, kind: 'ftdb', text: 'Бонус за первое пополнение' });
      } else {
        const earn = (x.hp ?? 0) > 0 && x.kind !== 'buy';
        res.push({ at: x.at, hp: x.hp ?? 0, xp: earn, kind: x.kind, text: x.text ?? '' });
      }
    }
    out.set(tg, res);
  }
  return out;
}
const sumUp = (list: Entry[], s: PointsSettings) => {
  const xp = list.filter((x) => x.xp).reduce((a, x) => a + x.hp, 0); // все заработанные HP
  const balance = list.reduce((a, x) => a + x.hp, 0);
  const usd = r2(list.reduce((a, x) => a + (x.usd ?? 0), 0)); // сумма депозитов — по ней ранг
  return { xp, balance, usd, rank: rankAt(s.ranks, usd) };
};

async function refBalance(tgId: number): Promise<number> {
  const e = Number((await db.query(`SELECT coalesce(sum(lead_amount), 0)::float AS s FROM referral_rewards WHERE referrer_id = $1`, [tgId])).rows[0].s);
  const p = Number((await db.query(`SELECT coalesce(sum(amount) FILTER (WHERE status IN ('paid','pending')), 0)::float AS s FROM referral_payouts WHERE tg_id = $1`, [tgId])).rows[0].s);
  return r2(e - p);
}

/** Баллы клиента для Mini App */
export async function pointsOf(tgId: number) {
  const s = await pointsSettings();
  const list = (await ledgers([tgId], s)).get(String(tgId)) ?? [];
  const { balance, usd, rank } = sumUp(list, s);
  const items = (await db.query(`SELECT id, icon, name, descr, price, rank FROM points_items WHERE active ORDER BY sort, id`)).rows;
  const ref = s.refOn ? await refBalance(tgId) : 0;
  const hist = [...list].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, 60).map(({ at, hp, text }) => ({ at, hp, text }));
  // Клиенту — «очки ранга» ($ × rankPts) и пороги в них же; суммы в $ и курс не уходят
  const pts = (v: number) => Math.floor(v * s.rankPts);
  return { xp: pts(usd), balance, rank, reg: s.reg, ftd: s.ftd, ranks: s.ranks.map((r) => ({ ...r, from: pts(r.from) })), items, history: hist, ref: s.refOn && ref > 0 ? { usd: ref, hp: Math.floor(ref * s.refRate), rate: s.refRate } : null };
}
export async function pointsOpen(): Promise<boolean> {
  return (await pointsSettings()).open;
}

/** Mini App */
export async function pointsRoutes(app: FastifyInstance, auth: any): Promise<void> {
  // Кто видит магазин: все, если открыт в настройках; иначе только админы (в режиме «смотреть как» X-View-As уже проверен в auth)
  const allowed = async (req: any) => {
    if ((await pointsSettings()).open || req.headers['x-view-as']) return true;
    return !!(await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND lead_role = 'admin'`, [req.tg!.id])).rowCount;
  };
  app.get('/points', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    return pointsOf(req.tg!.id);
  });
  app.post('/points/buy', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const tgId = req.tg!.id;
    const it = (await db.query(`SELECT * FROM points_items WHERE id = $1 AND active`, [Number((req.body ?? {}).id) || 0])).rows[0];
    if (!it) return reply.code(400).send({ error: 'Товар больше недоступен' });
    if ((await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL`, [tgId])).rowCount) return reply.code(403).send({ error: 'Покупки недоступны' });
    const s = await pointsSettings();
    const p = await pointsOf(tgId);
    if (p.rank < it.rank) return reply.code(400).send({ error: `Откроется с ранга «${s.ranks[Math.min(it.rank, s.ranks.length - 1)].name}»` });
    if (p.balance < it.price) return reply.code(400).send({ error: `Не хватает ${it.price - p.balance} HP` });
    await db.query(
      `INSERT INTO points_orders (tg_id, item_key, item_id, title, price, status, done_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tgId, 'item' + it.id, it.id, it.name, it.price, it.auto ? 'done' : 'new', it.auto ? new Date() : null],
    );
    return { ...(await pointsOf(tgId)), auto: !!it.auto };
  });
  // Обмен реферального баланса на HP по курсу из настроек (весь баланс или часть)
  app.post('/points/exchange', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const tgId = req.tg!.id;
    const s = await pointsSettings();
    if (!s.refOn || !(s.refRate > 0)) return reply.code(400).send({ error: 'Обмен сейчас недоступен' });
    if ((await db.query(`SELECT 1 FROM referral_payouts WHERE tg_id = $1 AND status = 'pending'`, [tgId])).rowCount) return reply.code(409).send({ error: 'Есть заявка на вывод — дождитесь её' });
    const bal = await refBalance(tgId);
    const want = r2(Number((req.body ?? {}).usd ?? bal));
    if (!(bal > 0)) return reply.code(400).send({ error: 'Реферальный баланс пуст' });
    if (!(want > 0) || want > bal) return reply.code(400).send({ error: 'Сумма больше баланса' });
    const hp = Math.floor(want * s.refRate);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const p = await c.query(
        `INSERT INTO referral_payouts (tg_id, amount, method, wallet, status, decided_at) VALUES ($1, $2, 'points', $3, 'paid', now()) RETURNING id`,
        [tgId, want, hp + ' HP'],
      );
      await c.query(`INSERT INTO points_adj (tg_id, hp, kind, usd, payout_id, comment) VALUES ($1, $2, 'ref', $3, $4, $5)`, [tgId, hp, want, p.rows[0].id, `Обмен $${want} по курсу ${s.refRate} HP за $1`]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
    return pointsOf(tgId);
  });
}

/** Office: настройки, продукты, запросы, рейтинг (админ) */
export async function pointsOfficeRoutes(app: FastifyInstance, h: { need: Need; str: (v: unknown, max: number) => string }): Promise<void> {
  const admin = h.need('admin');
  const name = (a: string) => `coalesce(nullif(${a}.first_name, ''), '@' || ${a}.username, ${a}.tg_id::text)`;
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_items_seed_1'`)).rowCount) {
    if (!(await db.query(`SELECT 1 FROM points_items LIMIT 1`)).rowCount)
      for (const [i, x] of SEED.entries()) await db.query(`INSERT INTO points_items (icon, name, price, rank, auto, sort) VALUES ($1,$2,$3,$4,$5,$6)`, [x.icon, x.name, x.price, x.rank, x.auto, i]);
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_items_seed_1', '1') ON CONFLICT (key) DO NOTHING`);
  }

  app.get('/points/settings', { preHandler: admin }, async () => pointsSettings());
  app.put('/points/settings', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const num = (v: unknown, max: number) => { const n = Number(v); return n >= 0 && n <= max ? r2(n) : NaN; };
    const s: PointsSettings = {
      open: !!b.open, perUsd: num(b.perUsd, 10000), reg: num(b.reg, 1e6), ftd: num(b.ftd, 1e6), refOn: !!b.refOn, refRate: num(b.refRate, 1e6),
      rankPts: num(b.rankPts, 1e6), rankUsd: true,
      ranks: Array.isArray(b.ranks) ? b.ranks.slice(0, 12).map((r: any, i: number) => ({
        key: h.str(r.key, 30) || 'r' + i, icon: h.str(r.icon, 8), name: h.str(r.name, 30).trim(), from: Math.round(Number(r.from)), mult: r2(Number(r.mult)), perk: h.str(r.perk, 120).trim(),
      })) : [],
    };
    if ([s.perUsd, s.reg, s.ftd, s.refRate, s.rankPts].some((x) => Number.isNaN(x)) || !(s.rankPts > 0)) return reply.code(400).send({ error: 'Проверьте числа: от 0' });
    if (!s.ranks.length || s.ranks.some((r) => !r.name || !(r.from >= 0) || !(r.mult > 0 && r.mult <= 20))) return reply.code(400).send({ error: 'У ранга нужны название, порог от 0 и множитель больше 0' });
    s.ranks.sort((a, b) => a.from - b.from);
    s.ranks[0].from = 0;
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_settings', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(s)]);
    return s;
  });

  app.get('/points/items', { preHandler: admin }, async () =>
    (await db.query(`SELECT i.*, (SELECT count(*)::int FROM points_orders o WHERE o.item_id = i.id AND o.status <> 'rejected') AS sold FROM points_items i ORDER BY i.sort, i.id`)).rows);
  const itemBody = (b: Record<string, any>) => ({
    icon: h.str(b.icon, 8).trim() || '🎁', name: h.str(b.name, 80).trim(), descr: h.str(b.descr, 300).trim(),
    price: Math.round(Number(b.price)), rank: Math.max(0, Math.round(Number(b.rank) || 0)), auto: !!b.auto, active: b.active !== false,
  });
  app.post('/points/items', { preHandler: admin }, async (req, reply) => {
    const x = itemBody((req.body ?? {}) as Record<string, any>);
    if (!x.name || !(x.price > 0)) return reply.code(400).send({ error: 'Нужны название и цена больше 0' });
    const r = await db.query(`INSERT INTO points_items (icon, name, descr, price, rank, auto, active, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,(SELECT coalesce(max(sort), 0) + 1 FROM points_items)) RETURNING id`,
      [x.icon, x.name, x.descr, x.price, x.rank, x.auto, x.active]);
    return { id: r.rows[0].id };
  });
  app.patch<{ Params: { id: string } }>('/points/items/:id', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    if (b.move === 'up' || b.move === 'down') {
      const list = (await db.query(`SELECT id FROM points_items ORDER BY sort, id`)).rows.map((x: any) => x.id as number);
      const i = list.indexOf(Number(req.params.id)), j = b.move === 'up' ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= list.length) return { ok: true };
      [list[i], list[j]] = [list[j], list[i]];
      for (const [k, id] of list.entries()) await db.query(`UPDATE points_items SET sort = $2 WHERE id = $1`, [id, k]);
      return { ok: true };
    }
    const x = itemBody(b);
    if (!x.name || !(x.price > 0)) return reply.code(400).send({ error: 'Нужны название и цена больше 0' });
    await db.query(`UPDATE points_items SET icon=$2, name=$3, descr=$4, price=$5, rank=$6, auto=$7, active=$8 WHERE id=$1`, [Number(req.params.id), x.icon, x.name, x.descr, x.price, x.rank, x.auto, x.active]);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/points/items/:id', { preHandler: admin }, async (req, reply) => {
    const id = Number(req.params.id);
    if ((await db.query(`SELECT 1 FROM points_orders WHERE item_id = $1`, [id])).rowCount) return reply.code(409).send({ error: 'Продукт уже покупали — его можно только скрыть' });
    await db.query(`DELETE FROM points_items WHERE id = $1`, [id]);
    return { ok: true };
  });

  app.get('/points/pending', { preHandler: admin }, async () => ({ n: Number((await db.query(`SELECT count(*)::int AS n FROM points_orders WHERE status = 'new'`)).rows[0].n) }));
  app.get<{ Querystring: { status?: string } }>('/points/orders', { preHandler: admin }, async (req) => {
    const st = ['new', 'done', 'rejected', 'all'].includes(String(req.query.status)) ? String(req.query.status) : 'new';
    return (await db.query(
      `SELECT o.id, o.tg_id, ${name('d')} AS lead_name, d.username, d.trader_id, s.name AS owner_name, o.title, o.price, o.status, o.answer,
              o.created_at, o.done_at, b.name AS done_name, i.auto
         FROM points_orders o JOIN leads d ON d.tg_id = o.tg_id LEFT JOIN staff s ON s.id = d.owner_id LEFT JOIN staff b ON b.id = o.done_by
         LEFT JOIN points_items i ON i.id = o.item_id
        WHERE ($1 = 'all' OR o.status = $1) ORDER BY o.id DESC LIMIT 500`, [st])).rows;
  });
  app.post<{ Params: { id: string } }>('/points/orders/:id/decide', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const action = b.action === 'done' ? 'done' : b.action === 'reject' ? 'rejected' : null;
    if (!action) return reply.code(400).send({ error: 'Неизвестное действие' });
    const answer = h.str(b.answer, 300).trim();
    if (action === 'rejected' && !answer) return reply.code(400).send({ error: 'Укажите причину: её увидит клиент' });
    const r = (await db.query(
      `UPDATE points_orders SET status = $2, answer = nullif($3, ''), done_by = $4, done_at = now() WHERE id = $1 AND status = 'new' RETURNING tg_id, title, price`,
      [Number(req.params.id), action, answer, me.id])).rows[0];
    if (!r) return reply.code(409).send({ error: 'Запрос уже обработан' });
    const en = (await db.query('SELECT lang FROM leads WHERE tg_id = $1', [r.tg_id])).rows[0]?.lang === 'en';
    const text = action === 'done'
      ? (en ? `🎁 Your Hunter Points order «${r.title}» is done.` : `🎁 Ваш заказ «${r.title}» в магазине Hunter Points выполнен.`) + (answer ? '\n\n' + answer : '')
      : en ? `Your Hunter Points order «${r.title}» was rejected: ${answer}. ${r.price} HP are back on your balance.` : `Заказ «${r.title}» в магазине Hunter Points отклонён: ${answer}. ${r.price} HP вернулись на баланс.`;
    await deliver(String(r.tg_id), text).catch(() => {});
    return { ok: true };
  });

  // Рейтинг: клиенты (без сотрудников и тестовых) по HP, заработанным за период (месяц YYYY-MM или всё время)
  app.get<{ Querystring: { period?: string } }>('/points/rating', { preHandler: admin }, async (req) => {
    const s = await pointsSettings();
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period ?? '')) ? String(req.query.period) : null;
    const all = await ledgers(null, s);
    const leads = new Map<string, any>((await db.query(
      `SELECT d.tg_id::text AS tg, ${name('d')} AS lead_name, d.username, d.trader_id, s.name AS owner_name
         FROM leads d LEFT JOIN staff s ON s.id = d.owner_id
        WHERE coalesce(d.lead_role, 'lead') = 'lead' AND d.removed_at IS NULL AND d.tg_id::text = ANY($1)`, [[...all.keys()]])).rows.map((x: any) => [x.tg, x]));
    const kyivMonth = (at: string) => new Date(at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }).slice(0, 7);
    const rows = [];
    for (const [tg, list] of all) {
      const l = leads.get(tg);
      if (!l) continue;
      const t = sumUp(list, s);
      const per = list.filter((x) => x.xp && (!period || kyivMonth(x.at) === period)).reduce((a, x) => a + x.hp, 0);
      const spent = -list.filter((x) => x.kind === 'buy' && (!period || kyivMonth(x.at) === period)).reduce((a, x) => a + x.hp, 0);
      if (!per && !t.xp) continue;
      rows.push({ tg_id: tg, lead_name: l.lead_name, username: l.username, trader_id: l.trader_id, owner_name: l.owner_name, period: per, spent, xp: t.xp, balance: t.balance, rank: t.rank, usd: t.usd });
    }
    rows.sort((a, b) => b.period - a.period || b.xp - a.xp);
    return { ranks: s.ranks, rows };
  });
  // Ручное начисление / списание HP (приз, компенсация, штраф)
  app.post('/points/adjust', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const hp = Math.round(Number(b.hp));
    const comment = h.str(b.comment, 200).trim();
    if (!hp || Math.abs(hp) > 1e7) return reply.code(400).send({ error: 'Укажите число HP (минус — списать)' });
    if (!comment) return reply.code(400).send({ error: 'Напишите за что — это увидит клиент' });
    const tg = Number(b.tg_id);
    if (!(await db.query(`SELECT 1 FROM leads WHERE tg_id = $1`, [tg])).rowCount) return reply.code(404).send({ error: 'Клиент не найден' });
    await db.query(`INSERT INTO points_adj (tg_id, hp, kind, comment, created_by) VALUES ($1, $2, 'manual', $3, $4)`, [tg, hp, comment, me.id]);
    if (hp > 0) await deliver(String(tg), `🎁 Вам начислено ${hp} HP: ${comment}`).catch(() => {});
    return { ok: true };
  });
}
