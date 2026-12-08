import type { FastifyInstance } from 'fastify';
import { db } from './db.js';

/**
 * Hunter Points — программа лояльности (вариант «Ранги охотника»). Пока видна только админам Mini App (lead_role admin,
 * в т. ч. в режиме «смотреть как»): когда правки закончим, открыть всем — POINTS_OPEN = true.
 * Баллы: RATE HP за каждый 1 $ пополнения (FTD и додепы с суммой, только основной Pocket ID) × множитель ранга на момент пополнения.
 * Ранг — от всех HP, набранных за всё время (траты в магазине ранг не уменьшают). Клиенту суммы пополнений не показываем — только HP.
 */
export const POINTS_OPEN = false;
const RATE = 10;
export const RANKS = [
  { key: 'novice', icon: '🌱', name: 'Новичок', from: 0, mult: 1, perk: '' },
  { key: 'bronze', icon: '🥉', name: 'Бронза', from: 5000, mult: 1.2, perk: '' },
  { key: 'silver', icon: '🥈', name: 'Серебро', from: 10000, mult: 1.5, perk: '' },
  { key: 'gold', icon: '🥇', name: 'Золото', from: 30000, mult: 2, perk: 'разбор с трейдером раз в месяц' },
  { key: 'diamond', icon: '💎', name: 'Диамант', from: 50000, mult: 3, perk: 'VIP-чат и худи' },
];
export const ITEMS = [
  { key: 'nopause', icon: '⚡', name: 'Анализ без паузы на 24 ч', price: 300, rank: 0 },
  { key: 'ticket', icon: '🎟', name: 'Билет в розыгрыш $500', price: 200, rank: 0 },
  { key: 'review', icon: '🎯', name: 'Разбор сделок с трейдером, 15 мин', price: 800, rank: 0 },
  { key: 'cashback', icon: '💸', name: 'Кешбэк $25 на счёт', price: 3000, rank: 2 },
  { key: 'vip', icon: '👑', name: 'VIP-чат на месяц', price: 2500, rank: 3 },
  { key: 'hoodie', icon: '🧥', name: 'Худи Hunter AI', price: 15000, rank: 4 },
];
const rankAt = (xp: number) => RANKS.reduce((r, x, i) => (xp >= x.from ? i : r), 0);

/** Баллы клиента: начисления по пополнениям, заказы, баланс, ранг */
export async function pointsOf(tgId: number) {
  const ev = (await db.query(
    `SELECT type, amount::float AS amount, created_at FROM events
      WHERE tg_id = $1 AND type IN ('ftd','dep') AND coalesce(amount, 0) > 0
        AND pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1)
      ORDER BY created_at, id`,
    [tgId],
  )).rows as { type: string; amount: number; created_at: string }[];
  let xp = 0;
  const hist: { at: string; text: string; hp: number }[] = [];
  for (const e of ev) {
    const r = RANKS[rankAt(xp)];
    const hp = Math.round(e.amount * RATE * r.mult);
    xp += hp;
    hist.push({ at: e.created_at, text: e.type === 'ftd' ? 'Первое пополнение' : 'Пополнение счёта', hp });
  }
  const orders = (await db.query(`SELECT id, title, price, status, created_at FROM points_orders WHERE tg_id = $1 ORDER BY id`, [tgId])).rows as
    { id: number; title: string; price: number; status: string; created_at: string }[];
  let spent = 0;
  for (const o of orders) {
    if (o.status === 'rejected') continue;
    spent += o.price;
    hist.push({ at: o.created_at, text: o.title + (o.status === 'new' ? ' · в обработке' : ''), hp: -o.price });
  }
  hist.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  const rank = rankAt(xp);
  return { xp, balance: xp - spent, rank, rate: RATE, ranks: RANKS, items: ITEMS, history: hist.slice(0, 50) };
}

export async function pointsRoutes(app: FastifyInstance, auth: any): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS points_orders (
    id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, item_key TEXT NOT NULL, title TEXT NOT NULL, price INT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), done_at TIMESTAMPTZ, done_by INT)`);
  // Кто видит магазин: пока только админы (в режиме «смотреть как» заголовок X-View-As уже проверен в auth — это тоже админ)
  const allowed = async (req: any) => {
    if (POINTS_OPEN || req.headers['x-view-as']) return true;
    return !!(await db.query(`SELECT 1 FROM leads WHERE tg_id = $1 AND lead_role = 'admin'`, [req.tg!.id])).rowCount;
  };
  app.get('/points', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    return pointsOf(req.tg!.id);
  });
  app.post('/points/buy', { preHandler: auth }, async (req: any, reply) => {
    if (!(await allowed(req))) return reply.code(403).send({ error: 'Магазин пока недоступен' });
    const it = ITEMS.find((x) => x.key === String((req.body ?? {}).key ?? ''));
    if (!it) return reply.code(400).send({ error: 'Нет такого товара' });
    const p = await pointsOf(req.tg!.id);
    if (p.rank < it.rank) return reply.code(400).send({ error: `Откроется с ранга «${RANKS[it.rank].name}»` });
    if (p.balance < it.price) return reply.code(400).send({ error: `Не хватает ${it.price - p.balance} HP` });
    await db.query(`INSERT INTO points_orders (tg_id, item_key, title, price) VALUES ($1,$2,$3,$4)`, [req.tg!.id, it.key, it.name, it.price]);
    return pointsOf(req.tg!.id);
  });
}
