import { moneyLock } from './moneylock.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db.js';
import { config } from './config.js';
import { deliver } from './push.js';
import { teamOf } from './connect.js';
import type { Role } from './auth.js';

type Need = (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** Ставки по умолчанию: пригласившему за друга с первым депозитом и трейдеру (бонусом в зарплату). Меняются в Подключение → Рефералы */
export const REF_LEAD_USD = 5;
export const REF_STAFF_USD = 3;
export const REF_MIN_PAYOUT = 25;
export const REF_TOK = 30;
export async function refRates(): Promise<{ lead: number; staff: number; minPayout: number; tok: number }> {
  const r = (await db.query('SELECT ref_lead::float AS lead, ref_staff::float AS staff, ref_min_payout::float AS min, ref_tok AS tok FROM connect_settings WHERE id = 1')).rows[0];
  return { lead: r && r.lead >= 0 ? Number(r.lead) : REF_LEAD_USD, staff: r && r.staff >= 0 ? Number(r.staff) : REF_STAFF_USD, minPayout: r && r.min >= 0 ? Number(r.min) : REF_MIN_PAYOUT, tok: r && r.tok >= 0 ? Number(r.tok) : REF_TOK };
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => '$' + String(r2(n)).replace('.', ',');

/** Код в ссылке: Telegram ID в 36-ричной записи (короче и не так бросается в глаза) */
export const refCode = (tgId: number | string) => 'ref_' + BigInt(tgId).toString(36);
export function parseRefPayload(payload: string): number | null {
  const m = /^ref_([0-9a-z]{1,14})$/.exec(payload.trim());
  if (!m) return null;
  const n = parseInt(m[1], 36);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export const refLink = (tgId: number | string) => `https://t.me/${config.botUsername}?start=${refCode(tgId)}`;

/** Кому доступна реферальная программа: подключённым клиентам (FTD, активные, с доступом), тесту и всему админ составу.
 *  Новым и зарегистрированным без депозита недоступна */
export const REF_ALLOWED = (d = 'd') =>
  `(coalesce(${d}.lead_role, 'lead') <> 'lead' OR ${d}.access OR coalesce(${d}.status_before_block, ${d}.status) IN ('ftd','active'))`;

/** Кто может пригласить: тот, кому программа доступна, не заблокирован и не удалён. Возвращает трейдера для друга:
 *  у клиента это его трейдер; если пригласил сам стример или тимлид (его аккаунт в боте), друг закрепляется за ним */
export async function referrerOf(refId: number, newTgId: number): Promise<{ owner_id: number | null; staff?: boolean } | null> {
  if (refId === newTgId) return null;
  const r = (
    await db.query(
      `SELECT d.owner_id, coalesce(d.lead_role, 'lead') AS role, d.username FROM leads d WHERE d.tg_id = $1 AND ${REF_ALLOWED()} AND d.banned_at IS NULL AND d.removed_at IS NULL`,
      [refId],
    )
  ).rows[0];
  if (!r) return null;
  if (!['lead', 'test'].includes(r.role) && r.username) {
    const s = (await db.query(`SELECT id FROM staff WHERE role IN ('streamer','teamlead') AND active AND deleted_at IS NULL AND lower(replace(replace(coalesce(tg_username, ''), 'https://t.me/', ''), '@', '')) = lower($1) LIMIT 1`, [r.username])).rows[0];
    if (s) return { owner_id: s.id, staff: true };
  }
  return { owner_id: r.owner_id ?? null };
}

/** Друг сделал первый депозит и получил доступ: начисляем пригласившему и трейдеру. Один раз на друга.
 *  Тестовые аккаунты зарплату трейдеру не начисляют */
export async function accrueReferral(tgId: number | string): Promise<void> {
  const d = (
    await db.query(
      `SELECT d.tg_id, d.referrer_id, d.owner_id, d.lead_role, d.username, d.first_name, r.lead_role AS ref_role, s.role AS owner_role
         FROM leads d JOIN leads r ON r.tg_id = d.referrer_id LEFT JOIN staff s ON s.id = d.owner_id
        WHERE d.tg_id = $1 AND d.referrer_id IS NOT NULL AND d.access`,
      [tgId],
    )
  ).rows[0];
  if (!d) return;
  const test = d.lead_role === 'test' || d.ref_role === 'test';
  const rate = await refRates();
  const staffPay = !test && d.owner_id && d.owner_role !== 'admin' && rate.staff > 0 ? rate.staff : 0;
  const ins = await db.query(
    `INSERT INTO referral_rewards (tg_id, referrer_id, owner_id, lead_amount, staff_amount, tokens) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tg_id) DO NOTHING RETURNING tg_id`,
    [d.tg_id, d.referrer_id, d.owner_id, rate.lead, staffPay, rate.tok],
  );
  if (!ins.rowCount) return;
  if (staffPay) {
    const who = d.username ? '@' + d.username : d.first_name || String(d.tg_id);
    const a = await db.query(
      `INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, visible)
       VALUES ($1, to_char(now() AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM'), 'bonus', $2, $3, TRUE) RETURNING id`,
      [d.owner_id, staffPay, '🤝 Реферал: ' + who + ' сделал первый депозит'],
    );
    await db.query('UPDATE referral_rewards SET adjustment_id = $2 WHERE tg_id = $1', [d.tg_id, a.rows[0].id]);
  }
  const refEn = (await db.query('SELECT lang FROM leads WHERE tg_id = $1', [d.referrer_id])).rows[0]?.lang === 'en';
  const friend = d.first_name || (d.username ? '@' + d.username : refEn ? 'Your friend' : 'Ваш друг');
  const { pointsOpen, tokW } = await import('./points.js'); // здесь, а не вверху: points.ts сам берёт баланс отсюда
  const tok = rate.tok > 0 && (await pointsOpen()) ? rate.tok : 0; // магазин ещё закрыт — про токены не пишем, но они начислены
  if (rate.lead > 0) await deliver(String(d.referrer_id), refEn
    ? `🎉 ${friend} made their first deposit via your link. **${usd(rate.lead).replace(',', '.')}**${tok ? ` and **${tok} tokens**` : ''} added to your balance.`
    : `🎉 ${friend} сделал первый депозит по вашей ссылке. На ваш баланс начислено **${usd(rate.lead)}**${tok ? ` и **${tok} ${tokW(tok)}**` : ''}.`).catch(() => {});
}

/** Владельца лида-реферала сменили (вручную, «Взять», раздача): ставка трейдеру переходит к новому владельцу.
 *  Только пока месяц начисления не закрыт. Админу и тестовым аккаунтам ставка не положена. */
export async function syncRefReward(tgId: number | string): Promise<void> {
  const w = (await db.query(
    `SELECT w.tg_id, w.owner_id, w.staff_amount::float AS staff_amount, w.adjustment_id, to_char(w.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM') AS period,
            d.owner_id AS cur_owner, d.lead_role, d.username, d.first_name, r.lead_role AS ref_role, s.role AS cur_role, s.active AS cur_active
       FROM referral_rewards w JOIN leads d ON d.tg_id = w.tg_id LEFT JOIN leads r ON r.tg_id = w.referrer_id LEFT JOIN staff s ON s.id = d.owner_id
      -- лид передан при увольнении: бонус за его первый депозит остаётся у того, кто его привёл
      WHERE w.tg_id = $1 AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tg_id = w.tg_id AND e.type = 'ftd' AND e.credit_to = w.owner_id)`, [tgId])).rows[0];
  if (!w || w.owner_id === w.cur_owner) return;
  if ((await db.query('SELECT 1 FROM month_closes WHERE period = $1', [w.period])).rowCount) return; // закрытый месяц не трогаем
  if (w.adjustment_id) await db.query('DELETE FROM staff_adjustments WHERE id = $1', [w.adjustment_id]);
  const test = w.lead_role === 'test' || w.ref_role === 'test';
  const rate = await refRates();
  const amount = !test && w.cur_owner && w.cur_role !== 'admin' && w.cur_active ? (w.staff_amount > 0 ? w.staff_amount : rate.staff) : 0;
  let adj: number | null = null;
  if (amount > 0) {
    const who = w.username ? '@' + w.username : w.first_name || String(w.tg_id);
    adj = (await db.query(
      `INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, visible) VALUES ($1, $2, 'bonus', $3, $4, TRUE) RETURNING id`,
      [w.cur_owner, w.period, amount, '🤝 Реферал: ' + who + ' сделал первый депозит'],
    )).rows[0].id;
  }
  await db.query('UPDATE referral_rewards SET owner_id = $2, staff_amount = $3, adjustment_id = $4 WHERE tg_id = $1', [w.tg_id, w.cur_owner, amount, adj]);
}

/** При запуске: сверить ставки трейдерам по рефералам незакрытых месяцев с текущими владельцами */
export async function syncRefRewardsAll(): Promise<void> {
  const rows = (await db.query(
    `SELECT w.tg_id FROM referral_rewards w JOIN leads d ON d.tg_id = w.tg_id
      WHERE w.owner_id IS DISTINCT FROM d.owner_id
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tg_id = w.tg_id AND e.type = 'ftd' AND e.credit_to = w.owner_id)
        AND NOT EXISTS (SELECT 1 FROM month_closes c WHERE c.period = to_char(w.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM'))`)).rows;
  for (const r of rows) await syncRefReward(r.tg_id).catch((e) => console.warn('ref sync', r.tg_id, e));
}

/** Кешбэк, купленный за токены (или выигранный товаром): сумма $ из названия запроса — «… — Кешбэк $25». Другие товары — NULL */
const CASH = (o: string) => String.raw`(CASE WHEN ${o}.title ~* 'к[еэ]шб[еэ]к' THEN
  replace(coalesce(substring(${o}.title from '.*\$\s*([0-9]+([.,][0-9]+)?)'), substring(${o}.title from '([0-9]+([.,][0-9]+)?)\s*\$')), ',', '.')::numeric END)`;

/** Заработок клиентов за период — рефералы, денежные призы колеса (won) и кешбэк за токены (cash; начислен в день запроса, выплачен — когда «Выполнено») (даты по Киеву): начислено, выплачено, и по каждому пригласившему.
 *  Тестовые аккаунты и команда (админы, стримеры и т. д.) не считаются. Ставка трейдеру сюда не входит: она в зарплате стримера («Доп.») */
export async function refLeadPay(from: string, to: string): Promise<{
  earned: number; won: number; cash: number; paid: number; n: number;
  rows: { tg_id: string; name: string; invited: number; connected: number; earned: number; won: number; cash: number; paid: number; balance: number }[];
  debt: { owed: number; requested: number; requests: number; ready: number; minPayout: number };
}> {
  const K = `AT TIME ZONE 'Europe/Kyiv'`;
  const notTest = (x: string) => `coalesce(${x}.lead_role, 'lead') <> 'test'`;
  // Только клиенты: команде (роль в Mini App или ник сотрудника Office) за призы и друзей ничего не выплачиваем — они тестируют
  const client = (x: string) => `(coalesce(${x}.lead_role, 'lead') = 'lead' AND NOT EXISTS (SELECT 1 FROM staff q WHERE coalesce(${x}.username, '') <> '' AND lower(replace(replace(coalesce(q.tg_username, ''), 'https://t.me/', ''), '@', '')) = lower(${x}.username)))`;
  const rows = (await db.query(
    `WITH inv AS (
       SELECT d.referrer_id AS rid, count(*)::int AS invited FROM leads d JOIN leads r ON r.tg_id = d.referrer_id
        WHERE d.referrer_id IS NOT NULL AND ${notTest('d')} AND ${client('r')} AND (d.created_at ${K})::date BETWEEN $1::date AND $2::date GROUP BY 1),
     earn AS (
       SELECT w.referrer_id AS rid, count(*)::int AS connected, sum(w.lead_amount)::float AS earned FROM referral_rewards w
         JOIN leads d ON d.tg_id = w.tg_id JOIN leads r ON r.tg_id = w.referrer_id
        WHERE ${notTest('d')} AND ${client('r')} AND (w.created_at ${K})::date BETWEEN $1::date AND $2::date GROUP BY 1),
     pay AS (
       SELECT p.tg_id AS rid, sum(p.amount)::float AS paid FROM referral_payouts p JOIN leads r ON r.tg_id = p.tg_id
        WHERE p.status = 'paid' AND p.method <> 'points' AND ${client('r')} AND (p.decided_at ${K})::date BETWEEN $1::date AND $2::date GROUP BY 1),
     win AS (
       SELECT w.tg_id AS rid, sum(w.usd)::float AS won FROM points_spins w JOIN leads r ON r.tg_id = w.tg_id
        WHERE w.usd > 0 AND ${client('r')} AND (w.created_at ${K})::date BETWEEN $1::date AND $2::date GROUP BY 1),
     co AS (
       SELECT o.tg_id AS rid, sum(${CASH('o')}) FILTER (WHERE (o.created_at ${K})::date BETWEEN $1::date AND $2::date)::float AS cash,
              sum(${CASH('o')}) FILTER (WHERE o.status = 'done' AND (o.done_at ${K})::date BETWEEN $1::date AND $2::date)::float AS cpaid
         FROM points_orders o JOIN leads r ON r.tg_id = o.tg_id
        WHERE o.status IN ('new','done') AND ${CASH('o')} > 0 AND ${client('r')} GROUP BY 1),
     ids AS (SELECT rid FROM co WHERE cash > 0 OR cpaid > 0 UNION SELECT rid FROM inv UNION SELECT rid FROM earn UNION SELECT rid FROM pay UNION SELECT rid FROM win)
     SELECT ids.rid::text AS tg_id, coalesce(r.first_name, CASE WHEN r.username IS NOT NULL THEN '@' || r.username END, ids.rid::text) AS name,
            coalesce(inv.invited, 0) AS invited, coalesce(earn.connected, 0) AS connected, coalesce(earn.earned, 0) + coalesce(win.won, 0) + coalesce(co.cash, 0) AS earned, coalesce(win.won, 0) AS won, coalesce(co.cash, 0) AS cash, coalesce(pay.paid, 0) + coalesce(co.cpaid, 0) AS paid,
            ((SELECT coalesce(sum(lead_amount), 0) FROM referral_rewards WHERE referrer_id = ids.rid)
             + (SELECT coalesce(sum(usd), 0) FROM points_spins WHERE tg_id = ids.rid)
             - (SELECT coalesce(sum(amount), 0) FROM referral_payouts WHERE tg_id = ids.rid AND status IN ('paid','pending')))::float AS balance
       FROM ids JOIN leads r ON r.tg_id = ids.rid LEFT JOIN inv ON inv.rid = ids.rid LEFT JOIN earn ON earn.rid = ids.rid LEFT JOIN pay ON pay.rid = ids.rid LEFT JOIN win ON win.rid = ids.rid LEFT JOIN co ON co.rid = ids.rid
      ORDER BY earned DESC, connected DESC, invited DESC, name`,
    [from, to],
  )).rows;
  const earned = r2(rows.reduce((a, x) => a + x.earned, 0)), paid = r2(rows.reduce((a, x) => a + x.paid, 0)), won = r2(rows.reduce((a, x) => a + x.won, 0)), cash = r2(rows.reduce((a, x) => a + x.cash, 0));
  // Долг клиентам за рефералов на сегодня — за всё время, переходит из месяца в месяц, пока не выплачен:
  // начислено минус выплачено; из него уже запрошено (заявки ждут); у скольких клиентов набралось на вывод (от минимальной суммы)
  const { minPayout } = await refRates();
  const d = (await db.query(
    `WITH b AS (
       SELECT rid, sum(a)::float AS earned FROM (
         SELECT w.referrer_id AS rid, w.lead_amount AS a FROM referral_rewards w
           JOIN leads d ON d.tg_id = w.tg_id JOIN leads r ON r.tg_id = w.referrer_id WHERE ${notTest('d')} AND ${client('r')}
         UNION ALL
         SELECT w.tg_id, w.usd FROM points_spins w JOIN leads r ON r.tg_id = w.tg_id WHERE w.usd > 0 AND ${client('r')}) u GROUP BY 1),
     p AS (SELECT tg_id AS rid, sum(amount) FILTER (WHERE status = 'paid')::float AS paid, sum(amount) FILTER (WHERE status = 'pending')::float AS pend,
                  count(*) FILTER (WHERE status = 'pending')::int AS reqs FROM referral_payouts GROUP BY 1)
     SELECT coalesce(sum(greatest(0, b.earned - coalesce(p.paid, 0))), 0)::float AS owed, coalesce(sum(p.pend), 0)::float AS requested,
            coalesce(sum(p.reqs), 0)::int AS requests,
            count(*) FILTER (WHERE b.earned - coalesce(p.paid, 0) - coalesce(p.pend, 0) >= $1 AND $1 > 0)::int AS ready
       FROM b LEFT JOIN p ON p.rid = b.rid`,
    [minPayout],
  )).rows[0];
  // Кешбэк за токены, который ещё не отправили («Запросы» → «Товары» → «Новые»), — тоже долг и тоже запрошен
  const c = (await db.query(
    `SELECT coalesce(sum(${CASH('o')}), 0)::float AS s, count(*)::int AS n FROM points_orders o JOIN leads r ON r.tg_id = o.tg_id
      WHERE o.status = 'new' AND ${CASH('o')} > 0 AND ${client('r')}`)).rows[0];
  return { earned, won, cash, paid, n: rows.reduce((a, x) => a + x.connected, 0), rows,
    debt: { owed: r2(d.owed + c.s), requested: r2(d.requested + c.s), requests: d.requests + c.n, ready: d.ready, minPayout } };
}

/** Баланс клиента в $: рефералы (earned) + денежные призы колеса (won) минус выплаченное, обменянное и ждущее выплаты */
export async function balanceOf(tgId: number) {
  const e = Number((await db.query(`SELECT coalesce(sum(lead_amount), 0)::float AS s FROM referral_rewards WHERE referrer_id = $1`, [tgId])).rows[0].s);
  const p = (await db.query(`SELECT coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)::float AS paid, coalesce(sum(amount) FILTER (WHERE status = 'pending'), 0)::float AS pending FROM referral_payouts WHERE tg_id = $1`, [tgId])).rows[0];
  const w = Number((await db.query(`SELECT coalesce(sum(usd), 0)::float AS s FROM points_spins WHERE tg_id = $1`, [tgId])).rows[0].s);
  return { earned: r2(e), won: r2(w), paid: r2(p.paid), pending: r2(p.pending), balance: r2(e + w - p.paid - p.pending) };
}

/** Вывод на USDT BEP20 пока выключен (решение владельца 25.12): клиент выводит только на счёт Pocket Option. Старые заявки в USDT выплачиваются как раньше */
const PAYOUT_USDT = false;
const BEP20_RE = /^0x[a-fA-F0-9]{40}$/;

/** Mini App: ссылка, статистика, друзья, заявка на выплату */
export async function referralAppRoutes(app: FastifyInstance, auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>): Promise<void> {
  app.get('/referral', { preHandler: auth }, async (req) => {
    const tgId = req.tg!.id;
    const friends = (
      await db.query(
        `SELECT d.first_name, d.username, d.created_at, w.lead_amount::float AS reward, w.tokens, w.created_at AS rewarded_at
           FROM leads d LEFT JOIN referral_rewards w ON w.tg_id = d.tg_id
          WHERE d.referrer_id = $1 ORDER BY d.created_at DESC LIMIT 200`,
        [tgId],
      )
    ).rows;
    const payouts = (await db.query(`SELECT id, amount::float AS amount, method, wallet, status, reject_reason, created_at, decided_at FROM referral_payouts WHERE tg_id = $1 ORDER BY id DESC LIMIT 50`, [tgId])).rows;
    const pocketId = (await db.query('SELECT trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0]?.trader_id ?? null;
    const allowed = Boolean((await db.query(`SELECT 1 FROM leads d WHERE d.tg_id = $1 AND ${REF_ALLOWED()}`, [tgId])).rowCount);
    const rate = await refRates();
    return {
      allowed,
      link: refLink(tgId),
      perFriend: rate.lead,
      perTok: rate.tok,
      minPayout: rate.minPayout,
      invited: friends.length,
      deposited: friends.filter((f) => f.reward != null).length,
      ...(await balanceOf(tgId)),
      // Токены за друзей — всего начислено (страница «Рефералы»; призы колеса сюда не входят)
      earnedTok: (await db.query('SELECT coalesce(sum(tokens), 0)::int AS n FROM referral_rewards WHERE referrer_id = $1', [tgId])).rows[0].n as number,
      friends: friends.map((f) => ({ name: String(f.first_name || (f.username ? '@' + f.username : 'Друг')), at: f.created_at, reward: f.reward, tokens: f.tokens ?? 0, rewardedAt: f.rewarded_at })),
      payouts,
      pocketId,
    };
  });

  app.post('/referral/payout', { preHandler: auth }, async (req, reply) => {
    const tgId = req.tg!.id;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const method = b.method === 'usdt' ? 'usdt' : b.method === 'pocket' ? 'pocket' : null;
    let wallet = String(b.wallet ?? '').trim();
    if (!method) return reply.code(400).send({ error: 'Выберите, куда вывести' });
    if (method === 'usdt' && !PAYOUT_USDT) return reply.code(400).send({ error: 'Сейчас вывод только на счёт Pocket Option' });
    // На Pocket Option только на счёт, привязанный к боту: свой номер вписать нельзя
    if (method === 'pocket') {
      const pid = (await db.query('SELECT trader_id FROM leads WHERE tg_id = $1', [tgId])).rows[0]?.trader_id as string | null;
      if (!pid) return reply.code(400).send({ error: 'К боту не привязан счёт Pocket Option. Напишите в поддержку — поможем' });
      wallet = String(pid);
    }
    if (method === 'usdt' && !BEP20_RE.test(wallet)) return reply.code(400).send({ error: 'Адрес USDT BEP20 начинается с 0x и содержит 42 символа' });
    if ((await db.query(`SELECT 1 FROM leads d WHERE d.tg_id = $1 AND d.banned_at IS NULL AND ${REF_ALLOWED()}`, [tgId])).rowCount === 0) return reply.code(403).send({ error: 'Выплата недоступна' });
    if (moneyLock.has(tgId)) return reply.code(409).send({ error: 'Подождите, предыдущая операция ещё идёт' });
    moneyLock.add(tgId);
    try {
    if ((await db.query(`SELECT 1 FROM referral_payouts WHERE tg_id = $1 AND status = 'pending'`, [tgId])).rowCount) return reply.code(409).send({ error: 'Заявка уже на рассмотрении. Дождитесь выплаты' });
    const { balance } = await balanceOf(tgId);
    if (!(balance > 0)) return reply.code(409).send({ error: 'На балансе пока нет средств' });
    const { minPayout } = await refRates();
    if (balance < minPayout) return reply.code(409).send({ error: `Минимальная сумма вывода ${usd(minPayout)}. Сейчас на балансе ${usd(balance)}` });
    // Сумма по желанию клиента: от минимальной до всего баланса; не указана — весь баланс
    const amount = b.amount == null || b.amount === '' ? balance : r2(Number(String(b.amount).replace(',', '.')));
    if (!(amount > 0) || amount < minPayout) return reply.code(400).send({ error: `Минимальная сумма вывода ${usd(minPayout)}` });
    if (amount > balance) return reply.code(400).send({ error: `На балансе ${usd(balance)}` });
    const r = await db.query(`INSERT INTO referral_payouts (tg_id, amount, method, wallet) VALUES ($1,$2,$3,$4) RETURNING id`, [tgId, amount, method, wallet]);
    return { ok: true, id: r.rows[0].id, amount };
    } finally { moneyLock.delete(tgId); }
  });
}

/** Office: заявки на выплату и начисления (админ) */
export async function referralOfficeRoutes(app: FastifyInstance, h: { need: Need; str: (v: unknown, max: number) => string }): Promise<void> {
  const admin = h.need('admin');
  const name = (a: string) => `coalesce(nullif(${a}.first_name, ''), '@' || ${a}.username, ${a}.tg_id::text)`;

  app.get<{ Querystring: { period?: string } }>('/referral/overview', { preHandler: h.need('admin', 'teamlead') }, async (req) => {
    const me = (req as any).staff as { id: number; role: string };
    const tl = me.role === 'teamlead';
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period ?? '')) ? String(req.query.period) : null;
    const rewards = (
      await db.query(
        `SELECT w.tg_id, ${name('d')} AS friend_name, w.referrer_id, ${name('r')} AS referrer_name, s.name AS owner_name,
                w.lead_amount::float AS lead_amount, w.staff_amount::float AS staff_amount, w.created_at
           FROM referral_rewards w JOIN leads d ON d.tg_id = w.tg_id JOIN leads r ON r.tg_id = w.referrer_id LEFT JOIN staff s ON s.id = w.owner_id
          WHERE ($1::text IS NULL OR to_char(w.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM') = $1) AND ${teamOf(me)}
          ORDER BY w.created_at DESC LIMIT 500`,
        [period],
      )
    ).rows;
    const invited = Number((await db.query(`SELECT count(*)::int AS n FROM leads WHERE referrer_id IS NOT NULL AND ($1::text IS NULL OR to_char(created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM') = $1)`, [period])).rows[0].n);
    // Все рефералы: кто пришёл, кто пригласил, за каким трейдером закреплён, был ли первый депозит и сколько начислено
    const all = (
      await db.query(
        `SELECT d.tg_id, ${name('d')} AS friend_name, d.username, d.created_at, d.referrer_id, ${name('r')} AS referrer_name, s.name AS owner_name,
                (SELECT min(e.created_at) FROM events e WHERE e.tg_id = d.tg_id AND e.type = 'ftd') AS ftd_at,
                w.lead_amount::float AS lead_amount, w.staff_amount::float AS staff_amount, w.tokens
           FROM leads d JOIN leads r ON r.tg_id = d.referrer_id LEFT JOIN staff s ON s.id = d.owner_id LEFT JOIN referral_rewards w ON w.tg_id = d.tg_id
          WHERE d.referrer_id IS NOT NULL AND d.removed_at IS NULL AND ${teamOf(me)} ORDER BY d.created_at DESC LIMIT 2000`,
      )
    ).rows;
    const rate = await refRates();
    return { perFriend: rate.lead, perStaff: rate.staff, perTok: rate.tok, minPayout: rate.minPayout, invited, rewards, all, canEdit: !tl };
  });

  app.put('/referral/settings', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const lead = Math.round(Number(b.lead) * 100) / 100, staff = Math.round(Number(b.staff) * 100) / 100, min = Math.round(Number(b.minPayout) * 100) / 100;
    if (!(lead >= 0 && lead <= 1000 && staff >= 0 && staff <= 1000)) return reply.code(400).send({ error: 'Суммы от $0 до $1000' });
    const tok = b.tok == null ? (await refRates()).tok : Math.round(Number(b.tok));
    if (!(tok >= 0 && tok <= 100000)) return reply.code(400).send({ error: 'Токенов за друга — от 0 до 100 000' });
    if (!(min >= 0 && min <= 10000)) return reply.code(400).send({ error: 'Минимальный вывод от $0 до $10 000' });
    await db.query('UPDATE connect_settings SET ref_lead = $1, ref_staff = $2, ref_min_payout = $3, ref_tok = $4 WHERE id = 1', [lead, staff, min, tok]);
    // Уже начисленное за друзей в незакрытых месяцах - по новым ставкам (клиенту на баланс и трейдеру в зарплату); закрытые месяцы как были
    const openW = `NOT EXISTS (SELECT 1 FROM month_closes c WHERE c.period = to_char(w.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM'))`;
    const rl = await db.query(`UPDATE referral_rewards w SET lead_amount = $1 WHERE w.lead_amount > 0 AND w.lead_amount <> $1 AND ${openW}`, [lead]);
    const rs = await db.query(`UPDATE referral_rewards w SET staff_amount = $1 WHERE w.staff_amount > 0 AND w.staff_amount <> $1 AND ${openW} RETURNING adjustment_id`, [staff]);
    const adj = rs.rows.map((x: any) => x.adjustment_id).filter(Boolean);
    if (adj.length) await db.query('UPDATE staff_adjustments SET amount = $1 WHERE id = ANY($2::int[])', [staff, adj]);
    return { ok: true, recalc: { lead: rl.rowCount, staff: rs.rowCount } };
  });

  // Заявки на вывод $ (Магазин → Запросы → «Выплаты $»). earned / won / used — откуда деньги у клиента за всё время: за друзей, призы колеса, уже выведено и обменяно
  app.get<{ Querystring: { status?: string } }>('/referral/payouts', { preHandler: admin }, async (req) => {
    const st = ({ new: 'pending', done: 'paid', rejected: 'rejected', all: 'all' } as Record<string, string>)[String(req.query.status)] ?? 'pending';
    return (await db.query(
      `SELECT p.id, p.tg_id, ${name('d')} AS lead_name, d.username, o.name AS owner_name, p.amount::float AS amount, p.method, p.wallet, p.status, p.reject_reason,
              p.created_at, p.decided_at, s.name AS decided_name,
              -- Обмен: сколько токенов получил клиент
              (SELECT a.hp FROM points_adj a WHERE a.payout_id = p.id AND a.kind = 'ref' AND a.unit = 'tok' LIMIT 1) AS tokens,
              (SELECT coalesce(sum(w.lead_amount), 0)::float FROM referral_rewards w WHERE w.referrer_id = p.tg_id) AS earned,
              (SELECT coalesce(sum(w.usd), 0)::float FROM points_spins w WHERE w.tg_id = p.tg_id) AS won,
              (SELECT coalesce(sum(x.amount), 0)::float FROM referral_payouts x WHERE x.tg_id = p.tg_id AND x.status = 'paid') AS used
         FROM (SELECT q.*, row_number() OVER (PARTITION BY (q.method = 'points') ORDER BY (q.status = 'pending') DESC, q.id DESC) AS rn
                 FROM referral_payouts q WHERE q.hidden_at IS NULL AND ($1 = 'all' OR q.status = $1)) p
         JOIN leads d ON d.tg_id = p.tg_id LEFT JOIN staff o ON o.id = d.owner_id LEFT JOIN staff s ON s.id = p.decided_by
        -- Выплаты и обмены на токены — отдельные таблицы, у каждой свои 300 строк
        WHERE p.rn <= 300 ORDER BY (p.status = 'pending') DESC, p.id DESC`, [st])).rows;
  });
  // Убрать обработанную заявку из списка; новую — только «Выплачено» или «Отклонить»: это деньги клиента
  app.delete<{ Params: { id: string } }>('/referral/payouts/:id', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const r = await db.query(`UPDATE referral_payouts SET hidden_at = now(), hidden_by = $2 WHERE id = $1 AND status <> 'pending' AND hidden_at IS NULL`, [Number(req.params.id), me.id]);
    return r.rowCount ? { ok: true } : reply.code(409).send({ error: 'Сначала отметьте выплату или отклоните заявку' });
  });

  app.post<{ Params: { id: string } }>('/referral/payouts/:id/decide', { preHandler: admin }, async (req, reply) => {
    const me = (req as any).staff as { id: number };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const action = b.action === 'paid' ? 'paid' : b.action === 'reject' ? 'rejected' : null;
    if (!action) return reply.code(400).send({ error: 'Неизвестное действие' });
    const reason = action === 'rejected' ? h.str(b.reason, 300).trim() : '';
    if (action === 'rejected' && !reason) return reply.code(400).send({ error: 'Укажите причину: её увидит клиент' });
    const r = (
      await db.query(
        `UPDATE referral_payouts SET status = $2, reject_reason = $3, decided_by = $4, decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING tg_id, amount::float AS amount, method`,
        [Number(req.params.id), action, reason || null, me.id],
      )
    ).rows[0];
    if (!r) return reply.code(409).send({ error: 'Заявка уже обработана' });
    const en = (await db.query('SELECT lang FROM leads WHERE tg_id = $1', [r.tg_id])).rows[0]?.lang === 'en';
    const where = r.method === 'usdt' ? (en ? 'your USDT BEP20 wallet' : 'кошелёк USDT BEP20') : en ? 'your Pocket Option trading account' : 'торговый счёт Pocket Option';
    const sum = en ? usd(r.amount).replace(',', '.') : usd(r.amount);
    const text = en
      ? action === 'paid'
        ? `✅ Your payout of **${sum}** has been sent to ${where}.`
        : `Your payout request for ${sum} was rejected: ${reason}. The amount is back on your balance.`
      : action === 'paid'
        ? `✅ Выплата **${sum}** отправлена на ${where}.`
        : `Заявка на выплату ${sum} отклонена: ${reason}. Сумма вернулась на баланс.`;
    await deliver(String(r.tg_id), text).catch(() => {});
    return { ok: true };
  });
}
