import { createHash, randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db.js';
import { deliver } from './push.js';
import { moneyLock } from './moneylock.js';
import { balanceOf, refRates, REF_ALLOWED } from './referral.js';
import type { Role } from './auth.js';

/** Уроки тренажёра: сколько их и сколько токенов за каждый (один раз за урок) */
export const LESSON_COUNT = 3;
export const LESSON_TOK = 10;
/** За первый отзыв клиента: без фото и с фото (решение владельца 25.12). Начисляется, когда отзыв опубликован, от оценки не зависит */
export const REVIEW_TOK = 10;
export const REVIEW_TOK_PHOTO = 15;
/** Токены за уроки и отзыв действуют только у зарегистрированных на Pocket Option (решение владельца 25.12): пройденное раньше ждёт и начисляется само после регистрации.
 *  Смотрим и на события: после «Разрешить новую регистрацию» основного Pocket ID временно нет, а токены остаются. Сотрудникам — без условия */
const LESSON_REG = (d: string) => `(coalesce(${d}.lead_role, 'lead') NOT IN ('lead', 'test') OR ${d}.trader_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM events le WHERE le.tg_id = ${d}.tg_id AND le.type IN ('reg', 'ftd')))`;
/** Отзыв опубликован: токены автору, если это его первый */
export async function payReview(id: number): Promise<void> {
  await db.query(
    `INSERT INTO review_rewards (tg_id, tokens, photo)
     SELECT tg_id, CASE WHEN photo IS NULL THEN $2::int ELSE $3::int END, photo IS NOT NULL FROM reviews
      WHERE id = $1 AND tg_id IS NOT NULL AND NOT by_admin AND status = 'published' ON CONFLICT (tg_id) DO NOTHING`, [id, REVIEW_TOK, REVIEW_TOK_PHOTO]);
}
/** Разово (решение владельца 25.12): токены и тем, чей отзыв был опубликован до запуска, — за самый первый опубликованный, 10 или 15 с фото */
async function payOldReviews(): Promise<void> {
  const r = (await db.query(
    `WITH m AS (INSERT INTO app_settings (key, value) VALUES ('review_rewards_old_1', now()::text) ON CONFLICT (key) DO NOTHING RETURNING 1),
     f AS (SELECT DISTINCT ON (tg_id) tg_id, photo IS NOT NULL AS ph FROM reviews
            WHERE tg_id IS NOT NULL AND NOT by_admin AND status = 'published' ORDER BY tg_id, created_at, id),
     u AS (UPDATE review_rewards w SET tokens = CASE WHEN f.ph THEN $2::int ELSE $1::int END, photo = f.ph, created_at = now()
             FROM f WHERE f.tg_id = w.tg_id AND w.tokens = 0 AND EXISTS (SELECT 1 FROM m) RETURNING w.tg_id, w.tokens, w.photo)
     SELECT (SELECT count(*) FROM m)::int AS run, count(u.*)::int AS n, coalesce(sum(u.tokens), 0)::int AS tok, count(*) FILTER (WHERE u.photo)::int AS ph,
            count(*) FILTER (WHERE NOT ${LESSON_REG('d')})::int AS wait FROM u JOIN leads d ON d.tg_id = u.tg_id`, [REVIEW_TOK, REVIEW_TOK_PHOTO])).rows[0];
  if (r.run) console.log(`Бонус за прежние отзывы: клиентов ${r.n} (с фото ${r.ph}), токенов ${r.tok}, ждут регистрации ${r.wait}`);
}
/** state: open — ещё можно получить; check — первый отзыв на проверке; paid — уже оплачен (got — сколько; 0 — отзыв был до запуска) */
export async function reviewBonus(tgId: number) {
  const r = (await db.query(
    `SELECT (SELECT tokens FROM review_rewards WHERE tg_id = $1) AS got, EXISTS (SELECT 1 FROM reviews WHERE tg_id = $1 AND status = 'pending') AS pend`, [tgId])).rows[0];
  return { tok: REVIEW_TOK, photo: REVIEW_TOK_PHOTO, reg: await lessonReg(tgId), got: r.got ?? 0, state: r.got !== null ? 'paid' : r.pend ? 'check' : 'open' };
}
export async function lessonReg(tgId: number): Promise<boolean> {
  return !!(await db.query(`SELECT ${LESSON_REG('d')} AS ok FROM leads d WHERE d.tg_id = $1`, [tgId])).rows[0]?.ok;
}

/**
 * Hunter Points — программа лояльности (схема с 23.12, решение владельца). Две отдельные величины:
 *  • Поинты — за депозиты клиента (FTD и додепы основного Pocket ID): ptsUsd поинтов за $1 + бонусы за регистрацию и первый депозит
 *    (+ ручные). Не тратятся, только двигают ранг: Rank.from — порог в поинтах (по умолчанию $ KPI × 4: Бронза 2000 = $500).
 *  • Токены — валюта магазина: с каждой комиссии (постбек comm основного Pocket ID) комиссия × кешбэк % ранга × множитель ранга
 *    (ранг на момент комиссии). Копятся дробью, клиенту — целое по правилам округления; + обмен реферального баланса (refRate за $1),
 *    + ручные; покупки списывают.
 * Клиенту суммы в $ (депозиты, комиссия, курс поинтов) не показываем.
 * Начисления, сделанные до этой схемы (HP: ручные, покупки), не учитываются — unit IS NULL; обмен рефералки пересчитан по курсу.
 */
type Need = (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export type Rank = { key: string; icon: string; name: string; from: number; mult: number; cash: number; perk: string };
export type PointsSettings = { v: number; open: boolean; ptsUsd: number; reg: number; ftd: number; refOn: boolean; refRate: number; ranks: Rank[] };
const CASH = [16, 18, 20, 22, 25];
const DEFAULTS: PointsSettings = {
  v: 2,
  open: false,
  ptsUsd: 4,
  reg: 100,
  ftd: 300,
  refOn: true,
  refRate: 1,
  ranks: [
    { key: 'novice', icon: '🌱', name: 'Новичок', from: 0, mult: 1.5, cash: 16, perk: '' },
    { key: 'bronze', icon: '🥉', name: 'Бронза', from: 2000, mult: 2, cash: 18, perk: '' },
    { key: 'silver', icon: '🥈', name: 'Серебро', from: 4000, mult: 2.5, cash: 20, perk: '' },
    { key: 'gold', icon: '🥇', name: 'Золото', from: 12000, mult: 3, cash: 22, perk: 'разбор с трейдером раз в месяц' },
    { key: 'diamond', icon: '💎', name: 'Диамант', from: 20000, mult: 5, cash: 25, perk: 'VIP-чат и худи' },
  ],
};
// Первые продукты (разово в points_items, дальше — только из Office). Цены — в токенах (1 токен ≈ $1 кешбэка)
const SEED = [
  { icon: '⚡', name: 'Анализ без паузы на 24 ч', price: 5, rank: 0, auto: false },
  { icon: '🎟', name: 'Билет в розыгрыш $500', price: 3, rank: 0, auto: true },
  { icon: '🎯', name: 'Разбор сделок с трейдером, 15 мин', price: 15, rank: 0, auto: false },
  { icon: '💸', name: 'Кешбэк $25 на счёт', price: 25, rank: 2, auto: false },
  { icon: '👑', name: 'VIP-чат на месяц', price: 30, rank: 3, auto: false },
  { icon: '🧥', name: 'Худи Hunter AI', price: 60, rank: 4, auto: false },
];

export async function pointsSettings(): Promise<PointsSettings> {
  const v = (await db.query(`SELECT value FROM app_settings WHERE key = 'points_settings'`)).rows[0]?.value;
  let s: any = {};
  try { s = v ? JSON.parse(v) : {}; } catch { s = {}; }
  const r: PointsSettings = { ...DEFAULTS, ...s };
  if (!Array.isArray(r.ranks) || !r.ranks.length) r.ranks = DEFAULTS.ranks;
  r.ranks = [...r.ranks].sort((a, b) => a.from - b.from);
  // Настройки прежних схем (HP): пороги → поинты ($ KPI × 4 для пяти рангов), кешбэк по умолчанию, курс рефералки 1 токен за $1
  if (!(s.v >= 2)) {
    const kpi = [0, 500, 1000, 3000, 5000];
    const usd = (x: Rank, i: number) => (r.ranks.length === 5 ? kpi[i] : s.rankUsd ? x.from : x.from / (Number(s.perUsd) || 10));
    r.ranks = r.ranks.map((x, i) => ({ ...x, from: Math.round(usd(x, i) * DEFAULTS.ptsUsd), cash: CASH[Math.min(i, CASH.length - 1)] }));
    r.ptsUsd = DEFAULTS.ptsUsd;
    r.refRate = DEFAULTS.refRate;
    r.v = 2;
    delete (r as any).perUsd; delete (r as any).rankPts; delete (r as any).rankUsd;
  }
  r.ranks = r.ranks.map((x, i) => ({ ...x, cash: Number(x.cash) >= 0 ? Number(x.cash) : CASH[Math.min(i, CASH.length - 1)] }));
  r.ranks[0].from = 0;
  return r;
}
const rankAt = (ranks: Rank[], pts: number) => ranks.reduce((r, x, i) => (pts >= x.from ? i : r), 0);
const r2 = (n: number) => Math.round(n * 100) / 100;
// Один форматтер на всё: toLocaleDateString на каждую запись — в 25 раз медленнее («Рейтинг» открывался по 4–5 секунд)
const KYIV_DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv' });
const kyivMonth = (at: string) => KYIV_DAY.format(new Date(at)).slice(0, 7);
const plural = (n: number, a: string, b: string, c: string) => { const m = Math.abs(n) % 100, k = m % 10; return m > 10 && m < 20 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; };
export const tokW = (n: number) => plural(n, 'токен', 'токена', 'токенов');
const ptsW = (n: number) => plural(n, 'поинт', 'поинта', 'поинтов');

/** unit: pts — поинты (ранг), tok — токены (магазин). usd — депозит, comm — комиссия (только для Office) */
type Entry = { at: string; n: number; unit: 'pts' | 'tok'; text: string; kind: string; usd?: number; comm?: number; earn: boolean; spin?: number };
const BOX = 'Мистический бокс';
type Raw = { at: string; kind: string; amount?: number; n?: number; unit?: 'pts' | 'tok'; text?: string; spin?: number };
/** Все начисления и траты по клиентам (одним проходом). tgIds = null — по всем клиентам */
async function ledgers(tgIds: number[] | null, s: PointsSettings): Promise<Map<string, Entry[]>> {
  const ids = tgIds ? tgIds.map(String) : null;
  const ev = (await db.query(
    `SELECT e.tg_id::text AS tg, e.type, coalesce(e.amount, 0)::float AS amount, e.created_at
       FROM events e JOIN leads d ON d.tg_id = e.tg_id
      WHERE e.type IN ('reg','ftd','dep','comm') AND e.pocket IS NOT DISTINCT FROM d.trader_id AND d.trader_id IS NOT NULL
        AND ($1::text[] IS NULL OR e.tg_id::text = ANY($1))
      ORDER BY e.tg_id, e.created_at, e.id`, [ids])).rows as { tg: string; type: string; amount: number; created_at: string }[];
  const adj = (await db.query(
    `SELECT tg_id::text AS tg, hp, kind, unit, comment, usd::float AS usd, created_at FROM points_adj
      WHERE ($1::text[] IS NULL OR tg_id::text = ANY($1)) AND (unit IS NOT NULL OR kind = 'ref')`, [ids])).rows;
  const ord = (await db.query(
    `SELECT o.tg_id::text AS tg, o.title, o.price, o.status, o.answer, o.created_at, o.spin_id, w.box FROM points_orders o LEFT JOIN points_spins w ON w.id = o.spin_id
      WHERE ($1::text[] IS NULL OR o.tg_id::text = ANY($1)) AND o.unit = 'tok'`, [ids])).rows;
  const spins = (await db.query(
    `SELECT id, tg_id::text AS tg, title, price, tokens, spins, usd::float AS usd, box, created_at FROM points_spins
      WHERE ($1::text[] IS NULL OR tg_id::text = ANY($1)) ORDER BY id`, [ids])).rows;
  const friends = (await db.query(
    `SELECT w.referrer_id::text AS tg, w.tokens, w.created_at, d.first_name FROM referral_rewards w JOIN leads d ON d.tg_id = w.tg_id
      WHERE w.tokens > 0 AND ($1::text[] IS NULL OR w.referrer_id::text = ANY($1))`, [ids])).rows;
  const les = (await db.query(
    `SELECT p.tg_id::text AS tg, p.lesson, p.tokens, p.tok_at FROM lesson_progress p JOIN leads d ON d.tg_id = p.tg_id
      WHERE p.tokens > 0 AND ${LESSON_REG('d')} AND ($1::text[] IS NULL OR p.tg_id::text = ANY($1))`, [ids])).rows;
  const revs = (await db.query(
    `SELECT w.tg_id::text AS tg, w.tokens, w.photo, w.created_at FROM review_rewards w JOIN leads d ON d.tg_id = w.tg_id
      WHERE w.tokens > 0 AND ${LESSON_REG('d')} AND ($1::text[] IS NULL OR w.tg_id::text = ANY($1))`, [ids])).rows;
  const days = (await db.query(
    `SELECT tg_id::text AS tg, n, tokens, created_at FROM daily_claims WHERE tokens > 0 AND ($1::text[] IS NULL OR tg_id::text = ANY($1))`, [ids])).rows;
  const promos = (await db.query(
    `SELECT u.tg_id::text AS tg, u.tokens, u.created_at, split_part(p.code, '#', 1) AS code FROM promo_uses u JOIN promo_codes p ON p.id = u.code_id
      WHERE ($1::text[] IS NULL OR u.tg_id::text = ANY($1))`, [ids])).rows;
  const raw = new Map<string, Raw[]>();
  const add = (tg: string, x: Raw) => {
    if (!raw.has(tg)) raw.set(tg, []);
    raw.get(tg)!.push(x);
  };
  const seen = new Set<string>();
  for (const e of ev) {
    if (e.type === 'reg') {
      if (!seen.has(e.tg + 'r') && s.reg > 0) add(e.tg, { at: e.created_at, kind: 'reg', n: s.reg, unit: 'pts', text: 'Регистрация на Pocket Option' });
      seen.add(e.tg + 'r');
      continue;
    }
    if (!(e.amount > 0)) continue;
    if (e.type === 'comm') { add(e.tg, { at: e.created_at, kind: 'comm', amount: e.amount }); continue; }
    const first = e.type === 'ftd' && !seen.has(e.tg + 'f');
    if (e.type === 'ftd') seen.add(e.tg + 'f');
    add(e.tg, { at: e.created_at, kind: first ? 'ftd' : 'dep', amount: e.amount });
  }
  for (const a of adj) {
    if (!a.hp) continue; // обнулённая добавка (kind zero)
    if (a.kind === 'ref') add(a.tg, { at: a.created_at, kind: 'ref', n: a.unit ? a.hp : Math.floor((a.usd ?? 0) * s.refRate), unit: 'tok', text: 'Обмен $ на токены' });
    else add(a.tg, { at: a.created_at, kind: 'adj', n: a.hp, unit: a.unit, text: a.comment || (a.hp >= 0 ? 'Начисление от команды' : 'Списание') });
  }
  for (const f of friends) add(f.tg, { at: f.created_at, kind: 'friend', n: f.tokens, unit: 'tok', text: 'За друга' + (f.first_name ? ': ' + f.first_name : '') });
  for (const l of les) add(l.tg, { at: l.tok_at, kind: 'lesson', n: l.tokens, unit: 'tok', text: 'Тренажёр: урок ' + l.lesson });
  for (const w of revs) add(w.tg, { at: w.created_at, kind: 'review', n: w.tokens, unit: 'tok', text: w.photo ? 'Отзыв с фото' : 'Отзыв' });
  for (const p of promos) add(p.tg, { at: p.created_at, kind: 'promo', n: p.tokens, unit: 'tok', text: 'Промокод ' + p.code });
  for (const x of days) add(x.tg, { at: x.created_at, kind: 'day', n: x.tokens, unit: 'tok', text: 'Подарок за вход: день ' + x.n });
  for (const w of spins) {
    // Мистический бокс — не прокрут колеса: отдельной строкой (товар из бокса — ниже, из запроса). boxusd в «Балансе» уже есть строкой в $
    if (w.box) {
      if (w.tokens > 0) add(w.tg, { at: w.created_at, kind: 'box', n: w.tokens, unit: 'tok', text: BOX });
      if (w.usd > 0) add(w.tg, { at: w.created_at, kind: 'boxusd', n: 0, unit: 'tok', text: `${BOX}: $${String(w.usd).replace('.', ',')} — на балансе` });
      if (w.spins > 0) add(w.tg, { at: w.created_at, kind: 'box', n: 0, unit: 'tok', text: `${BOX}: +${w.spins} Free Spin` });
      continue;
    }
    if (w.usd > 0) add(w.tg, { spin: w.id, at: w.created_at, kind: 'win', n: 0, unit: 'tok', text: 'Выигрыш: $' + String(w.usd).replace('.', ',') + ' — на балансе' });
    if (w.spins > 0) add(w.tg, { spin: w.id, at: w.created_at, kind: 'win', n: 0, unit: 'tok', text: `Выигрыш: +${w.spins} Free Spin` });
    if (w.price > 0) add(w.tg, { spin: w.id, at: w.created_at, kind: 'buy', n: -w.price, unit: 'tok', text: w.title + ' · прокрут' });
    if (w.tokens > 0) add(w.tg, { spin: w.id, at: w.created_at, kind: 'wintok', n: w.tokens, unit: 'tok', text: w.title + ' · выигрыш' });
    // Бесплатный прокрут без выигрыша: на балансы не влияет, нужен только для счёта прокрутов в «Истории»
    if (!w.price && !w.tokens && !(w.usd > 0) && !w.spins) add(w.tg, { spin: w.id, at: w.created_at, kind: 'spin0', n: 0, unit: 'tok', text: w.title + ' · бесплатный прокрут' });
  }
  for (const o of ord) {
    // Товар, выигранный в колесе: токены не списываются и при отклонении не возвращаются
    if (o.spin_id) {
      add(o.tg, { ...(o.box ? {} : { spin: o.spin_id }), at: o.created_at, kind: o.box ? 'box' : 'win', n: 0, unit: 'tok', text: (o.box ? BOX : 'Выигрыш') + ': ' + o.title + (o.status === 'new' ? ' · в обработке' : o.status === 'rejected' ? ' · отклонён' : '') + (o.answer ? ' — ' + o.answer : '') });
      continue;
    }
    const st = o.status === 'new' ? ' · в обработке' : o.status === 'rejected' ? ' · отклонён, токены возвращены' : '';
    add(o.tg, { at: o.created_at, kind: o.status === 'rejected' ? 'ret' : 'buy', n: o.status === 'rejected' ? 0 : -o.price, unit: 'tok', text: o.title + st + (o.answer ? ' — ' + o.answer : '') });
  }
  const out = new Map<string, Entry[]>();
  for (const [tg, list] of raw) {
    list.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    let pts = 0; // поинты до события: по ним ранг (кешбэк и множитель комиссии)
    let acc = 0; // токены с комиссии — дробью; клиенту начисляется разница округлённых
    const res: Entry[] = [];
    for (const x of list) {
      if (x.kind === 'ftd' || x.kind === 'dep') {
        const n = Math.round((x.amount ?? 0) * s.ptsUsd);
        pts += n;
        res.push({ at: x.at, n, unit: 'pts', earn: true, kind: x.kind, usd: x.amount ?? 0, text: x.kind === 'ftd' ? 'Первое пополнение' : 'Пополнение счёта' });
        if (x.kind === 'ftd' && s.ftd > 0) { pts += s.ftd; res.push({ at: x.at, n: s.ftd, unit: 'pts', earn: true, kind: 'ftdb', text: 'Бонус за первое пополнение' }); }
      } else if (x.kind === 'comm') {
        const r = s.ranks[rankAt(s.ranks, pts)];
        const before = Math.round(acc);
        acc += (x.amount ?? 0) * (r.cash / 100) * r.mult;
        res.push({ at: x.at, n: Math.round(acc) - before, unit: 'tok', earn: true, kind: 'comm', comm: x.amount ?? 0, text: 'Начисление за торговлю' });
      } else {
        const n = x.n ?? 0;
        if (x.unit === 'pts') pts += n;
        res.push({ at: x.at, n, unit: x.unit ?? 'tok', earn: n > 0 && x.kind !== 'buy', kind: x.kind, text: x.text ?? '', ...(x.spin ? { spin: x.spin } : {}) });
      }
    }
    out.set(tg, res);
  }
  return out;
}
// Последние записи для истории клиента. В Mini App это одна строка: прокруты за день; торговля, пополнения, уроки, обмены и подарки за вход — за месяц.
// Поэтому считаем строки, а начатую группу отдаём целиком
const GRP: Record<string, string> = { comm: 'c', ftd: 'd', ftdb: 'd', dep: 'd', lesson: 'l', ref: 'r', day: 'e' };
const lastOf = (list: Entry[], max: number): Entry[] => {
  const days = new Set<string>();
  const out: Entry[] = [];
  let n = 0;
  for (const x of [...list].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())) {
    const g = GRP[x.kind], day = x.spin || g ? KYIV_DAY.format(new Date(x.at)) : '';
    const key = x.spin ? day : g ? g + day.slice(0, 7) : '';
    if (!key || !days.has(key)) { if (n >= max) continue; n++; if (key) days.add(key); }
    out.push(x);
  }
  return out;
};
const sumUp = (list: Entry[], s: PointsSettings) => {
  const pts = list.filter((x) => x.unit === 'pts').reduce((a, x) => a + x.n, 0);
  const tok = list.filter((x) => x.unit === 'tok');
  const earned = tok.filter((x) => x.earn).reduce((a, x) => a + x.n, 0);
  const balance = tok.reduce((a, x) => a + x.n, 0);
  const usd = r2(list.reduce((a, x) => a + (x.usd ?? 0), 0));
  const comm = r2(list.reduce((a, x) => a + (x.comm ?? 0), 0));
  return { pts, earned, balance, usd, comm, rank: rankAt(s.ranks, pts) };
};

// Баланс клиента в $: рефералы + денежные призы колеса − выводы и обмены
const refBalance = async (tgId: number): Promise<number> => (await balanceOf(tgId)).balance;

/**
 * Колесо фортуны (продукт kind = 'wheel'). Цена продукта — цена прокрута, prizes — подарки с вероятностью p в % (сумма 100, шаг 0,001).
 * type: spin — n бесплатных прокрутов этого же колеса; usd — $n на баланс клиента в профиле; item — товар магазина (item_id, label — вариант цены; скрытый товар тоже можно), tok — n токенов, none — без выигрыша.
 */
type Prize = { type: 'item' | 'tok' | 'usd' | 'spin' | 'none'; p: number; color: string; short: string; n: number; item_id: number; label: string };
type PrizeView = Prize & { icon: string; name: string; val: number; auto: boolean };
const COLORS = ['', 'gold', 'red', 'green'];
// Коротко: «Кешбэк на баланс Pocket Option» + «Кешбэк $25» → «Кешбэк $25» (подпись варианта уже говорит, что это); «VIP-чат» + «месяц» → «VIP-чат — месяц»
const giftName = (name: string, label: string) => {
  const w = name.trim().split(/\s+/)[0].toLowerCase();
  return !label ? name : w && label.toLowerCase().includes(w) ? label : name + ' — ' + label;
};
/**
 * Настройки поменяли (процент, множитель, порог ранга, курс) — баланс токенов никого не уводим в минус: не хватает до нуля — добавка, points_adj kind 'zero', одна строка на клиента.
 * Проценты подняли обратно — добавка уменьшается на столько, на сколько вырос баланс (опечатка в проценте не дарит токены). Баланс клиента от этого не падает.
 */
async function keepNotNegative(before: PointsSettings, after: PointsSettings): Promise<{ n: number; tokens: number }> {
  const [a, b] = [await ledgers(null, before), await ledgers(null, after)];
  const had = new Map((await db.query(`SELECT tg_id::text AS tg, sum(hp)::int AS hp FROM points_adj WHERE kind = 'zero' GROUP BY tg_id`)).rows.map((r: any) => [r.tg as string, r.hp as number]));
  let n = 0, tokens = 0;
  for (const [tg, list] of b) {
    const now = sumUp(list, after).balance, up = now - sumUp(a.get(tg) ?? [], before).balance, t = had.get(tg) ?? 0;
    const add = now < 0 ? Math.ceil(-now) : up > 0 && t > 0 ? -Math.min(t, Math.floor(up), Math.floor(now)) : 0;
    if (!add) continue;
    if (add > 0) { n++; tokens += add; }
    if (had.has(tg)) await db.query(`UPDATE points_adj SET hp = hp + $2 WHERE tg_id = $1 AND kind = 'zero'`, [tg, add]);
    else await db.query(`INSERT INTO points_adj (tg_id, hp, kind, unit) VALUES ($1, $2, 'zero', 'tok')`, [tg, add]);
  }
  return { n, tokens };
}
/** Разово (решение владельца 29.12): после уменьшения кешбэка у части клиентов баланс токенов ушёл в минус — доначисляем до нуля, чтобы новые токены не уходили на погашение */
async function tokensToZero(): Promise<void> {
  const s = await pointsSettings();
  const neg = [...(await ledgers(null, s))].map(([tg, list]) => ({ tg, n: sumUp(list, s).balance })).filter((x) => x.n < 0);
  const r = await db.query(
    `WITH m AS (INSERT INTO app_settings (key, value) VALUES ('tokens_to_zero_1', now()::text) ON CONFLICT (key) DO NOTHING RETURNING 1)
     INSERT INTO points_adj (tg_id, hp, kind, unit) SELECT x.tg::bigint, x.n, 'manual', 'tok' FROM unnest($1::text[], $2::int[]) AS x(tg, n) WHERE EXISTS (SELECT 1 FROM m) RETURNING hp`,
    [neg.map((x) => x.tg), neg.map((x) => Math.ceil(-x.n))]);
  if (r.rowCount) console.log(`Колесо, минус токенов убран: клиентов ${r.rowCount}, начислено ${r.rows.reduce((a: number, x: any) => a + x.hp, 0)} (по каждому: ${r.rows.map((x: any) => x.hp).join(', ')})`);
  console.log(`Колесо, баланс токенов ниже нуля сейчас: ${[...(await ledgers(null, s)).values()].filter((l) => sumUp(l, s).balance < 0).length}`);
}
/** Итоги колеса и токенов клиентов (без команды и тестовых) — в лог запуска, строки «Колесо…»: куда уходят деньги */
async function wheelTotals() {
  const cl = `r.lead_role = 'lead' AND NOT EXISTS (SELECT 1 FROM staff st WHERE lower(ltrim(st.tg_username, '@')) = lower(r.username))`;
  const a = (await db.query(
    `SELECT count(*)::int AS "прокрутов", count(*) FILTER (WHERE w.free)::int AS "бесплатных", count(*) FILTER (WHERE w.bonus)::int AS "free_spin",
            count(DISTINCT w.tg_id)::int AS "клиентов", coalesce(sum(w.price), 0)::int AS "потрачено_ток", coalesce(sum(w.tokens), 0)::int AS "выиграно_ток", coalesce(sum(w.usd), 0)::float AS "выиграно_usd"
       FROM points_spins w JOIN leads r ON r.tg_id = w.tg_id WHERE NOT w.box AND ${cl}`)).rows[0];
  console.log('Колесо, всего: ' + JSON.stringify(a));
  const g = (await db.query(
    `SELECT o.title, o.status, count(*)::int AS n, sum(o.price)::int AS tok FROM points_orders o JOIN leads r ON r.tg_id = o.tg_id WHERE ${cl} AND o.unit = 'tok' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`)).rows;
  console.log('Колесо, товары за токены: ' + JSON.stringify(g));
  const ids = (await db.query(`SELECT r.tg_id::text AS id FROM leads r WHERE ${cl}`)).rows.map((x: any) => Number(x.id));
  const by: Record<string, number> = {};
  let left = 0;
  for (const l of (await ledgers(ids, await pointsSettings())).values()) for (const e of l) if (e.unit === 'tok') { by[e.kind] = (by[e.kind] ?? 0) + e.n; left += e.n; }
  console.log('Колесо, токены по источникам: ' + JSON.stringify({ ...by, 'на_балансах': left }));
}
async function wheelPrizes(it: any): Promise<PrizeView[]> {
  const items = new Map<number, any>((await db.query(`SELECT id, icon, name, price, opts, auto FROM points_items WHERE kind = 'item'`)).rows.map((x: any) => [x.id, x]));
  return ((Array.isArray(it.prizes) ? it.prizes : []) as Prize[]).map((z) => {
    if (z.type === 'tok') return { ...z, icon: '', name: `+${z.n} ${tokW(z.n)}`, val: z.n, auto: true };
    if (z.type === 'spin') return { ...z, icon: '', name: `+${z.n} Free Spin`, val: 0, auto: true };
    if (z.type === 'usd') return { ...z, icon: '', name: '$' + String(z.n).replace('.', ','), val: 0, auto: true };
    const x = z.type === 'item' ? items.get(z.item_id) : null;
    if (!x) return { ...z, type: 'none', icon: '', name: 'Без выигрыша', val: 0, auto: true };
    const o = (Array.isArray(x.opts) ? x.opts : []).find((y: any) => y.label === z.label);
    return { ...z, icon: x.icon, name: giftName(x.name, z.label), val: Number(o ? o.price : x.price), auto: !!x.auto };
  });
}
// Версия колеса: поменяли цену, подарки или шансы, пока у клиента открыт экран, — прокрут не засчитываем, экран обновится
const wheelVer = (it: any, z: PrizeView[]) => createHash('sha1').update(JSON.stringify([it.price, z.map((x) => [x.type, x.name, x.p])])).digest('hex').slice(0, 12);
// Сколько мс осталось до бесплатного прокрута: 24 часа от последнего бесплатного (0 — можно крутить)
const FREE_MS = 24 * 3600_000;
const freeLeft = async (tgId: number): Promise<number> =>
  Number((await db.query(`SELECT greatest(0, $2 - extract(epoch FROM now() - max(created_at)) * 1000)::float AS ms FROM points_spins WHERE tg_id = $1 AND free`, [tgId, FREE_MS])).rows[0].ms ?? 0);
// Выигранные и ещё не потраченные прокруты этого колеса
const bonusLeft = async (tgId: number, id: number): Promise<number> =>
  Number((await db.query(`SELECT greatest(0, coalesce(sum(spins), 0) - count(*) FILTER (WHERE bonus)) AS n FROM points_spins WHERE tg_id = $1 AND item_id = $2`, [tgId, id])).rows[0].n);
async function wheelOf(tgId: number, id: number) {
  const it = (await db.query(`SELECT * FROM points_items WHERE id = $1 AND active AND kind = 'wheel'`, [id])).rows[0];
  if (!it) return null;
  const z = await wheelPrizes(it);
  const s = await pointsSettings();
  const { balance, rank } = sumUp((await ledgers([tgId], s)).get(String(tgId)) ?? [], s);
  // LIVE — только настоящие выигрыши клиентов (без «пусто»). Прокруты админов и тестовых видят в строке только сами админы — для проверки
  // Стримеры и аналитики, пока у клиентов нет ни одного выигрыша, видят выигрыши друг друга; клиентам выигрыши сотрудников не показываем никогда
  const role = (await db.query(`SELECT lead_role FROM leads WHERE tg_id = $1`, [tgId])).rows[0]?.lead_role;
  const wins = async (roles: string[] | null) => (await db.query(
    `SELECT w.id, CASE WHEN w.prize_type = 'usd' THEN regexp_replace(w.prize_name, '^Кешбэк ', '') ELSE w.prize_name END AS prize, CASE WHEN w.prize_type = 'usd' THEN '' ELSE w.prize_icon END AS icon, w.tokens AS n, w.spins, d.first_name AS name FROM points_spins w JOIN leads d ON d.tg_id = w.tg_id
      WHERE w.prize_type <> 'none' AND NOT w.box AND ($1::text[] IS NULL OR coalesce(d.lead_role, 'lead') = ANY($1)) AND d.removed_at IS NULL AND d.banned_at IS NULL
      ORDER BY w.id DESC LIMIT 20`, [roles])).rows;
  let won = await wins(role === 'admin' ? null : ['lead']);
  if (!won.length && ['streamer', 'analyst'].includes(role)) won = await wins(['streamer', 'analyst']);
  const live = won
    .map((x: any) => ({ id: x.id, icon: x.icon, prize: giftName(...((t: string) => { const i = t.indexOf(' — '); return (i < 0 ? [t, ''] : [t.slice(0, i), t.slice(i + 3)]) as [string, string]; })(String(x.prize ?? ''))), n: x.n, spins: x.spins, name: (String(x.name ?? '').trim().split(/\s+/)[0] ?? '').replace(/[@./:]/g, '').slice(0, 14) || 'Клиент' }));
  return {
    en: await shopEn(), id: it.id, name: it.name, descr: it.descr, price: it.price, balance, live, ver: wheelVer(it, z),
    free: !!it.free, freeLeft: it.free ? await freeLeft(tgId) : 0, bonus: await bonusLeft(tgId, it.id), minPayout: (await refRates()).minPayout,
    review: await reviewBonus(tgId),
    lessons: { reg: await lessonReg(tgId), tok: LESSON_TOK, all: LESSON_COUNT, paid: Number((await db.query(`SELECT count(*) AS n FROM lesson_progress WHERE tg_id = $1 AND tokens > 0`, [tgId])).rows[0].n) },
    lock: rank < it.rank ? s.ranks[Math.min(it.rank, s.ranks.length - 1)].name : null,
    prizes: z.map(({ type, icon, name, short, color, n, p }) => ({ type, icon, name, short, color, n, p })),
  };
}
/**
 * Подарок за каждый день (29.12): 6 дней подряд — токены по нарастающей, на 7-й — мистический бокс. Пропустил день — с первого; после бокса — новая неделя.
 * День — по Киеву. Кому: зарегистрированным на Pocket Option (LESSON_REG), пока магазин закрыт — только команде. Настройки — app_settings.daily_settings.
 * Бокс — строка в points_spins с box: токены, $ и Free Spin попадают на балансы так же, как выигрыш колеса, товар — в «Запросы».
 */
type DailySettings = { on: boolean; days: number[]; prizes: Prize[] };
const KDAY = `(now() AT TIME ZONE 'Europe/Kyiv')::date`;
async function dailySettings(): Promise<DailySettings> {
  const v = (await db.query(`SELECT value FROM app_settings WHERE key = 'daily_settings'`)).rows[0]?.value;
  return v ? (JSON.parse(v) as DailySettings) : { on: false, days: [1, 2, 3, 4, 5, 6], prizes: [] };
}
const wheelId = async (): Promise<number> => (await db.query(`SELECT id FROM points_items WHERE kind = 'wheel' AND active ORDER BY sort, id LIMIT 1`)).rows[0]?.id ?? 0;
/** Что показать клиенту сегодня: n — день серии, done — уже забрал. null — подарков нет (выключены, не зарегистрирован, магазин закрыт) */
export async function dailyOf(tgId: number) {
  const s = await dailySettings();
  if (!s.on) return null;
  const r = (await db.query(
    `SELECT ${LESSON_REG('d')} AND d.banned_at IS NULL AND ($2 OR d.lead_role IN ('admin', 'streamer', 'analyst')) AS ok, ${KDAY}::text AS day, c.n, c.day = ${KDAY} AS done, c.day = ${KDAY} - 1 AS prev
       FROM leads d LEFT JOIN LATERAL (SELECT n, day FROM daily_claims WHERE tg_id = d.tg_id ORDER BY day DESC LIMIT 1) c ON true WHERE d.tg_id = $1`, [tgId, (await pointsSettings()).open])).rows[0];
  if (!r?.ok) return null;
  return { day: r.day as string, days: s.days, n: r.done ? r.n as number : r.prev ? (r.n % 7) + 1 : 1, done: !!r.done, box: [...new Set(s.prizes.map((z) => z.type))] };
}
// Ответ на «Забрать» / «Открыть бокс» — по сохранённой строке: повторный запрос (не дошёл ответ) покажет тот же подарок
async function dailyGift(tgId: number, day: string) {
  const r = (await db.query(
    `SELECT c.n, c.tokens, w.prize_type AS type, w.prize_name AS name, w.prize_icon AS icon, w.tokens AS tok, w.usd::float AS usd, w.spins, w.item_id, o.status = 'done' AS auto
       FROM daily_claims c LEFT JOIN points_spins w ON w.id = c.spin_id LEFT JOIN points_orders o ON o.spin_id = w.id WHERE c.tg_id = $1 AND c.day = $2`, [tgId, day])).rows[0];
  return { n: r.n, tokens: r.tokens, prize: r.type ? { type: r.type, name: r.name, icon: r.icon, n: r.tok || r.usd || r.spins, auto: !!r.auto, wheel: r.type === 'spin' ? r.item_id : 0 } : null, en: r.type === 'item' ? await shopEn() : undefined };
}

// Покупки, прокруты, обмен и вывод одного клиента — строго по очереди (общий замок с выводом $ в referral.ts)
const spending = moneyLock;

/**
 * Английские версии текстов магазина, которые пишет админ (товары, описания, варианты, подписи на колесе, ранги, бонусы рангов):
 * русский текст → английский. Готовые — SHOP_EN, остальное вписывают в Office → Магазин → English (app_settings.shop_en, важнее готовых).
 */
const SHOP_EN: Record<string, string> = {
  'Новичок': 'Rookie', 'Бронза': 'Bronze', 'Серебро': 'Silver', 'Золото': 'Gold', 'Диамант': 'Diamond',
  'разбор с трейдером раз в месяц': 'monthly review with a trader', 'VIP-чат и худи': 'VIP chat and hoodie',
  'Анализ без паузы на 24 ч': 'Analysis with no wait for 24 h', 'Билет в розыгрыш $500': '$500 giveaway ticket',
  'Разбор сделок с трейдером, 15 мин': 'Trade review with a trader, 15 min', 'Кешбэк $25 на счёт': '$25 cashback to your account',
  'VIP-чат на месяц': 'VIP chat for a month', 'Худи Hunter AI': 'Hunter AI hoodie', 'Колесо фортуны': 'Wheel of Fortune',
  'Крутите колесо и забирайте подарки': 'Spin the wheel and win prizes',
  'Кешбэк на баланс Pocket Option': 'Cashback to your Pocket Option balance',
  'После обмена в течении 30 минут средства будут зачислены на ваш аккаунт Pocket Option привязанный к боту.': 'Within 30 minutes after the exchange, the money will be credited to your Pocket Option account linked to the bot.',
  'Разбор 15 минут': '15 min review', 'VIP-чат месяц': 'VIP chat 1 month', '24 часа без паузы': '24 h no wait', 'Без выигрыша': 'No prize',
  'Копитрейдинг с опытным трейдером': 'Copy trading with an experienced trader',
  'Старт от 300$ (балансе). Длительность 7 дней.': 'Starts from a $300 balance. Lasts 7 days.',
};
// «Кешбэк $50» и подобное переводится само
const autoEn = (t: string): string | null => {
  const m = /^кешб[эе]к(?: на)?\s*(\$\s*[\d.,]+|[\d.,]+\s*\$)$/i.exec(t.trim());
  return m ? 'Cashback $' + m[1].replace(/[\s$]/g, '') : null;
};
const ownEn = async (): Promise<Record<string, string>> => {
  try { return JSON.parse((await db.query(`SELECT value FROM app_settings WHERE key = 'shop_en'`)).rows[0]?.value ?? '{}'); } catch { return {}; }
};
/** Все тексты магазина от админа, где есть русские буквы, с переводом (en пусто — перевода нет) */
async function shopTexts(): Promise<{ ru: string; en: string; own: boolean; where: string }[]> {
  const own = await ownEn();
  const out = new Map<string, { ru: string; en: string; own: boolean; where: string }>();
  const add = (v: unknown, where: string) => {
    const ru = String(v ?? '').trim();
    if (!/[а-яё]/i.test(ru) || out.has(ru)) return;
    out.set(ru, { ru, en: own[ru] ?? SHOP_EN[ru] ?? autoEn(ru) ?? '', own: !!own[ru], where });
  };
  for (const x of (await db.query(`SELECT name, descr, opts, prizes, active FROM points_items ORDER BY sort, id`)).rows) {
    add(x.name, 'Продукт');
    add(x.descr, 'Описание · ' + x.name);
    for (const o of x.opts ?? []) add(o.label, 'Вариант · ' + x.name);
    for (const p of x.prizes ?? []) add(p.short, 'Подпись на колесе');
  }
  for (const r of (await pointsSettings()).ranks) { add(r.name, 'Ранг'); add(r.perk, 'Бонус ранга · ' + r.name); }
  return [...out.values()];
}
/** Словарь для Mini App и сообщений бота: русский текст → английский. Вписанное в Office действует и для удалённых товаров (история) */
async function shopEn(): Promise<Record<string, string>> {
  const m: Record<string, string> = { ...SHOP_EN, ...(await ownEn()) };
  for (const x of await shopTexts()) if (x.en) m[x.ru] = x.en;
  return m;
}
const toEn = (t: string, m: Record<string, string>): string =>
  Object.keys(m).sort((a, b) => b.length - a.length).reduce((a, k) => a.split(k).join(m[k]), t);

/** Магазин клиента для Mini App: суммы в $ не уходят */
export async function pointsOf(tgId: number) {
  const s = await pointsSettings();
  const list = (await ledgers([tgId], s)).get(String(tgId)) ?? [];
  const { pts, balance, rank } = sumUp(list, s);
  const items = (await db.query(`SELECT id, icon, name, descr, price, rank, opts, kind, free FROM points_items WHERE active ORDER BY sort, id`)).rows;
  const ref = s.refOn ? await refBalance(tgId) : 0;
  const hist = lastOf(list.filter((x) => x.n !== 0 || x.kind === 'ret' || x.spin || x.kind.startsWith('box')), 60).map(({ at, n, unit, text, kind, spin }) => ({ at, n, unit, text, kind, spin }));
  return {
    en: await shopEn(), pts, balance, rank, reg: s.reg, ftd: s.ftd, items, history: hist,
    ranks: s.ranks.map(({ icon, name, from, mult, cash, perk }) => ({ icon, name, from, mult, cash, perk })),
    ref: s.refOn && ref > 0 ? { usd: ref, tok: Math.floor(ref * s.refRate), rate: s.refRate } : null,
  };
}
export async function pointsOpen(): Promise<boolean> {
  return (await pointsSettings()).open;
}

/** Mini App */
export async function pointsRoutes(app: FastifyInstance, auth: any): Promise<void> {
  // Кто видит магазин: все, если открыт в настройках; иначе только админы, стримеры и аналитики Mini App (в режиме «смотреть как» X-View-As уже проверен в auth)
  const allowed = async (req: any) => {
    if ((await pointsSettings()).open || req.headers['x-view-as']) return true;
    return !!(await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND lead_role IN ('admin', 'streamer', 'analyst')`, [req.tg!.id])).rowCount;
  };
  app.get('/points', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    return pointsOf(req.tg!.id);
  });
  app.post('/points/buy', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const tgId = req.tg!.id;
    if (spending.has(tgId)) return reply.code(409).send({ error: 'Подождите, предыдущая операция ещё идёт' });
    spending.add(tgId);
    try {
    const it = (await db.query(`SELECT * FROM points_items WHERE id = $1 AND active AND kind = 'item'`, [Number((req.body ?? {}).id) || 0])).rows[0];
    if (!it) return reply.code(400).send({ error: 'Товар больше недоступен' });
    if ((await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL`, [tgId])).rowCount) return reply.code(403).send({ error: 'Покупки недоступны' });
    const s = await pointsSettings();
    const p = await pointsOf(tgId);
    // вариант цены (если у продукта их несколько)
    const opts: any[] = Array.isArray(it.opts) ? it.opts : [];
    const oi = Number((req.body ?? {}).opt);
    const o = opts.length ? opts[Number.isInteger(oi) && oi >= 0 && oi < opts.length ? oi : -1] : { label: '', price: it.price, rank: it.rank };
    if (!o) return reply.code(400).send({ error: 'Выберите вариант' });
    const price = Number(o.price), rank = Number(o.rank) || 0;
    if (p.rank < rank) return reply.code(400).send({ error: `Откроется с ранга «${s.ranks[Math.min(rank, s.ranks.length - 1)].name}»` });
    if (p.balance < price) return reply.code(400).send({ error: `Не хватает ${price - p.balance} ${tokW(price - p.balance)}` });
    const title = it.name + (opts.length ? ' — ' + (String(o.label || '').trim() || price + ' ' + tokW(price)) : '');
    await db.query(
      `INSERT INTO points_orders (tg_id, item_key, item_id, title, price, status, done_at, unit) VALUES ($1, $2, $3, $4, $5, $6, $7, 'tok')`,
      [tgId, 'item' + it.id, it.id, title, price, it.auto ? 'done' : 'new', it.auto ? new Date() : null],
    );
    return { ...(await pointsOf(tgId)), auto: !!it.auto };
    } finally { spending.delete(tgId); }
  });
  app.get('/points/wheel/:id', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    return (await wheelOf(req.tg!.id, Number(req.params.id) || 0)) ?? reply.code(404).send({ error: 'Колесо больше недоступно' });
  });
  // Прокрут: подарок выбирает сервер по вероятностям из Office, экран только докручивает колесо до него
  app.post('/points/wheel/:id/spin', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const tgId = req.tg!.id;
    if (spending.has(tgId)) return reply.code(409).send({ error: 'Подождите, предыдущая операция ещё идёт' });
    spending.add(tgId);
    try {
      const it = (await db.query(`SELECT * FROM points_items WHERE id = $1 AND active AND kind = 'wheel'`, [Number(req.params.id) || 0])).rows[0];
      if (!it) return reply.code(400).send({ error: 'Колесо больше недоступно' });
      if ((await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL`, [tgId])).rowCount) return reply.code(403).send({ error: 'Покупки недоступны' });
      const z = await wheelPrizes(it);
      if (String((req.body ?? {}).ver ?? '') !== wheelVer(it, z)) return reply.code(409).send({ error: 'Колесо обновилось — посмотрите новые подарки и цену', changed: true });
      const free = (req.body as any)?.free === true;
      if (free && (!it.free || (await freeLeft(tgId)) > 0)) return reply.code(409).send({ error: 'Бесплатный прокрут ещё не готов', changed: true });
      const bonus = !free && (req.body as any)?.bonus === true;
      const bonusN = await bonusLeft(tgId, it.id);
      if (bonus && bonusN < 1) return reply.code(409).send({ error: 'Free Spin закончились', changed: true });
      const price = free || bonus ? 0 : it.price;
      const s = await pointsSettings();
      const me = sumUp((await ledgers([tgId], s)).get(String(tgId)) ?? [], s);
      if (!free && !bonus && me.rank < it.rank) return reply.code(400).send({ error: `Откроется с ранга «${s.ranks[Math.min(it.rank, s.ranks.length - 1)].name}»` });
      if (me.balance < price) return reply.code(400).send({ error: `Не хватает ${price - me.balance} ${tokW(price - me.balance)}` });
      const w = z.map((x) => Math.round(x.p * 1000));
      const total = w.reduce((a, x) => a + x, 0);
      if (total !== 100000) return reply.code(400).send({ error: 'Колесо ещё не настроено' });
      let r = randomInt(total), k = 0;
      while (r >= w[k]) r -= w[k++];
      const win = z[k];
      const c = await db.connect();
      try {
        await c.query('BEGIN');
        const sp = await c.query(
          `INSERT INTO points_spins (tg_id, item_id, price, title, prize_type, prize_name, prize_icon, tokens, usd, free, spins, bonus) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [tgId, it.id, price, it.name, win.type, win.name, win.icon, win.type === 'tok' ? win.n : 0, win.type === 'usd' ? win.n : 0, free, win.type === 'spin' ? win.n : 0, bonus]);
        if (win.type === 'item') await c.query(
          `INSERT INTO points_orders (tg_id, item_key, item_id, title, price, status, done_at, unit, spin_id) VALUES ($1,$2,$3,$4,0,$5,$6,'tok',$7)`,
          [tgId, 'item' + win.item_id, win.item_id, win.name, win.auto ? 'done' : 'new', win.auto ? new Date() : null, sp.rows[0].id]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
      return { i: k, auto: win.auto, bonus: bonusN - (bonus ? 1 : 0) + (win.type === 'spin' ? win.n : 0), balance: me.balance - price + (win.type === 'tok' ? win.n : 0), freeLeft: free ? FREE_MS : it.free ? await freeLeft(tgId) : 0 };
    } finally { spending.delete(tgId); }
  });
  // Подарок за вход: день 1–6 — токены, 7-й — бокс, подарок выбирает сервер по вероятностям из Office
  app.post('/daily/claim', { preHandler: auth }, async (req: any, reply) => {
    const tgId = req.tg!.id;
    if (spending.has(tgId)) return reply.code(409).send({ error: 'Подождите, предыдущая операция ещё идёт' });
    spending.add(tgId);
    try {
      const d = await dailyOf(tgId);
      if (!d) return reply.code(400).send({ error: 'Подарки за вход сейчас недоступны' });
      if (d.done) return await dailyGift(tgId, d.day);
      let win: PrizeView | null = null;
      const wheel = await wheelId();
      if (d.n === 7) {
        // Скрыли колесо или удалили товар — этот подарок не разыгрываем, шансы остальных сохраняют пропорции
        let z = (await wheelPrizes(await dailySettings())).filter((x) => x.type !== 'none' && (x.type !== 'spin' || wheel));
        if (!z.length) z = [{ type: 'tok', p: 100, n: 5, color: '', short: '', item_id: 0, label: '', icon: '', name: `+5 ${tokW(5)}`, val: 5, auto: true }];
        const w = z.map((x) => Math.round(x.p * 1000));
        let r = randomInt(w.reduce((a, x) => a + x, 0)), k = 0;
        while (r >= w[k]) r -= w[k++];
        win = z[k];
      }
      const c = await db.connect();
      try {
        await c.query('BEGIN');
        const row = await c.query(`INSERT INTO daily_claims (tg_id, day, n, tokens) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING n`, [tgId, d.day, d.n, d.n < 7 ? d.days[d.n - 1] : 0]);
        if (win && row.rowCount) {
          const sp = (await c.query(
            `INSERT INTO points_spins (tg_id, item_id, price, title, prize_type, prize_name, prize_icon, tokens, usd, spins, box) VALUES ($1,$2,0,$3,$4,$5,$6,$7,$8,$9,true) RETURNING id`,
            [tgId, win.type === 'spin' ? wheel : 0, BOX, win.type, win.name, win.icon, win.type === 'tok' ? win.n : 0, win.type === 'usd' ? win.n : 0, win.type === 'spin' ? win.n : 0])).rows[0].id;
          await c.query(`UPDATE daily_claims SET spin_id = $3 WHERE tg_id = $1 AND day = $2`, [tgId, d.day, sp]);
          if (win.type === 'item') await c.query(
            `INSERT INTO points_orders (tg_id, item_key, item_id, title, price, status, done_at, unit, spin_id) VALUES ($1,$2,$3,$4,0,$5,$6,'tok',$7)`,
            [tgId, 'item' + win.item_id, win.item_id, win.name, win.auto ? 'done' : 'new', win.auto ? new Date() : null, sp]);
        }
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
      return await dailyGift(tgId, d.day);
    } finally { spending.delete(tgId); }
  });
  // Обмен реферального баланса на токены по курсу из настроек (весь баланс или часть)
  app.post('/points/exchange', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const tgId = req.tg!.id;
    if (spending.has(tgId)) return reply.code(409).send({ error: 'Подождите, предыдущая операция ещё идёт' });
    spending.add(tgId);
    try {
    const s = await pointsSettings();
    if (!s.refOn || !(s.refRate > 0)) return reply.code(400).send({ error: 'Обмен сейчас недоступен' });
    if ((await db.query(`SELECT 1 FROM referral_payouts WHERE tg_id = $1 AND status = 'pending'`, [tgId])).rowCount) return reply.code(409).send({ error: 'Есть заявка на вывод — дождитесь её' });
    const bal = await refBalance(tgId);
    const want = r2(Number((req.body ?? {}).usd ?? bal));
    if (!(bal > 0)) return reply.code(400).send({ error: 'Баланс $ пуст' });
    if (!(want > 0) || want > bal) return reply.code(400).send({ error: 'Сумма больше баланса' });
    const hp = Math.floor(want * s.refRate);
    if (!(hp > 0)) return reply.code(400).send({ error: 'Слишком маленькая сумма для обмена' });
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const p = await c.query(
        `INSERT INTO referral_payouts (tg_id, amount, method, wallet, status, decided_at) VALUES ($1, $2, 'points', $3, 'paid', now()) RETURNING id`,
        [tgId, want, hp + ' ' + tokW(hp)],
      );
      await c.query(`INSERT INTO points_adj (tg_id, hp, kind, unit, usd, payout_id, comment) VALUES ($1, $2, 'ref', 'tok', $3, $4, $5)`, [tgId, hp, want, p.rows[0].id, `Обмен $${want} по курсу ${s.refRate} за $1`]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
    return pointsOf(tgId);
    } finally { spending.delete(tgId); }
  });
  // Промокод: токены сразу, каждый код — один раз на клиента. Перебор: после 10 неверных за 10 минут — пауза
  const misses = new Map<number, number[]>();
  app.post('/points/promo', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const tgId = req.tg!.id;
    if ((await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL`, [tgId])).rowCount) return reply.code(403).send({ error: 'Промокоды недоступны' });
    const code = promoCode((req.body ?? {}).code);
    if (!code) return reply.code(400).send({ error: 'Введите промокод' });
    const bad = (misses.get(tgId) ?? []).filter((t) => t > Date.now() - 600_000);
    if (bad.length >= 10) return reply.code(429).send({ error: 'Слишком много попыток. Попробуйте через 10 минут' });
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      const p = (await c.query(`SELECT *, expires_at IS NOT NULL AND expires_at <= now() AS over FROM promo_codes WHERE code = $1 FOR UPDATE`, [code])).rows[0];
      const fail = async (error: string, miss = false) => {
        await c.query('ROLLBACK');
        if (miss) misses.set(tgId, [...bad, Date.now()]);
        return reply.code(400).send({ error });
      };
      if (!p || !p.active || p.deleted_at) return await fail('Такого промокода нет', true);
      if ((await c.query(`SELECT 1 FROM promo_uses WHERE code_id = $1 AND tg_id = $2`, [p.id, tgId])).rowCount) return await fail('Вы уже использовали этот промокод');
      if (p.over) return await fail('Срок промокода закончился');
      if (p.max_uses != null && Number((await c.query(`SELECT count(*)::int AS n FROM promo_uses WHERE code_id = $1`, [p.id])).rows[0].n) >= p.max_uses) return await fail('Промокод уже разобрали');
      await c.query(`INSERT INTO promo_uses (code_id, tg_id, tokens) VALUES ($1,$2,$3)`, [p.id, tgId, p.tokens]);
      await c.query('COMMIT');
      misses.delete(tgId);
      return { ok: true, tokens: p.tokens };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  });
  // Полный баланс (Профиль → Подробнее): $ — рефералы и денежные призы, токены (если магазин виден), история, вывод
  app.get('/balance', { preHandler: auth }, async (req: any) => {
    const tgId = req.tg!.id;
    const b = await balanceOf(tgId);
    const en = (await db.query('SELECT lang, trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0];
    const rew = (await db.query(`SELECT w.lead_amount::float AS n, w.created_at AS at, d.first_name AS name FROM referral_rewards w JOIN leads d ON d.tg_id = w.tg_id WHERE w.referrer_id = $1 AND w.lead_amount > 0 ORDER BY w.created_at DESC LIMIT 200`, [tgId])).rows;
    const win = (await db.query(`SELECT CASE WHEN box THEN NULL ELSE id END AS spin, box, usd::float AS n, created_at AS at FROM points_spins WHERE tg_id = $1 AND usd > 0 ORDER BY id DESC LIMIT 200`, [tgId])).rows;
    const pay = (await db.query(`SELECT amount::float AS n, created_at AS at, method, status, reject_reason AS reason FROM referral_payouts WHERE tg_id = $1 ORDER BY id DESC LIMIT 200`, [tgId])).rows;
    const s = await pointsSettings();
    const shop = await allowed(req);
    const list = shop ? ((await ledgers([tgId], s)).get(String(tgId)) ?? []) : [];
    return {
      en: await shopEn(),
      usd: b,
      minPayout: (await refRates()).minPayout,
      canPayout: Boolean((await db.query(`SELECT 1 FROM leads d WHERE d.tg_id = $1 AND d.banned_at IS NULL AND ${REF_ALLOWED()}`, [tgId])).rowCount),
      pocketId: en?.trader_id ?? null,
      hist: [
        ...rew.map((x: any) => ({ ...x, kind: 'ref' })), ...win.map((x: any) => ({ ...x, kind: 'win' })),
        ...pay.map((x: any) => ({ ...x, n: -x.n, kind: 'pay' })),
      ].sort((x, y) => new Date(y.at).getTime() - new Date(x.at).getTime()).slice(0, 200),
      tok: shop ? {
        balance: sumUp(list, s).balance, rate: s.refOn ? s.refRate : 0,
        hist: lastOf(list.filter((x) => x.unit === 'tok' && (x.n !== 0 || x.spin || x.kind === 'box')), 200).map(({ at, n, text, kind, spin }) => ({ at, n, text, kind, spin })),
      } : null,
    };
  });
}
/** Промокод к виду, в котором он хранится: без пробелов, заглавными */
const promoCode = (v: unknown) => String(v ?? '').replace(/\s+/g, '').toUpperCase().slice(0, 30);

/** Office: настройки, продукты, запросы, рейтинг (админ) */
export async function pointsOfficeRoutes(app: FastifyInstance, h: { need: Need; str: (v: unknown, max: number) => string }): Promise<void> {
  const admin = h.need('admin');
  const name = (a: string) => `coalesce(nullif(${a}.first_name, ''), '@' || ${a}.username, ${a}.tg_id::text)`;
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_items_seed_1'`)).rowCount) {
    if (!(await db.query(`SELECT 1 FROM points_items LIMIT 1`)).rowCount)
      for (const [i, x] of SEED.entries()) await db.query(`INSERT INTO points_items (icon, name, price, rank, auto, sort) VALUES ($1,$2,$3,$4,$5,$6)`, [x.icon, x.name, x.price, x.rank, x.auto, i]);
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_items_seed_1', '1') ON CONFLICT (key) DO NOTHING`);
  }
  // Разово: цены продуктов из HP в токены (1 токен ≈ $1 кешбэка). Первые продукты — по таблице, остальные — HP ÷ 250
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_tokens_1'`)).rowCount) {
    const tbl: Record<string, number> = { 300: 5, 200: 3, 800: 15, 3000: 25, 2500: 30, 15000: 60 };
    const its = (await db.query(`SELECT id, name, price FROM points_items`)).rows;
    for (const it of its) {
      const seed = SEED.find((x) => x.name === it.name);
      const np = seed && tbl[it.price] !== undefined ? tbl[it.price] : Math.max(1, Math.round(it.price / 250));
      await db.query(`UPDATE points_items SET price = $2 WHERE id = $1`, [it.id, np]);
    }
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_tokens_1', $1) ON CONFLICT (key) DO NOTHING`, [String(its.length)]);
  }

  // Разово: пример колеса из макета, скрытый — владелец ставит свои подарки и шансы и включает «Показывать клиентам»
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_wheel_seed_1'`)).rowCount) {
    const its = (await db.query(`SELECT id, name FROM points_items WHERE kind = 'item'`)).rows;
    const z: Prize[] = [];
    let none = 40;
    const base = { n: 0, item_id: 0, label: '', color: '', short: '' };
    for (const [nm, short, p, color] of [['Худи Hunter AI', 'Худи Hunter AI', 0.5, 'gold'], ['VIP-чат на месяц', 'VIP-чат месяц', 1, 'red'], ['Кешбэк $25 на счёт', '$25 кешбэк', 1, 'green'],
      ['Разбор сделок с трейдером, 15 мин', 'Разбор 15 минут', 2, ''], ['Анализ без паузы на 24 ч', '24 часа без паузы', 8, '']] as [string, string, number, string][]) {
      const x = its.find((y: any) => y.name === nm);
      if (x) z.push({ ...base, type: 'item', item_id: x.id, p, color, short }); else none += p;
    }
    for (const [n, p] of [[10, 2.5], [5, 5], [2, 15], [1, 25]]) z.push({ ...base, type: 'tok', n, p });
    z.push({ ...base, type: 'none', p: none });
    await db.query(`INSERT INTO points_items (icon, name, descr, price, rank, auto, active, kind, prizes, sort) VALUES ('🎡', 'Колесо фортуны', 'Крутите колесо и забирайте подарки', 3, 0, true, false, 'wheel', $1, (SELECT coalesce(max(sort), 0) + 1 FROM points_items))`, [JSON.stringify(z)]);
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_wheel_seed_1', '1') ON CONFLICT (key) DO NOTHING`);
  }

  // Разово: денежные подарки колеса («Кешбэк $25» товаром) — в подарки «Деньги»: копятся на балансе клиента
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_wheel_usd_1'`)).rowCount) {
    let n = 0;
    for (const w of (await db.query(`SELECT * FROM points_items WHERE kind = 'wheel'`)).rows) {
      const view = await wheelPrizes(w);
      const z = (w.prizes as Prize[]).map((p, i) => {
        const m = p.type === 'item' ? /кешб[эе]к[^$]*\$\s*(\d+)/i.exec(view[i].name) : null;
        if (!m) return p;
        n++;
        return { ...p, type: 'usd', n: Number(m[1]), item_id: 0, label: '', short: '' };
      });
      await db.query(`UPDATE points_items SET prizes = $2 WHERE id = $1`, [w.id, JSON.stringify(z)]);
    }
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_wheel_usd_1', $1) ON CONFLICT (key) DO NOTHING`, [String(n)]);
  }

  // Разово (28.12, просьба владельца): крупные деньги на колесе (от $25) — минимальный шанс 0,001 %, освободившееся — в «Пусто»
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_wheel_min_1'`)).rowCount) {
    let n = 0;
    for (const w of (await db.query(`SELECT id, prizes FROM points_items WHERE kind = 'wheel'`)).rows) {
      const z = w.prizes as Prize[], none = z.filter((p) => p.type === 'none');
      const big = z.filter((p) => p.type === 'usd' && p.n >= 25 && p.p > 0.001);
      if (!big.length || !none.length) continue;
      let rest = big.reduce((a, p) => a + Math.round(p.p * 1000) - 1, 0);
      for (const p of big) { console.log(`Колесо: $${p.n} — было ${p.p} %, стало 0,001 %`); p.p = 0.001; n++; }
      none.forEach((p, i) => { const add = Math.ceil(rest / (none.length - i)); rest -= add; p.p = (Math.round(p.p * 1000) + add) / 1000; });
      await db.query(`UPDATE points_items SET prizes = $2 WHERE id = $1`, [w.id, JSON.stringify(z)]);
    }
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_wheel_min_1', $1) ON CONFLICT (key) DO NOTHING`, [String(n)]);
  }
  // Разово (28.12, просьба владельца): мелкие деньги реже ($3 — 0,5 %, $5 — 0,2 %, $10 — 0,05 %), Free Spin 10 → 3 и 5 → 2; освободившееся — в «Пусто»
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'points_wheel_small_1'`)).rowCount) {
    const P: Record<string, number> = { 3: 0.5, 5: 0.2, 10: 0.05 }, FS: Record<string, number> = { 10: 3, 5: 2 };
    let n = 0;
    for (const w of (await db.query(`SELECT id, prizes FROM points_items WHERE kind = 'wheel'`)).rows) {
      const z = w.prizes as Prize[], none = z.filter((p) => p.type === 'none');
      if (!none.length) continue;
      let rest = 0;
      for (const p of z) {
        if (p.type === 'usd' && P[p.n] && p.p > P[p.n]) { console.log(`Колесо: $${p.n} — было ${p.p} %, стало ${P[p.n]} %`); rest += Math.round((p.p - P[p.n]) * 1000); p.p = P[p.n]; n++; }
        else if (p.type === 'spin' && FS[p.n]) { console.log(`Колесо: Free Spin ${p.n} → ${FS[p.n]} (${p.p} %)`); p.n = FS[p.n]; n++; }
      }
      none.forEach((p, i) => { const add = Math.ceil(rest / (none.length - i)); rest -= add; p.p = (Math.round(p.p * 1000) + add) / 1000; });
      await db.query(`UPDATE points_items SET prizes = $2 WHERE id = $1`, [w.id, JSON.stringify(z)]);
      console.log('Колесо, подарки: ' + z.map((p) => `${p.type} ${p.n}: ${p.p}`).join(' · ') + ' = ' + z.reduce((a, p) => a + Math.round(p.p * 1000), 0) / 1000);
    }
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_wheel_small_1', $1) ON CONFLICT (key) DO NOTHING`, [String(n)]);
  }
  // Разово: подарки мистического бокса для начала — владелец меняет их в «Магазин» → «Подарки за вход»
  if (!(await db.query(`SELECT 1 FROM app_settings WHERE key = 'daily_settings'`)).rowCount) {
    const its = (await db.query(`SELECT id, name, opts FROM points_items WHERE kind = 'item' ORDER BY id`)).rows;
    const base = { n: 0, item_id: 0, label: '', color: '', short: '' };
    const z: Prize[] = [[5, 24], [10, 7]].map(([n, p]) => ({ ...base, type: 'tok' as const, n, p }));
    for (const [n, p] of [[1, 12], [2, 6], [3, 2]]) z.push({ ...base, type: 'spin', n, p });
    for (const [n, p] of [[1, 1.5], [3, 0.4]]) z.push({ ...base, type: 'usd', n, p });
    for (const [re, p] of [[/без паузы/i, 4], [/разбор/i, 1.1]] as [RegExp, number][]) {
      const x = its.find((y: any) => re.test(y.name));
      if (x) z.push({ ...base, type: 'item', item_id: x.id, label: x.opts?.[0]?.label ?? '', p });
    }
    z.unshift({ ...base, type: 'tok', n: 3, p: Math.round(100000 - z.reduce((a, x) => a + x.p * 1000, 0)) / 1000 });
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('daily_settings', $1) ON CONFLICT (key) DO NOTHING`, [JSON.stringify({ on: true, days: [1, 2, 3, 4, 5, 6], prizes: z })]);
  }
  {
    const d = await dailySettings();
    const its = (await db.query(`SELECT name, price, opts, auto, active FROM points_items WHERE kind <> 'wheel' ORDER BY sort, id`)).rows;
    console.log('Колесо, товары магазина: ' + its.map((x: any) => `${x.name} [${x.opts?.length ? x.opts.map((o: any) => `${o.label}: ${o.price}`).join(', ') : x.price} ток.; ${x.auto ? 'авто' : 'вручную'}${x.active ? '' : '; скрыт'}]`).join(' · '));
    console.log(`Колесо, бокс за вход: ${d.on ? 'включён' : 'выключен'}, дни ${d.days.join('/')}, подарки: ` + (await wheelPrizes(d)).map((p) => `${p.name} ${p.p} %`).join(' · '));
  }
  // «Подарки за вход»: токены по дням и содержимое бокса + сколько уже забрали
  const dailyInfo = async () => ({
    ...(await dailySettings()),
    stat: (await db.query(
      `SELECT count(*) FILTER (WHERE c.day = ${KDAY})::int AS today, count(DISTINCT c.tg_id)::int AS clients, coalesce(sum(c.tokens), 0)::int AS tokens,
              count(c.spin_id)::int AS boxes, coalesce(sum(w.tokens), 0)::int AS box_tok, coalesce(sum(w.usd), 0)::float AS box_usd, coalesce(sum(w.spins), 0)::int AS box_spins
         FROM daily_claims c JOIN leads d ON d.tg_id = c.tg_id LEFT JOIN points_spins w ON w.id = c.spin_id
        WHERE coalesce(d.lead_role, 'lead') = 'lead' AND date_trunc('month', c.day) = date_trunc('month', ${KDAY})`)).rows[0],
  });
  app.get('/points/daily', { preHandler: admin }, dailyInfo);
  app.put('/points/daily', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const days = (Array.isArray(b.days) ? b.days : []).map((x: unknown) => Math.round(Number(x)));
    if (days.length !== 6 || days.some((n: number) => !(n > 0 && n <= 1e6))) return reply.code(400).send({ error: 'Токены за каждый из 6 дней — от 1' });
    const z = await prizesBody(b.prizes, true);
    if (typeof z === 'string') return reply.code(400).send({ error: z });
    if (z.some((x) => x.type === 'spin') && !(await wheelId())) return reply.code(400).send({ error: 'Free Spin крутят на колесе, а включённого колеса сейчас нет' });
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('daily_settings', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify({ on: !!b.on, days, prizes: z })]);
    return dailyInfo();
  });
  await tokensToZero().catch((e) => console.log('Колесо: минус токенов не убран', e));
  await wheelTotals().catch((e) => console.log('Колесо: итоги не посчитаны', e));

  // Промокоды (вкладка «Промокоды»)
  app.get('/points/promos', { preHandler: admin }, async () =>
    (await db.query(
      `SELECT p.id, p.code, p.tokens, p.max_uses, p.expires_at, p.active, p.note, p.created_at, s.name AS by_name, p.expires_at IS NOT NULL AND p.expires_at <= now() AS over,
              (SELECT count(*)::int FROM promo_uses u WHERE u.code_id = p.id) AS used, (SELECT coalesce(sum(tokens), 0)::int FROM promo_uses u WHERE u.code_id = p.id) AS given
         FROM promo_codes p LEFT JOIN staff s ON s.id = p.created_by WHERE p.deleted_at IS NULL ORDER BY p.id DESC`)).rows);
  app.post('/points/promos', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const code = promoCode(b.code), tokens = Math.round(Number(b.tokens));
    const max = b.max_uses ? Math.round(Number(b.max_uses)) : null, days = b.days ? Number(b.days) : null;
    if (!/^[A-ZА-ЯЁ0-9_-]{3,30}$/.test(code)) return reply.code(400).send({ error: 'Код — от 3 до 30 знаков: буквы, цифры, «-» и «_»' });
    if (!(tokens > 0 && tokens <= 1e6)) return reply.code(400).send({ error: 'Укажите, сколько токенов даёт код' });
    if (max !== null && !(max > 0 && max <= 1e7)) return reply.code(400).send({ error: 'Сколько раз можно использовать — больше 0 или пусто' });
    if (days !== null && !(days > 0 && days <= 3650)) return reply.code(400).send({ error: 'Срок в днях — больше 0 или пусто' });
    const r = await db.query(
      `INSERT INTO promo_codes (code, tokens, max_uses, expires_at, note, created_by) VALUES ($1,$2,$3, CASE WHEN $4::float IS NULL THEN NULL ELSE now() + $4::float * interval '1 day' END, $5, $6) ON CONFLICT (code) DO NOTHING RETURNING id`,
      [code, tokens, max, days, h.str(b.note, 120).trim(), me.id]);
    if (!r.rowCount) return reply.code(409).send({ error: 'Такой промокод уже есть' });
    return { id: r.rows[0].id };
  });
  app.patch<{ Params: { id: string } }>('/points/promos/:id', { preHandler: admin }, async (req, reply) => {
    const r = await db.query(`UPDATE promo_codes SET active = $2 WHERE id = $1 AND deleted_at IS NULL`, [Number(req.params.id), !!(req.body as any)?.active]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Промокод не найден' });
  });
  app.delete<{ Params: { id: string } }>('/points/promos/:id', { preHandler: admin }, async (req, reply) => {
    const id = Number(req.params.id);
    // Строка остаётся: по ней считаются уже выданные клиентам токены. Код переименован («HUNTER#12»), чтобы такой же можно было создать снова
    const r = await db.query(`UPDATE promo_codes SET deleted_at = now(), active = false, code = code || '#' || id WHERE id = $1 AND deleted_at IS NULL`, [id]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Промокод не найден' });
  });
  app.get<{ Params: { id: string } }>('/points/promos/:id/uses', { preHandler: admin }, async (req) =>
    (await db.query(
      `SELECT u.tg_id, ${name('d')} AS lead_name, d.username, s.name AS owner_name, u.tokens, u.created_at FROM promo_uses u JOIN leads d ON d.tg_id = u.tg_id
         LEFT JOIN staff s ON s.id = d.owner_id WHERE u.code_id = $1 ORDER BY u.created_at DESC LIMIT 1000`, [Number(req.params.id)])).rows);

  // Вкладка English: тексты магазина и их перевод
  app.get('/points/en', { preHandler: admin }, async () => shopTexts());
  app.put('/points/en', { preHandler: admin }, async (req, reply) => {
    const b = ((req.body ?? {}) as { items?: { ru: string; en: string }[] }).items;
    if (!Array.isArray(b) || b.length > 500) return reply.code(400).send({ error: 'Нет данных' });
    const own = await ownEn();
    for (const x of b) {
      const ru = h.str(x?.ru, 300).trim(), en = h.str(x?.en, 300).trim();
      if (!ru) continue;
      if (!en || en === (SHOP_EN[ru] ?? autoEn(ru))) delete own[ru]; else own[ru] = en;
    }
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('shop_en', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify(own)]);
    return shopTexts();
  });
  // В лог деплоя: тексты магазина, у которых ещё нет английской версии
  await payOldReviews();
  for (const x of await shopTexts()) if (!x.en) console.log('Магазин EN нет: ' + JSON.stringify([x.where, x.ru]));

  app.get('/points/settings', { preHandler: admin }, async () => pointsSettings());
  app.put('/points/settings', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const num = (v: unknown, max: number) => { const n = Number(v); return n >= 0 && n <= max ? r2(n) : NaN; };
    const s: PointsSettings = {
      v: 2, open: !!b.open, ptsUsd: num(b.ptsUsd, 1e4), reg: num(b.reg, 1e6), ftd: num(b.ftd, 1e6), refOn: !!b.refOn, refRate: num(b.refRate, 1e4),
      ranks: Array.isArray(b.ranks) ? b.ranks.slice(0, 12).map((r: any, i: number) => ({
        key: h.str(r.key, 30) || 'r' + i, icon: h.str(r.icon, 8), name: h.str(r.name, 30).trim(), from: Math.round(Number(r.from)), mult: r2(Number(r.mult)), cash: r2(Number(r.cash)), perk: h.str(r.perk, 120).trim(),
      })) : [],
    };
    if ([s.ptsUsd, s.reg, s.ftd, s.refRate].some((x) => Number.isNaN(x)) || !(s.ptsUsd > 0)) return reply.code(400).send({ error: 'Проверьте числа: от 0, поинтов за $1 — больше 0' });
    if (!s.ranks.length || s.ranks.some((r) => !r.name || !(r.from >= 0) || !(r.mult > 0 && r.mult <= 20) || !(r.cash >= 0 && r.cash <= 100))) return reply.code(400).send({ error: 'У ранга нужны название, порог от 0, кешбэк 0–100 % и множитель больше 0' });
    s.ranks.sort((a, b) => a.from - b.from);
    s.ranks[0].from = 0;
    const before = await pointsSettings();
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('points_settings', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [JSON.stringify(s)]);
    return { ...s, zeroed: await keepNotNegative(before, s) };
  });

  app.get('/points/items', { preHandler: admin }, async () =>
    (await db.query(`SELECT i.*, CASE WHEN i.kind = 'wheel' THEN (SELECT count(*)::int FROM points_spins w WHERE w.item_id = i.id AND NOT w.box AND (i.sold_from IS NULL OR w.created_at > i.sold_from)) ELSE (SELECT count(*)::int FROM points_orders o WHERE o.item_id = i.id AND o.status <> 'rejected' AND o.spin_id IS NULL AND (i.sold_from IS NULL OR o.created_at > i.sold_from)) END AS sold FROM points_items i ORDER BY i.sort, i.id`)).rows);
  const itemBody = (b: Record<string, any>) => {
    // несколько цен: [{label, price, rank}] — от 2 вариантов; цена и ранг продукта = наименьшие из них
    let opts = (Array.isArray(b.opts) ? b.opts : []).slice(0, 10).map((o: any) => ({
      label: h.str(o?.label, 60).trim(), price: Math.round(Number(o?.price)), rank: Math.max(0, Math.round(Number(o?.rank) || 0)),
    })).filter((o: any) => o.price > 0);
    let price = Math.round(Number(b.price)), rank = Math.max(0, Math.round(Number(b.rank) || 0));
    if (opts.length < 2) { if (opts.length === 1) { price = opts[0].price; rank = opts[0].rank; } opts = []; }
    else { price = Math.min(...opts.map((o: any) => o.price)); rank = Math.min(...opts.map((o: any) => o.rank)); }
    return { icon: h.str(b.icon, 8).trim() || '🎁', name: h.str(b.name, 80).trim(), descr: h.str(b.descr, 300).trim(), price, rank, auto: !!b.auto, active: b.active !== false, opts: JSON.stringify(opts) };
  };
  // Подарки колеса: проверяем и приводим к виду для базы; строка — ошибка
  const prizesBody = async (v: unknown, box = false): Promise<Prize[] | string> => {
    const list = Array.isArray(v) ? v : [];
    if (box ? list.length < 1 || list.length > 20 : list.length < 4 || list.length > 16) return box ? 'В боксе должно быть от 1 до 20 подарков' : 'На колесе должно быть от 4 до 16 подарков';
    const its = new Map<number, any>((await db.query(`SELECT id, opts FROM points_items WHERE kind = 'item'`)).rows.map((x: any) => [x.id, x]));
    const out: Prize[] = [];
    for (const [i, z] of list.entries()) {
      const type = z?.type === 'item' ? 'item' : z?.type === 'tok' ? 'tok' : z?.type === 'usd' ? 'usd' : z?.type === 'spin' ? 'spin' : 'none';
      const p = Math.round(Number(z?.p) * 1000) / 1000, n = type === 'usd' ? r2(Number(z?.n) || 0) : Math.round(Number(z?.n) || 0), id = Number(z?.item_id) || 0;
      if (box && type === 'none') return `Подарок ${i + 1}: бокс не бывает пустым — выберите подарок`;
      if (!(p > 0 && p <= 100)) return `Подарок ${i + 1}: вероятность — от 0,001 до 100 %`;
      if (type === 'tok' && !(n > 0 && n <= 1e6)) return `Подарок ${i + 1}: укажите, сколько токенов`;
      if (type === 'usd' && !(n > 0 && n <= 10000)) return `Подарок ${i + 1}: укажите сумму в $`;
      if (type === 'spin' && !(n > 0 && n <= 20)) return `Подарок ${i + 1}: Free Spin — от 1 до 20`;
      const x = its.get(id);
      if (type === 'item' && !x) return `Подарок ${i + 1}: выберите товар`;
      const label = type === 'item' ? h.str(z.label, 60) : '';
      if (label && !(x.opts ?? []).some((o: any) => o.label === label)) return `Подарок ${i + 1}: такого варианта товара больше нет`;
      out.push({ type, p, color: COLORS.includes(z?.color) ? z.color : '', short: type === 'item' ? h.str(z?.short, 24).trim() : '', n: type === 'tok' || type === 'usd' || type === 'spin' ? n : 0, item_id: type === 'item' ? id : 0, label });
    }
    // Прокруты выигрывают новые прокруты: больше 0,5 в среднем — колесо раздаёт слишком много
    if (!box && out.reduce((a, z) => a + (z.type === 'spin' ? z.p * z.n : 0), 0) > 50) return 'Слишком много Free Spin: в среднем за один прокрут должно выпадать не больше 0,5. Уменьшите шанс или количество';
    const sum = out.reduce((a, z) => a + Math.round(z.p * 1000), 0);
    return sum === 100000 ? out : `Сумма вероятностей должна быть 100 %, сейчас ${String(sum / 1000).replace('.', ',')} %`;
  };
  app.post('/points/items', { preHandler: admin }, async (req, reply) => {
    const x = itemBody((req.body ?? {}) as Record<string, any>);
    const wheel = (req.body as any)?.kind === 'wheel';
    const z = wheel ? await prizesBody((req.body as any).prizes) : [];
    if (typeof z === 'string') return reply.code(400).send({ error: z });
    if (wheel) { x.opts = '[]'; x.auto = true; }
    if (!x.name || !(x.price > 0)) return reply.code(400).send({ error: 'Нужны название и цена больше 0' });
    const r = await db.query(`INSERT INTO points_items (icon, name, descr, price, rank, auto, active, opts, kind, prizes, free, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,(SELECT coalesce(max(sort), 0) + 1 FROM points_items)) RETURNING id`,
      [x.icon, x.name, x.descr, x.price, x.rank, x.auto, x.active, x.opts, wheel ? 'wheel' : 'item', JSON.stringify(z), (req.body as any)?.free !== false]);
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
    const cur = (await db.query(`SELECT kind FROM points_items WHERE id = $1`, [Number(req.params.id)])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Продукт не найден' });
    if (cur.kind === 'wheel') {
      const z = await prizesBody(b.prizes);
      if (typeof z === 'string') return reply.code(400).send({ error: z });
      await db.query(`UPDATE points_items SET icon=$2, name=$3, descr=$4, price=$5, rank=$6, active=$7, prizes=$8, free=$9 WHERE id=$1`, [Number(req.params.id), x.icon, x.name, x.descr, x.price, x.rank, x.active, JSON.stringify(z), b.free !== false]);
      return { ok: true };
    }
    await db.query(`UPDATE points_items SET icon=$2, name=$3, descr=$4, price=$5, rank=$6, auto=$7, active=$8, opts=$9 WHERE id=$1`, [Number(req.params.id), x.icon, x.name, x.descr, x.price, x.rank, x.auto, x.active, x.opts]);
    return { ok: true };
  });
  // «Куплено» с нуля: сами покупки и балансы клиентов не трогаются. id = all — у всех продуктов
  app.post<{ Params: { id: string } }>('/points/items/:id/reset-sold', { preHandler: admin }, async (req, reply) => {
    const all = req.params.id === 'all', id = all ? null : Number(req.params.id);
    if (!all && !Number.isInteger(id)) return reply.code(400).send({ error: 'Продукт не найден' });
    const r = await db.query(`UPDATE points_items SET sold_from = now() WHERE $1::int IS NULL OR id = $1`, [id]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Продукт не найден' });
  });
  app.delete<{ Params: { id: string } }>('/points/items/:id', { preHandler: admin }, async (req, reply) => {
    const id = Number(req.params.id);
    if ((await db.query(`SELECT 1 FROM points_orders WHERE item_id = $1`, [id])).rowCount) return reply.code(409).send({ error: 'Продукт уже покупали — его можно только скрыть' });
    if ((await db.query(`SELECT 1 FROM points_spins WHERE item_id = $1`, [id])).rowCount) return reply.code(409).send({ error: 'Колесо уже крутили — его можно только скрыть' });
    if ((await db.query(`SELECT 1 FROM points_items WHERE kind = 'wheel' AND prizes @> $1::jsonb`, [JSON.stringify([{ item_id: id }])])).rowCount) return reply.code(409).send({ error: 'Продукт — подарок в «Колесе фортуны». Сначала уберите его из колеса или просто скройте' });
    if ((await dailySettings()).prizes.some((z) => z.type === 'item' && z.item_id === id)) return reply.code(409).send({ error: 'Продукт — подарок в мистическом боксе. Сначала уберите его из бокса или просто скройте' });
    await db.query(`DELETE FROM points_items WHERE id = $1`, [id]);
    return { ok: true };
  });

  app.get('/points/pending', { preHandler: admin }, async () => {
    // goods — новые запросы товаров, pays — заявки на вывод $ (обе части — в «Запросах»)
    const r = (await db.query(`SELECT (SELECT count(*)::int FROM points_orders WHERE status = 'new') AS goods, (SELECT count(*)::int FROM referral_payouts WHERE status = 'pending') AS pays`)).rows[0];
    return { n: r.goods + r.pays, goods: r.goods, pays: r.pays };
  });
  app.get<{ Querystring: { status?: string } }>('/points/orders', { preHandler: admin }, async (req) => {
    const st = ['new', 'done', 'rejected', 'all'].includes(String(req.query.status)) ? String(req.query.status) : 'new';
    return (await db.query(
      `SELECT o.id, o.tg_id, ${name('d')} AS lead_name, d.username, d.trader_id, s.name AS owner_name, o.title, o.price, o.status, o.answer, o.spin_id, (SELECT w.box FROM points_spins w WHERE w.id = o.spin_id) AS box,
              o.created_at, o.done_at, b.name AS done_name, i.auto
         FROM points_orders o JOIN leads d ON d.tg_id = o.tg_id LEFT JOIN staff s ON s.id = d.owner_id LEFT JOIN staff b ON b.id = o.done_by
         LEFT JOIN points_items i ON i.id = o.item_id
        WHERE o.hidden_at IS NULL AND ($1 = 'all' OR o.status = $1) ORDER BY o.id DESC LIMIT 500`, [st])).rows;
  });
  // Удалить запрос из списка. Необработанный при этом отменяется: токены возвращаются клиенту (иначе остался бы и без токенов, и без товара), без сообщения в бота
  app.delete<{ Params: { id: string } }>('/points/orders/:id', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const r = await db.query(
      `UPDATE points_orders SET hidden_at = now(), hidden_by = $2, done_by = CASE WHEN status = 'new' THEN $2 ELSE done_by END, done_at = CASE WHEN status = 'new' THEN now() ELSE done_at END,
              status = CASE WHEN status = 'new' THEN 'rejected' ELSE status END WHERE id = $1 AND hidden_at IS NULL`, [Number(req.params.id), me.id]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Запрос не найден' });
  });
  // Очистить список: только обработанные (выполненные, отклонённые или и те и другие) товары и выплаты, новые остаются
  app.post('/points/orders/clear', { preHandler: admin }, async (req) => {
    const me = (req as any).staff as { id: number };
    const st = String((req.body as any)?.status ?? 'all');
    const r = await db.query(`UPDATE points_orders SET hidden_at = now(), hidden_by = $2 WHERE hidden_at IS NULL AND status <> 'new' AND ($1 = 'all' OR status = $1)`, [st, me.id]);
    const p = await db.query(`UPDATE referral_payouts SET hidden_at = now(), hidden_by = $2 WHERE hidden_at IS NULL AND status <> 'pending' AND ($1 = 'all' OR status = $1)`, [st === 'done' ? 'paid' : st, me.id]);
    return { n: (r.rowCount ?? 0) + (p.rowCount ?? 0) };
  });
  app.post<{ Params: { id: string } }>('/points/orders/:id/decide', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const action = b.action === 'done' ? 'done' : b.action === 'reject' ? 'rejected' : null;
    if (!action) return reply.code(400).send({ error: 'Неизвестное действие' });
    const answer = h.str(b.answer, 300).trim();
    if (action === 'rejected' && !answer) return reply.code(400).send({ error: 'Укажите причину: её увидит клиент' });
    const r = (await db.query(
      `UPDATE points_orders SET status = $2, answer = nullif($3, ''), done_by = $4, done_at = now() WHERE id = $1 AND status = 'new' RETURNING tg_id, title, price, spin_id, (SELECT w.box FROM points_spins w WHERE w.id = points_orders.spin_id) AS box`,
      [Number(req.params.id), action, answer, me.id])).rows[0];
    if (!r) return reply.code(409).send({ error: 'Запрос уже обработан' });
    const en = (await db.query('SELECT lang FROM leads WHERE tg_id = $1', [r.tg_id])).rows[0]?.lang === 'en';
    if (en) r.title = toEn(String(r.title), await shopEn());
    const text = r.box
      ? action === 'done'
        ? (en ? `🎁 Your Mystery Box prize «${r.title}» is ready.` : `🎁 Ваш подарок из мистического бокса готов: «${r.title}».`) + (answer ? '\n\n' + answer : '')
        : en ? `Your Mystery Box prize «${r.title}» was rejected: ${answer}.` : `Подарок «${r.title}» из мистического бокса отклонён: ${answer}.`
      : r.spin_id
      ? action === 'done'
        ? (en ? `🎁 Your Wheel of Fortune prize «${r.title}» is ready.` : `🎁 Ваш выигрыш в «Колесе фортуны» готов: «${r.title}».`) + (answer ? '\n\n' + answer : '')
        : en ? `Your Wheel of Fortune prize «${r.title}» was rejected: ${answer}.` : `Выигрыш «${r.title}» в «Колесе фортуны» отклонён: ${answer}.`
      : action === 'done'
      ? (en ? `🎁 Your Hunter Points order «${r.title}» is done.` : `🎁 Ваш заказ «${r.title}» в магазине Hunter Points выполнен.`) + (answer ? '\n\n' + answer : '')
      : en ? `Your Hunter Points order «${r.title}» was rejected: ${answer}. ${r.price} tokens are back on your balance.` : `Заказ «${r.title}» в магазине Hunter Points отклонён: ${answer}. ${r.price} ${tokW(r.price)} вернулись на баланс.`;
    await deliver(String(r.tg_id), text).catch(() => {});
    return { ok: true };
  });

  // Рейтинг: клиенты (без сотрудников и тестовых) по токенам, заработанным за период (месяц YYYY-MM или всё время)
  app.get<{ Querystring: { period?: string } }>('/points/rating', { preHandler: admin }, async (req) => {
    const s = await pointsSettings();
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period ?? '')) ? String(req.query.period) : null;
    const all = await ledgers(null, s);
    const leads = new Map<string, any>((await db.query(
      `SELECT d.tg_id::text AS tg, ${name('d')} AS lead_name, d.username, d.trader_id, s.name AS owner_name
         FROM leads d LEFT JOIN staff s ON s.id = d.owner_id
        WHERE coalesce(d.lead_role, 'lead') = 'lead' AND d.removed_at IS NULL AND d.tg_id::text = ANY($1)`, [[...all.keys()]])).rows.map((x: any) => [x.tg, x]));
    const rows = [];
    for (const [tg, list] of all) {
      const l = leads.get(tg);
      if (!l) continue;
      const t = sumUp(list, s);
      // За месяц: было на начало (start) + получено − потрачено = баланс на конец месяца
      let start = 0;
      const pl = !period ? list : list.filter((x) => {
        const m = kyivMonth(x.at);
        if (m < period && x.unit === 'tok') start += x.n;
        return m === period;
      });
      const tokP = pl.filter((x) => x.unit === 'tok' && x.earn).reduce((a, x) => a + x.n, 0);
      const ptsP = pl.filter((x) => x.unit === 'pts' && x.earn).reduce((a, x) => a + x.n, 0);
      const spent = -pl.filter((x) => x.unit === 'tok' && !x.earn).reduce((a, x) => a + x.n, 0); // покупки, прокруты и ручные списания
      const commP = r2(pl.reduce((a, x) => a + (x.comm ?? 0), 0));
      if (!tokP && !ptsP && !t.pts && !t.balance) continue;
      const r = s.ranks[t.rank];
      rows.push({ tg_id: tg, lead_name: l.lead_name, username: l.username, trader_id: l.trader_id, owner_name: l.owner_name,
        pts: t.pts, ptsP, tokP, start, spent, earned: t.earned, balance: start + tokP - spent, rank: t.rank, cash: r.cash, mult: r.mult, usd: t.usd, comm: t.comm, commP });
    }
    rows.sort((a, b) => b.tokP - a.tokP || b.pts - a.pts);
    return { ranks: s.ranks, rows };
  });
  // Вся история клиента для Office (с суммами депозитов и комиссии)
  app.get<{ Params: { tg: string } }>('/points/client/:tg', { preHandler: admin }, async (req) => {
    const s = await pointsSettings();
    const tg = String(Number(req.params.tg));
    const list = (await ledgers([Number(tg)], s)).get(tg) ?? [];
    let pts = 0;
    const rows = list.map((x) => {
      if (x.unit === 'pts') pts += x.n;
      return { ...x, pts, rank: rankAt(s.ranks, pts) };
    });
    return { ranks: s.ranks, rows: rows.reverse() };
  });
  // Ручное начисление / списание токенов или поинтов (приз, компенсация, штраф)
  app.post('/points/adjust', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const n = Math.round(Number(b.n));
    const unit = b.unit === 'pts' ? 'pts' : 'tok';
    const comment = h.str(b.comment, 200).trim();
    if (!n || Math.abs(n) > 1e7) return reply.code(400).send({ error: 'Укажите число (минус — списать)' });
    if (!comment) return reply.code(400).send({ error: 'Напишите за что — это увидит клиент' });
    const tg = Number(b.tg_id);
    if (!(await db.query(`SELECT 1 FROM leads WHERE tg_id = $1`, [tg])).rowCount) return reply.code(404).send({ error: 'Клиент не найден' });
    await db.query(`INSERT INTO points_adj (tg_id, hp, kind, unit, comment, created_by) VALUES ($1, $2, 'manual', $3, $4, $5)`, [tg, n, unit, comment, me.id]);
    const en = n > 0 && (await db.query('SELECT lang FROM leads WHERE tg_id = $1', [tg])).rows[0]?.lang === 'en';
    if (n > 0) await deliver(String(tg), en ? `🎁 You received ${n} ${unit === 'pts' ? 'point' : 'token'}${n === 1 ? '' : 's'}: ${comment}` : `🎁 Вам начислено ${n} ${unit === 'pts' ? ptsW(n) : tokW(n)}: ${comment}`).catch(() => {});
    return { ok: true };
  });
}
