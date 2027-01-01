import { leadStatusDate, mainPocketEv, funnelStageEv, funnelStageDateEv, churnedAfterFtdEv } from './leaddate.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from './db.js';
import { refLeadPay } from './referral.js';
import { erpMine } from './erp.js';
import { announceLive } from './templates.js';
import { DEFAULT_DEP_TIERS, normTiers, loadDepConfig, leadTierState, type DepTier } from './depbonus.js';
import type { Role } from './auth.js';

/** Бухгалтерия стримеров: KPI, смены и отчёты, бонусы и штрафы, выплаты и авансы. Работает только для роли «стример». */

export interface KpiPlan {
  hours: number; // план смен, часов в месяц
  shiftH: number; // часов в одной смене
  leads: number; // план по лидам (FTD)
  base: number; // ставка за смены при выполнении
  baseLow: number; // ставка, если смены не выполнены
  baseMinFtd: number; // полная ставка за часы только при стольких FTD за месяц и больше; иначе минимальная (0 — без условия)
  baseLowMinFtd?: number; // минимальная ставка за часы только при стольких FTD за месяц и больше; меньше - часы не оплачиваются (0 — без условия)
  ftdMin?: number; // FTD идёт в зарплату стримеру, только когда депозиты лида (FTD и додепы, от этого FTD) в сумме дошли до стольких $; в план команды — сразу (0 — без условия)
  ftdMinFrom?: string; // с какой даты (по Киеву) действует ftdMin; FTD раньше — как прежде, по дате FTD
  price: number; // цена за лида
  priceLow: number; // цена за лида, если план по лидам не выполнен
  tiers: { from: number; price: number }[]; // повышенные цены за всех лидов месяца
  ftd: { over: number; bonus: number }[]; // бонус за FTD по сумме первого депозита
  day: { count: number; min: number; bonus: number; cutoffH: number }; // дневной бонус
  // Недельный и месячный бонус: столько FTD (от day.min, как в дневном) за неделю пн–вс / за месяц, день до cutoffH утра; from — с какой недели (пн) / месяца
  week?: { count: number; bonus: number; from: string };
  month?: { count: number; bonus: number; from: string };
  tol: number; // запас на курс брокера
  shiftTol: number; // прежний допуск долей нормы (до перехода на минуты)
  shiftTolMin?: number; // допуск по дневной смене в минутах: недобор в пределах не считается невыполненным днём
  advance: number; // сумма аванса
  advMinHours?: number; // аванс только от стольких часов в эфире за месяц (вместе с advMinFtd; 0 и 0 — как раньше: когда по минимальным накопилась сумма аванса)
  advMinFtd?: number; // аванс только от стольких FTD за месяц
  birthday: number; // бонус на день рождения сотрудника, $ (0 — не начислять)
  leadShift: number; // тимлиду за каждого члена команды, выполнившего план смен за месяц, $
  leadLeads: number; // тимлиду за каждого члена команды, выполнившего план лидов за месяц, $
  leadAll: number; // тимлиду, если все активные стримеры команды выполнили и план часов, и план FTD за месяц, $
  depTiers: DepTier[]; // градации додепов лида и бонус стримеру за каждую
  depStart: string | null; // с какой даты действуют бонусы за додепы
  goals: Goals; // цели месяца для дашборда админа
}

/** Цели месяца: по ним на дашборде считается план/факт */
export interface Goals {
  regs: number; // регистрации, штук (0 - плана нет)
  ftd: number; // FTD, штук
  ftdSum: number; // пополнения по FTD, $
  deposits: number; // все депозиты (FTD и додепы), $
  commission: number; // комиссия, $
  net: number; // чистая прибыль, $
}

export const DEFAULT_PLAN: KpiPlan = {
  hours: 66,
  shiftH: 3,
  leads: 30,
  base: 500,
  baseLow: 300,
  baseMinFtd: 15,
  ftdMin: 45,
  ftdMinFrom: '2026-12-01',
  price: 8,
  priceLow: 3,
  tiers: [
    { from: 50, price: 15 },
    { from: 40, price: 10 },
  ],
  ftd: [
    { over: 1000, bonus: 50 },
    { over: 500, bonus: 20 },
    { over: 300, bonus: 10 },
    { over: 100, bonus: 5 },
  ],
  day: { count: 4, min: 50, bonus: 50, cutoffH: 3 },
  week: { count: 10, bonus: 100, from: '2026-12-21' },
  month: { count: 30, bonus: 200, from: '2026-12' },
  tol: 0.1,
  shiftTol: 0.15,
  advance: 200,
  birthday: 0,
  leadShift: 50,
  leadLeads: 50,
  leadAll: 200,
  depTiers: DEFAULT_DEP_TIERS,
  depStart: null,
  goals: { regs: 0, ftd: 50, ftdSum: 4500, deposits: 9500, commission: 6000, net: 3900 },
};

const TZ = 'Europe/Kyiv';
const r2 = (n: number) => Math.round(n * 100) / 100;
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Изменили KPI-план: в незакрытых месяцах уже начисленное пересчитывается по новым ставкам (закрытые месяцы не трогаем).
 *  Ставки, часы, цены за FTD, бонусы за FTD и дневные и так считаются по текущему плану; здесь то, что записано суммой:
 *  бонусы за додепы (запросы на проверке и одобренные) и бонус на день рождения */
export async function recalcOpenMonths(plan: KpiPlan): Promise<{ dep: number; birthday: number }> {
  const open = `NOT EXISTS (SELECT 1 FROM month_closes c WHERE c.period = x.period)`;
  let dep = 0;
  for (let i = 0; i < plan.depTiers.length; i++) {
    const r = await db.query(`UPDATE dep_bonus_requests x SET amount = $2 WHERE x.tier = $1 AND x.status IN ('pending','approved') AND x.amount <> $2 AND ${open}`, [i + 1, plan.depTiers[i].bonus]);
    dep += r.rowCount ?? 0;
  }
  let birthday = 0;
  if (plan.birthday > 0) {
    birthday = (await db.query(`UPDATE staff_adjustments x SET amount = $1 WHERE x.kind = 'bonus' AND x.comment = '🎂 Бонус на день рождения' AND x.amount <> $1 AND ${open}`, [plan.birthday])).rowCount ?? 0;
  } else {
    // Бонус отключили: убираем начисленный в открытых месяцах, чтобы при включении он начислился заново
    birthday = (await db.query(`DELETE FROM staff_adjustments x WHERE x.kind = 'bonus' AND x.comment = '🎂 Бонус на день рождения' AND ${open}`)).rowCount ?? 0;
    await db.query(`DELETE FROM birthday_bonuses x WHERE ${open}`);
  }
  return { dep, birthday };
}
/** Допуск по смене в минутах; в старом плане он был долей нормы (15% от 3 ч = 27 мин) */
export const shiftTolMin = (p: KpiPlan): number => p.shiftTolMin ?? Math.round(p.shiftH * 60 * (p.shiftTol ?? 0.15));
export async function getPlan(): Promise<KpiPlan> {
  const row = (await db.query('SELECT data FROM kpi_settings WHERE id = 1')).rows[0];
  const d = (row?.data ?? {}) as Partial<KpiPlan>;
  return { ...DEFAULT_PLAN, ...d, depTiers: normTiers(d.depTiers), depStart: d.depStart ?? null, day: { ...DEFAULT_PLAN.day, ...(d.day ?? {}) }, week: { ...DEFAULT_PLAN.week!, ...(d.week ?? {}) }, month: { ...DEFAULT_PLAN.month!, ...(d.month ?? {}) }, goals: { ...DEFAULT_PLAN.goals, ...(d.goals ?? {}) } };
}

export async function currentPeriod(): Promise<string> {
  return (await db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS p`)).rows[0].p;
}

export interface KpiResult {
  staffId: number;
  period: string;
  hoursMin: number; // зачтённые минуты за месяц
  planMin: number;
  shifts: number; // смен = часы ÷ длина смены
  ftdCount: number; // все FTD месяца (план, пороги ставки и цены, аванс)
  refCount?: number; // из оплачиваемых в этом месяце — рефералы (идут отдельной ставкой)
  payCount: number;
  ftdAll?: number; // все FTD его лидов за месяц (для плана команды)
  smallN?: number; // FTD этого месяца, у которых депозиты лида ещё меньше plan.ftdMin (ждут додепа)
  ftdMin?: number; // из них оплачиваются как лиды (без рефералов)
  adapt?: { since: string; until: string | null; min: number; ftd: number; pay: number } | null; // ERP: адаптация в этом месяце
  fullRate?: boolean; // в этом месяце была адаптация ERP: часы после неё и лиды — по полным ставкам без условий
  ratePlanMin?: number; // минуты общего плана: из них считается цена часа (planMin — план самого стримера, может быть личным)
  planLeads?: number; // план FTD стримера: личный или общий
  indPlan?: boolean; // у стримера личный план (streamer_goals)
  needFtd?: number; // сколько FTD нужно для полной ставки за часы
  needFtdLow?: number; // … для минимальной ставки
  payMin?: number; // минуты, оплачиваемые ставкой: часы до плана без адаптации
  shiftsDone: boolean;
  hoursDone?: boolean; // часы по плану набраны (полная ставка ещё требует FTD не меньше plan.baseMinFtd)
  lowOk?: boolean; // FTD хватает на минимальную ставку (plan.baseLowMinFtd)
  leadsDone: boolean;
  overtimeMin: number;
  act: { base: number; baseRate: number; price: number; leadsPay: number };
  full: { base: number; baseRate: number; price: number; leadsPay: number };
  min: { base: number; baseRate: number; price: number; leadsPay: number };
  ftdBonus: number;
  dayBonus: number;
  weekBonus?: number;
  monthBonus?: number;
  weekRows?: { from: string; to: string; n: number; hit: boolean }[];
  monthN?: number;
  depBonus: number; // принятые бонусы за додепы лидов
  adjBonus: number;
  refBonus?: number; // часть adjBonus: бонусы за рефералов
  refN?: number;
  adjPenalty: number;
  total: number; // начислено по текущему состоянию планов
  fullTotal: number;
  minTotal: number;
  paid: number;
  due: number;
  tiers: { over: number; bonus: number; n: number; tol: number }[];
  belowTier: number;
  dayRows: { d: string; n: number; all: number; hit: boolean }[];
}

/** Зарплата тимлида за месяц: его ставка (за месяц или за принятые смены) + бонус за каждого члена команды,
 *  выполнившего план смен (plan.leadShift) и план лидов (plan.leadLeads) */
export async function teamleadPay(leadId: number, period: string, plan: KpiPlan) {
  const p = (await db.query('SELECT mode, amount::float AS amount FROM team_pay WHERE staff_id = $1', [leadId])).rows[0] ?? { mode: 'month', amount: 0 };
  const shifts = Number((await db.query(`SELECT count(*)::int AS n FROM shift_reports WHERE staff_id = $1 AND team AND status = 'approved' AND to_char(day, 'YYYY-MM') = $2`, [leadId, period])).rows[0].n);
  const rate = r2(p.mode === 'shift' ? shifts * p.amount : p.amount);
  const team = (await db.query(`SELECT id, name FROM staff WHERE parent_id = $1 AND (role = 'streamer' OR streams) AND deleted_at IS NULL AND active ORDER BY name`, [leadId])).rows as { id: number; name: string }[];
  // Индивидуальный план стримера (Планы → «Индивидуальный план»): в kpiCompute по нему же считается и зарплата стримера
  const ind = new Map(((await db.query(`SELECT staff_id, hours::float AS hours, ftd FROM streamer_goals WHERE period = $1 AND staff_id = ANY($2::int[])`, [period, team.map((t) => t.id)])).rows as { staff_id: number; hours: number | null; ftd: number | null }[]).map((r) => [r.staff_id, r]));
  const members = [];
  for (const m of team) {
    const k = await kpiFor(m.id, period, plan);
    const g = ind.get(m.id);
    const planMin = g?.hours != null ? Math.round(g.hours * 60) : k.planMin;
    const planLeads = g?.ftd != null ? g.ftd : plan.leads;
    const hoursDone = g?.hours != null ? k.hoursMin >= planMin : (k.hoursDone ?? k.shiftsDone);
    const leadsDone = g?.ftd != null ? k.ftdCount >= planLeads : k.leadsDone;
    const bonus = (hoursDone ? plan.leadShift : 0) + (leadsDone ? plan.leadLeads : 0);
    members.push({ id: m.id, name: m.name, hoursMin: k.hoursMin, planMin, ftd: k.ftdCount, planLeads, shiftsDone: k.shiftsDone, leadsDone, hoursDone, bonus, ind: !!g && (g.hours != null || g.ftd != null) });
  }
  // Вся команда выполнила план: каждый активный стример набрал часы и план FTD — тимлиду ещё plan.leadAll
  const allDone = members.length > 0 && members.every((x) => x.hoursDone && x.leadsDone);
  const allBonus = allDone ? plan.leadAll || 0 : 0;
  const bonus = members.reduce((a, x) => a + x.bonus, 0) + allBonus;
  // Ручные премии и штрафы из «Бонусов и штрафов»: все идут в сумму (как в «Сводке»), в окне «За что бонусы» комментарий — только если он открыт
  // (у ручных записей админа комментарий скрыт — тогда просто «Премия» / «Штраф»)
  const adjItems = (await db.query(`SELECT kind, amount::float AS amount, CASE WHEN visible THEN comment END AS comment FROM staff_adjustments WHERE staff_id = $1 AND period = $2 ORDER BY id`, [leadId, period])).rows as { kind: string; amount: number; comment: string | null }[];
  const adjBonus = r2(adjItems.filter((x) => x.kind === 'bonus').reduce((a, x) => a + x.amount, 0));
  const adjPenalty = r2(adjItems.filter((x) => x.kind === 'penalty').reduce((a, x) => a + x.amount, 0));
  const maxBonus = members.length * (plan.leadShift + plan.leadLeads) + (members.length ? plan.leadAll || 0 : 0);
  // Уже выплачено за этот месяц (авансы и выплаты из «Выплат и авансов»)
  const paid = r2(Number((await db.query(`SELECT coalesce(sum(amount), 0)::float AS s FROM staff_payouts WHERE staff_id = $1 AND period = $2`, [leadId, period])).rows[0].s));
  return { period, mode: p.mode as 'month' | 'shift', amount: p.amount as number, shifts, rate, members, bonus, allDone, allBonus, perAll: plan.leadAll || 0, perShift: plan.leadShift, perLeads: plan.leadLeads, total: r2(rate + bonus),
    adjItems, adjBonus, adjPenalty, maxBonus, paid, grand: r2(rate + bonus + adjBonus - adjPenalty) };
}

/** Бонус на день рождения: в месяц рождения, начиная с самого дня (по Киеву), один раз попадает в «Бонусы и штрафы».
 *  Сумма из KPI-плана. Удалённый админом бонус заново не создаётся */
async function birthdayBonus(staffId: number, period: string, plan: KpiPlan): Promise<void> {
  if (!(plan.birthday > 0)) return;
  const due = (await db.query(
    `SELECT 1 FROM staff s
      WHERE s.id = $1 AND s.deleted_at IS NULL AND s.role <> 'admin' AND s.birth_date IS NOT NULL
        AND to_char(s.birth_date, 'MM') = substr($2, 6, 2)
        AND (now() AT TIME ZONE '${TZ}')::date >= make_date(substr($2, 1, 4)::int, extract(month FROM s.birth_date)::int,
              LEAST(extract(day FROM s.birth_date)::int, extract(day FROM (date_trunc('month', make_date(substr($2, 1, 4)::int, extract(month FROM s.birth_date)::int, 1)) + interval '1 month - 1 day'))::int))`,
    [staffId, period],
  )).rowCount;
  if (!due) return;
  const fresh = await db.query('INSERT INTO birthday_bonuses (staff_id, period) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING staff_id', [staffId, period]);
  if (fresh.rowCount) {
    await db.query(`INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, visible) VALUES ($1,$2,'bonus',$3,'🎂 Бонус на день рождения',TRUE)`, [staffId, period, plan.birthday]);
  }
}

/** В лог деплоя: FTD меньше ftdMin с декабря, засчитанные из-за подключения по акции (для проверки на проде) */
export async function logActionFtd(): Promise<void> {
  const r = (await db.query(
    `SELECT st.name, d.tg_id, e.amount::float AS ftd, c.at,
            (SELECT coalesce(sum(y.amount), 0)::float FROM events y WHERE y.tg_id = e.tg_id AND y.type IN ('ftd','dep') AND y.created_at >= e.created_at) AS dep_sum
       FROM events e JOIN leads d ON d.tg_id = e.tg_id JOIN staff st ON st.id = d.owner_id
       JOIN LATERAL (SELECT min(x.connected_at) AS at FROM connect_sends x WHERE x.tg_id = e.tg_id AND x.connected_at IS NOT NULL AND x.reverted_at IS NULL) c ON c.at IS NOT NULL
      WHERE e.type = 'ftd' AND d.lead_role = 'lead' AND e.created_at >= '2026-11-30T22:00:00Z'`,
  )).rows as { name: string; tg_id: string; ftd: number; at: string; dep_sum: number }[];
  const small = r.filter((x) => x.dep_sum < 45);
  console.log(`Бонус FTD по акции: лидов с акцией с декабря ${r.length}, из них депозиты < $45: ${small.length}`);
  for (const x of small) console.log(`Бонус FTD по акции: ${x.name} · лид ${x.tg_id} · FTD $${x.ftd} · депозиты $${x.dep_sum} · подключён ${new Date(x.at).toISOString()}`);
}

/** В лог деплоя: у кого в этом месяце личный план и что по нему вышло */
export async function logIndPlans(): Promise<void> {
  const period = (await db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS m`)).rows[0].m as string;
  const plan = await planFor(period);
  const r = (await db.query(`SELECT g.staff_id, s.name FROM streamer_goals g JOIN staff s ON s.id = g.staff_id WHERE g.period = $1 AND (g.hours IS NOT NULL OR g.ftd IS NOT NULL) ORDER BY s.name`, [period])).rows as { staff_id: number; name: string }[];
  console.log(`Бонус личный план ${period}: стримеров ${r.length}`);
  for (const x of r) {
    const k = await kpiFor(x.staff_id, period, plan);
    console.log(`Бонус личный план: ${x.name} · часы ${(k.hoursMin / 60).toFixed(1)} из ${(k.planMin / 60).toFixed(1)} ${k.hoursDone ? '✓' : '✗'} · FTD ${k.ftdCount} из ${k.planLeads} ${k.leadsDone ? '✓' : '✗'} · ставка $${k.act.baseRate} → $${k.act.base} · лиды $${k.act.leadsPay} · всего $${k.total}`);
  }
  // Уволенные за последние 2 месяца: что у них начислено и сколько лидов ещё за ними
  const gone = (await db.query(`SELECT s.id, s.name, to_char(s.deleted_at AT TIME ZONE '${TZ}', 'DD.MM HH24:MI') AS at, (SELECT count(*)::int FROM leads WHERE owner_id = s.id) AS leads,
      to_char((now() AT TIME ZONE '${TZ}') - interval '1 month', 'YYYY-MM') AS prev FROM staff s WHERE s.deleted_at > now() - interval '60 days' AND (s.role = 'streamer' OR s.streams) ORDER BY s.deleted_at`)).rows as { id: number; name: string; at: string; leads: number; prev: string }[];
  for (const x of gone) for (const m of [x.prev, period]) {
    const k = await kpiFor(x.id, m, await planFor(m));
    console.log(`Бонус уволенный: ${x.name} (№${x.id}, удалён ${x.at}) · ${m} · часы ${(k.hoursMin / 60).toFixed(1)} · FTD ${k.ftdCount} · начислено $${k.total} · выплачено $${k.paid} · лидов за ним ${x.leads}`);
  }
  const ad = (await db.query(`SELECT DISTINCT s.id, s.name FROM erp_pairs p JOIN staff s ON s.id = p.newbie_id ORDER BY s.name`)).rows as { id: number; name: string }[];
  for (const x of ad) {
    const k = await kpiFor(x.id, period, plan);
    if (k.fullRate) console.log(`Бонус адаптация ${period}: ${x.name} · ${k.adapt?.since}–${k.adapt?.until ?? '…'} · оплачено ${((k.payMin ?? 0) / 60).toFixed(1)} ч по $${k.act.baseRate} → $${k.act.base} · лиды ${k.payCount} × $${k.act.price} · всего $${k.total}`);
  }
}

/** Расчёт за месяц по правилам KPI. Часы берутся только из зачтённых отчётов, лиды это FTD по ссылкам стримера. */
async function kpiCompute(staffId: number, period: string, plan: KpiPlan): Promise<KpiResult> {
  const hoursMin = Number(
    (await db.query(`SELECT coalesce(sum(approved_min), 0)::int AS m FROM shift_reports WHERE staff_id = $1 AND status = 'approved' AND NOT team AND to_char(day, 'YYYY-MM') = $2`, [staffId, period])).rows[0].m,
  );
  // ERP: часы новичка на адаптации (с даты добавления до её конца) обычной ставкой не оплачиваются — за адаптацию свои бонусы (erp.ts)
  const adaptMin = Number(
    (await db.query(
      `SELECT coalesce(sum(r.approved_min), 0)::int AS m FROM shift_reports r JOIN erp_pairs p ON p.newbie_id = r.staff_id
        WHERE r.staff_id = $1 AND r.status = 'approved' AND NOT r.team AND to_char(r.day, 'YYYY-MM') = $2
          AND r.day >= (p.start_at AT TIME ZONE '${TZ}')::date AND (p.adapt_done_at IS NULL OR coalesce(r.ended_at, r.started_at) < p.adapt_done_at)`,
      [staffId, period],
    )).rows[0].m,
  );
  // Адаптация входит в план месяца (часы и FTD), но ставкой оплачиваются только часы после неё; переработка сверх плана не оплачивается
  const payMin = Math.max(0, Math.min(hoursMin, plan.hours * 60) - adaptMin);
  // FTD в зарплату стримеру засчитывается, когда депозиты лида (этот FTD и додепы после него) в сумме дошли до plan.ftdMin:
  // месяц и день — по депозиту, на котором сумма дошла. FTD до plan.ftdMinFrom — как прежде, по дате FTD
  const ftdMin = Number(plan.ftdMin ?? 0) || 0;
  const ftdRows = (
    await db.query(
      `WITH f AS (
         SELECT e.id, e.created_at, coalesce(e.amount, 0)::float AS amount, (d.referrer_id IS NOT NULL) AS ref,
                to_char(e.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') AS fm,
                CASE WHEN $4::numeric <= 0 OR e.created_at < (($5::date)::timestamp AT TIME ZONE '${TZ}') THEN e.created_at
                     -- Лид подключён по акции (скидка сработала, не отменена): FTD оплачивается с момента подключения, даже если депозиты меньше ftdMin
                     WHEN cs.at IS NOT NULL THEN greatest(e.created_at, cs.at)
                     ELSE (SELECT x.created_at FROM (SELECT y.created_at, sum(coalesce(y.amount, 0)) OVER (ORDER BY y.created_at, y.id) AS run
                                                       FROM events y WHERE y.tg_id = e.tg_id AND y.type IN ('ftd','dep') AND (y.created_at, y.id) >= (e.created_at, e.id)) x
                            WHERE x.run >= $4::numeric ORDER BY x.created_at LIMIT 1) END AS qat
           FROM events e JOIN leads d ON d.tg_id = e.tg_id
           LEFT JOIN LATERAL (SELECT min(c.connected_at) AS at FROM connect_sends c WHERE c.tg_id = e.tg_id AND c.connected_at IS NOT NULL AND c.reverted_at IS NULL) cs ON TRUE
          WHERE coalesce(e.credit_to, d.owner_id) = $1 AND d.lead_role = 'lead' AND e.type = 'ftd' AND coalesce(e.raw->>'nopay', '') <> '1'
            AND e.created_at < ((to_date($2, 'YYYY-MM') + interval '1 month' + interval '1 day')::timestamp AT TIME ZONE '${TZ}'))
       SELECT amount, ref, fm, to_char(qat AT TIME ZONE '${TZ}', 'YYYY-MM') AS qm,
              EXISTS (SELECT 1 FROM erp_pairs p WHERE p.newbie_id = $1 AND f.created_at >= p.start_at AND (p.adapt_done_at IS NULL OR f.created_at < p.adapt_done_at)) AS adapt,
              to_char((qat AT TIME ZONE '${TZ}') - ($3 || ' hours')::interval, 'YYYY-MM-DD') AS dkey
         FROM f WHERE (fm = $2 AND created_at < ((to_date($2, 'YYYY-MM') + interval '1 month')::timestamp AT TIME ZONE '${TZ}')) OR to_char(qat AT TIME ZONE '${TZ}', 'YYYY-MM') = $2
            -- для недельного и месячного бонуса: FTD, оплаченные за 8 дней до месяца и в первые часы следующего (день — до cutoffH утра)
            OR (qat >= ((to_date($2, 'YYYY-MM') - interval '8 days')::timestamp AT TIME ZONE '${TZ}') AND qat < ((to_date($2, 'YYYY-MM') + interval '1 month' + interval '1 day')::timestamp AT TIME ZONE '${TZ}'))`,
      [staffId, period, String(plan.day.cutoffH), ftdMin, plan.ftdMinFrom || '2000-01-01'],
    )
  ).rows as { amount: number; ref: boolean; fm: string; qm: string | null; dkey: string | null; adapt: boolean }[];
  // Оплачиваются (лиды, бонусы за FTD и дневной) — FTD, у которых сумма дошла в этом месяце; в количество FTD (план, пороги) — все FTD месяца.
  // FTD на адаптации (ERP) не оплачиваются как лиды — за них бонус адаптации
  const ftd = ftdRows.filter((f) => f.qm === period && !f.adapt) as { amount: number; ref: boolean; dkey: string }[];
  const ftdAll = ftdRows.filter((f) => f.fm === period).length;
  const refCount = ftd.filter((f) => f.ref).length;
  const smallN = ftdRows.filter((f) => f.fm === period && f.qm !== period && (f.qm === null || f.qm > period)).length;
  // ERP: блок «Адаптация» в карточке зарплаты — даты, часы и FTD адаптации и бонусы за неё в этом месяце (они в «Премиях»)
  const ad = (await db.query(
    `SELECT to_char(p.start_at AT TIME ZONE '${TZ}', 'DD.MM') AS since, to_char(p.adapt_done_at AT TIME ZONE '${TZ}', 'DD.MM') AS until,
            (SELECT count(*) FROM events e JOIN leads d ON d.tg_id = e.tg_id
              WHERE coalesce(e.credit_to, d.owner_id) = p.newbie_id AND coalesce(d.lead_role, 'lead') = 'lead' AND e.type = 'ftd' AND coalesce(e.raw->>'nopay', '') <> '1'
                AND e.created_at >= p.start_at AND (p.adapt_done_at IS NULL OR e.created_at < p.adapt_done_at))::int AS ftd,
            coalesce((SELECT sum(a.amount) FROM staff_adjustments a WHERE a.id IN (p.ad_hours_adj, p.ad_ftd_adj) AND a.period = $2), 0)::float AS pay,
            to_char(p.start_at AT TIME ZONE '${TZ}', 'YYYY-MM') AS sm, to_char(coalesce(p.adapt_done_at, now()) AT TIME ZONE '${TZ}', 'YYYY-MM') AS em
       FROM erp_pairs p WHERE p.newbie_id = $1`,
    [staffId, period],
  )).rows[0] as { since: string; until: string | null; ftd: number; pay: number; sm: string; em: string } | undefined;
  const adapt = ad && ad.sm <= period && ad.em >= period ? { since: ad.since, until: ad.until, min: adaptMin, ftd: ad.ftd, pay: ad.pay } : null;
  await birthdayBonus(staffId, period, plan);
  const adj = (await db.query(`SELECT kind, coalesce(sum(amount), 0)::float AS s FROM staff_adjustments WHERE staff_id = $1 AND period = $2 GROUP BY kind`, [staffId, period])).rows;
  const adjBonus = Number(adj.find((x) => x.kind === 'bonus')?.s ?? 0);
  const adjPenalty = Number(adj.find((x) => x.kind === 'penalty')?.s ?? 0);
  // Из премий: бонусы за рефералов (друг клиента сделал первый депозит). Уже входят в adjBonus, отдельно только для показа
  const refRow = (await db.query(`SELECT coalesce(sum(a.amount), 0)::float AS s, count(*)::int AS n FROM referral_rewards w JOIN staff_adjustments a ON a.id = w.adjustment_id WHERE a.staff_id = $1 AND a.period = $2`, [staffId, period])).rows[0];
  const depBonusRaw = Number((await db.query(`SELECT coalesce(sum(amount), 0)::float AS s FROM dep_bonus_requests WHERE staff_id = $1 AND period = $2 AND status = 'approved'`, [staffId, period])).rows[0].s);
  const paid = Number((await db.query(`SELECT coalesce(sum(amount), 0)::float AS s FROM staff_payouts WHERE staff_id = $1 AND period = $2`, [staffId, period])).rows[0].s);

  // Личный план стримера (streamer_goals) заменяет общий: выполнил его — план выполнен, цена лида полная.
  // Полная ставка за часы — план часов И baseMinFtd (15) FTD: личный план FTD этот порог не снижает (решение владельца 30.12), ставка тогда минимальная.
  // Порог минимальной ставки (5) не выше личного плана FTD. Цена часа прежняя — от общего плана часов
  const goal = (await db.query('SELECT hours::float AS hours, ftd FROM streamer_goals WHERE staff_id = $1 AND period = $2', [staffId, period])).rows[0] as { hours: number | null; ftd: number | null } | undefined;
  const ratePlanMin = plan.hours * 60;
  const planMin = goal?.hours != null ? Math.round(goal.hours * 60) : ratePlanMin;
  const planLeads = goal?.ftd ?? plan.leads;
  const needFtd = plan.baseMinFtd || 0;
  const needFtdLow = Math.min(plan.baseLowMinFtd || 0, goal?.ftd ?? Infinity);
  const n = ftdAll;
  // Рефералы идут в FTD для плана и порогов цены (40, 50), но в «Лиды» не оплачиваются: за них отдельная ставка за реферала
  const nPay = ftd.filter((f) => !f.ref).length;
  // План по часам выполнен, только если ещё и FTD не меньше baseMinFtd: иначе часы оплачиваются по минимальной ставке
  const hoursDone = hoursMin >= planMin;
  const shiftsDone = hoursDone && n >= needFtd;
  const leadsDone = n >= planLeads;
  const tierPrice = () => plan.tiers.slice().sort((a, b) => b.from - a.from).find((t) => n >= t.from)?.price ?? plan.price;
  // Минимальная ставка тоже с условием: FTD меньше baseLowMinFtd - часы не оплачиваются (и в «по минимальным», и по факту)
  // Месяц с адаптацией ERP: остаток месяца — по полным ставкам, выполнены планы или нет (решение владельца 30.12)
  const fullRate = adapt !== null;
  const lowOk = fullRate || n >= needFtdLow;
  const low = lowOk ? plan.baseLow : 0;
  const mode = (want: 'full' | 'min' | 'actual') => {
    const m = fullRate ? 'full' : want;
    const baseRate = m === 'full' ? plan.base : m === 'min' ? low : shiftsDone ? plan.base : low;
    const price = m === 'full' ? tierPrice() : m === 'min' ? plan.priceLow : leadsDone ? tierPrice() : plan.priceLow;
    return { base: r2((baseRate * payMin) / ratePlanMin), baseRate, price, leadsPay: r2(nPay * price) };
  };
  const act = mode('actual');
  const full = mode('full');
  const min = mode('min');

  // Бонус за FTD: один уровень по сумме первого депозита, с запасом на курс брокера
  const k = 1 - plan.tol;
  const tiersSorted = plan.ftd.slice().sort((a, b) => b.over - a.over);
  const tierStats = tiersSorted.map((t) => ({ over: t.over, bonus: t.bonus, n: 0, tol: 0 }));
  let belowTier = 0;
  let ftdBonus = 0;
  const days = new Map<string, { n: number; all: number }>();
  for (const f of ftd) {
    const idx = tiersSorted.findIndex((t) => f.amount >= t.over * k);
    if (idx < 0) belowTier++;
    else {
      tierStats[idx].n++;
      if (!(f.amount > tiersSorted[idx].over)) tierStats[idx].tol++;
      ftdBonus += tiersSorted[idx].bonus;
    }
    const d = days.get(f.dkey) ?? { n: 0, all: 0 };
    d.all++;
    if (f.amount >= plan.day.min * k) d.n++;
    days.set(f.dkey, d);
  }
  const dayRows = [...days.entries()].sort().map(([d, v]) => ({ d, n: v.n, all: v.all, hit: v.n >= plan.day.count }));
  const dayBonus = dayRows.filter((x) => x.hit).length * plan.day.bonus;
  // Недельный бонус: неделя пн–вс (день до cutoffH утра, как в дневном), идёт в месяц, где воскресенье; месячный — по дням этого месяца.
  // Считаются FTD, оплачиваемые стримеру (депозиты дошли до ftdMin, не адаптация), от суммы дневного бонуса
  const pool = ftdRows.filter((f) => !f.adapt && f.dkey && f.amount >= plan.day.min * k).map((f) => f.dkey as string);
  const wk = plan.week ?? DEFAULT_PLAN.week!, mo = plan.month ?? DEFAULT_PLAN.month!;
  const weekRows: { from: string; to: string; n: number; hit: boolean }[] = [];
  {
    const dim = new Date(Date.UTC(+period.slice(0, 4), +period.slice(5, 7), 0)).getUTCDate();
    for (let d = 1; d <= dim; d++) {
      const dt = new Date(Date.UTC(+period.slice(0, 4), +period.slice(5, 7) - 1, d));
      if (dt.getUTCDay() !== 0) continue; // воскресенье
      const to = dt.toISOString().slice(0, 10), from = new Date(dt.getTime() - 6 * 86400000).toISOString().slice(0, 10);
      if (from < wk.from) continue;
      const cnt = pool.filter((x) => x >= from && x <= to).length;
      weekRows.push({ from, to, n: cnt, hit: wk.bonus > 0 && cnt >= wk.count });
    }
  }
  const weekBonus = weekRows.filter((x) => x.hit).length * wk.bonus;
  const monthN = pool.filter((x) => x.slice(0, 7) === period).length;
  const monthBonus = period >= mo.from && mo.bonus > 0 && monthN >= mo.count ? mo.bonus : 0;
  const extra = ftdBonus + dayBonus + weekBonus + monthBonus + depBonusRaw + adjBonus - adjPenalty;
  // Админу, который стримит, зарплата не начисляется: его FTD, депозиты и комиссия остаются в общем пуле
  const noPay = (await db.query(`SELECT role FROM staff WHERE id = $1`, [staffId])).rows[0]?.role === 'admin';
  if (noPay) {
    for (const m of [act, full, min]) { m.base = 0; m.leadsPay = 0; }
    ftdBonus = 0;
  }
  const dayBonusPaid = noPay ? 0 : dayBonus;
  const extraPaid = noPay ? 0 : extra;
  const total = r2(act.base + act.leadsPay + extraPaid);
  return {
    staffId,
    period,
    hoursMin,
    planMin,
    ratePlanMin,
    planLeads,
    indPlan: goal != null && (goal.hours != null || goal.ftd != null),
    needFtd,
    needFtdLow,
    shifts: Math.floor(hoursMin / (plan.shiftH * 60)),
    ftdCount: n,
    payCount: nPay,
    ftdAll,
    refCount,
    smallN,
    ftdMin,
    adapt,
    fullRate,
    payMin,
    shiftsDone,
    hoursDone,
    lowOk,
    leadsDone,
    overtimeMin: Math.max(0, hoursMin - ratePlanMin),
    act,
    full,
    min,
    ftdBonus,
    dayBonus: dayBonusPaid,
    weekBonus: noPay ? 0 : weekBonus,
    monthBonus: noPay ? 0 : monthBonus,
    weekRows,
    monthN,
    depBonus: noPay ? 0 : depBonusRaw,
    adjBonus: noPay ? 0 : adjBonus,
    refBonus: noPay ? 0 : Number(refRow.s),
    refN: Number(refRow.n),
    adjPenalty: noPay ? 0 : adjPenalty,
    total,
    fullTotal: r2(full.base + full.leadsPay + extraPaid),
    minTotal: r2(min.base + min.leadsPay + extraPaid),
    paid,
    due: r2(Math.max(0, total - paid)), // переплата не долг сотрудника: «к выплате» не меньше нуля
    tiers: tierStats,
    belowTier,
    dayRows: dayRows.filter((x) => x.hit || x.n >= 3),
  };
}

/** KPI за месяц. Если месяц закрыт, берём зафиксированный расчёт (выплаты считаются по факту, они идут и после закрытия). */
export async function kpiFor(staffId: number, period: string, plan: KpiPlan): Promise<KpiResult> {
  const snap = (await db.query('SELECT data FROM kpi_closed WHERE period = $1 AND staff_id = $2', [period, staffId])).rows[0];
  if (!snap) return kpiCompute(staffId, period, plan);
  const k = snap.data as KpiResult;
  const paid = Number((await db.query(`SELECT coalesce(sum(amount), 0)::float AS s FROM staff_payouts WHERE staff_id = $1 AND period = $2`, [staffId, period])).rows[0].s);
  return { ...k, paid, due: r2(Math.max(0, k.total - paid)) };
}

/** План, по которому месяц был закрыт (для закрытого месяца), иначе текущий */
export async function planFor(period: string): Promise<KpiPlan> {
  const row = (await db.query('SELECT plan FROM month_closes WHERE period = $1', [period])).rows[0];
  if (!row) return getPlan();
  const d = row.plan as Partial<KpiPlan>;
  // Закрытые месяцы до появления условия по FTD и бонуса тимлиду за всю команду считаются без них
  return { ...DEFAULT_PLAN, baseMinFtd: 0, leadAll: 0, ...d, depTiers: normTiers(d.depTiers), depStart: d.depStart ?? null, day: { ...DEFAULT_PLAN.day, ...(d.day ?? {}) }, week: { ...DEFAULT_PLAN.week!, ...(d.week ?? {}) }, month: { ...DEFAULT_PLAN.month!, ...(d.month ?? {}) }, goals: { ...DEFAULT_PLAN.goals, ...(d.goals ?? {}) } };
}

export const prevPeriod = (p: string): string => {
  const y = Number(p.slice(0, 4));
  const m = Number(p.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

export async function isClosed(period: string): Promise<boolean> {
  return (await db.query('SELECT 1 FROM month_closes WHERE period = $1', [period])).rowCount! > 0;
}

/** Закрывает месяц: расчёт каждого стримера записывается и дальше не пересчитывается. Бросает ошибку, если месяц уже закрыт. */
export async function closeMonth(period: string, byStaffId: number | null): Promise<{ streamers: number; total: number }> {
  const plan = await getPlan();
  const ids = (await db.query(`SELECT id FROM staff WHERE (role = 'streamer' OR streams) ORDER BY id`)).rows.map((r: any) => r.id as number);
  const calc: [number, KpiResult][] = [];
  for (const id of ids) calc.push([id, await kpiCompute(id, period, plan)]);
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const ins = await c.query('INSERT INTO month_closes (period, closed_by, plan) VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING', [period, byStaffId, JSON.stringify(plan)]);
    if (!ins.rowCount) throw new Error('Месяц уже закрыт');
    for (const [id, k] of calc) await c.query('INSERT INTO kpi_closed (period, staff_id, data) VALUES ($1,$2,$3::jsonb)', [period, id, JSON.stringify(k)]);
    await c.query('DELETE FROM month_holds WHERE period = $1', [period]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  return { streamers: calc.length, total: r2(calc.reduce((a, [, k]) => a + k.total, 0)) };
}

/** Разово (просьба владельца, 03.12.2026): невыполненный день — меньше 1 ч 30 мин за день (допуск по смене 90 мин при смене 3 ч).
 *  Дни без причины, где уже набрано от 1 ч 30 мин, убираются у всех (штрафов по ним не было). Метка short_tol_90 */
export async function shortTol90(): Promise<void> {
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = 'short_tol_90'`)).rowCount) return;
  await db.query(`INSERT INTO kpi_settings (id, data) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING`);
  await db.query(`UPDATE kpi_settings SET data = data || jsonb_build_object('shiftTolMin', 90) WHERE id = 1`);
  const plan = await getPlan();
  const need = Math.max(0, Math.round(plan.shiftH * 60 - shiftTolMin(plan)));
  const r = await db.query(
    `DELETE FROM shift_shortfalls f WHERE f.reason IS NULL AND f.dismissed_at IS NULL AND f.accepted_at IS NULL AND f.penalty_id IS NULL
       AND coalesce((SELECT sum(coalesce(approved_min, declared_min)) FROM shift_reports r WHERE NOT r.team AND r.staff_id = f.staff_id AND r.day = f.day AND r.status IN ('approved','pending')), 0) >= $1`,
    [need],
  );
  console.log(`Норма дня ${need} мин: убрано невыполненных дней без причины — ${r.rowCount}`);
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('short_tol_90', $1) ON CONFLICT (key) DO NOTHING`, [String(r.rowCount)]);
}

/** Разово (просьба владельца): бонусы за конкурс 27.11–30.11, выписанные 1 декабря, переносятся в ноябрь (30.11).
 *  Если ноябрь уже закрыт, сумма бонуса добавляется к зафиксированному ноябрьскому расчёту сотрудника, остальное не пересчитывается */
export async function moveContestBonusesToNov(): Promise<void> {
  await moveBonusesToNov('contest_nov_move_1', `comment ILIKE 'Конкурс в период 27.11%'`);
  // Ещё два бонуса Дарьи за ноябрь, выписанные 1 декабря
  await moveBonusesToNov('contest_nov_move_2',
    `staff_id IN (SELECT id FROM staff WHERE name = 'Дарья') AND (created_at AT TIME ZONE 'Europe/Kyiv')::date = '2026-12-01'
     AND (comment ILIKE '(30.11)%Индивидуальные условия%' OR comment ILIKE '4 FTD / daily%')`);
  // Эти же бонусы могли быть выписаны сразу в ноябрь (тимлидер был на ноябре) — тогда первые два переноса их не нашли:
  // ставим месяц ноябрь и дату 30.11, к закрытому ноябрю добавляем сумму только тех, что не вошли в ноябрьский расчёт при закрытии
  await moveBonusesAny('contest_nov_move_3',
    `(a.created_at AT TIME ZONE 'Europe/Kyiv')::date = '2026-12-01' AND (a.comment ILIKE 'Конкурс в период 27.11%'
      OR (a.staff_id IN (SELECT id FROM staff WHERE name = 'Дарья') AND (a.comment ILIKE '(30.11)%Индивидуальные условия%' OR a.comment ILIKE '4 FTD / daily%')))`);
  // Четвёртый заход: шире поиск (без первой буквы — регистр кириллицы в базе может не сравниваться, любое имя сотрудника),
  // и в лог — какие бонусы от 30.11–02.12 есть до и после, чтобы увидеть результат в логе деплоя
  const v4 = !(await db.query(`SELECT 1 FROM app_settings WHERE key = 'contest_nov_move_4'`)).rowCount;
  if (v4) await logDec1Bonuses('до');
  await moveBonusesAny('contest_nov_move_4',
    `(a.created_at AT TIME ZONE 'Europe/Kyiv')::date = '2026-12-01' AND (a.comment LIKE '%онкурс%' OR a.comment LIKE '%ндивидуальн%услови%' OR a.comment LIKE '%FTD%daily%')`);
  if (v4) await logDec1Bonuses('после');
}
async function logDec1Bonuses(when: string): Promise<void> {
  const r = (await db.query(
    `SELECT a.id, s.name, a.period, to_char(a.created_at AT TIME ZONE 'Europe/Kyiv', 'DD.MM HH24:MI') AS d, a.amount::float AS amount, left(coalesce(a.comment, ''), 40) AS c
       FROM staff_adjustments a JOIN staff s ON s.id = a.staff_id
      WHERE a.kind = 'bonus' AND a.created_at >= TIMESTAMP '2026-11-30 00:00' AT TIME ZONE 'Europe/Kyiv' AND a.created_at < TIMESTAMP '2026-12-03 00:00' AT TIME ZONE 'Europe/Kyiv'
      ORDER BY a.id`)).rows;
  console.log(`Бонусы 30.11–02.12 ${when} переноса: ${r.length}`);
  for (const x of r) console.log(`Бонус #${x.id} ${x.name} · месяц ${x.period} · ${x.d} · $${x.amount} · ${x.c}`);
}
async function moveBonusesAny(key: string, where: string): Promise<void> {
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = $1`, [key])).rowCount) return;
  const closedAt = (await db.query(`SELECT closed_at FROM month_closes WHERE period = '2026-11'`)).rows[0]?.closed_at as Date | undefined;
  const moved = (await db.query(
    `WITH t AS (SELECT a.id, a.staff_id, a.amount::float AS amount, a.period AS old_p, a.created_at AS old_c FROM staff_adjustments a
                 WHERE a.kind = 'bonus' AND a.period IN ('2026-11','2026-12') AND ${where}),
          u AS (UPDATE staff_adjustments s SET period = '2026-11', created_at = (TIMESTAMP '2026-11-30 12:00' AT TIME ZONE 'Europe/Kyiv')
                  FROM t WHERE s.id = t.id RETURNING t.staff_id, t.amount, t.old_p, t.old_c)
     SELECT * FROM u`,
  )).rows as { staff_id: number; amount: number; old_p: string; old_c: Date }[];
  if (closedAt) {
    const sum = new Map<number, number>();
    // В расчёт при закрытии вошли ноябрьские бонусы, выписанные до закрытия; остальные добавляем
    for (const m of moved) if (m.old_p === '2026-12' || new Date(m.old_c) > new Date(closedAt)) sum.set(m.staff_id, (sum.get(m.staff_id) ?? 0) + m.amount);
    for (const [id, add] of sum) {
      await db.query(
        `UPDATE kpi_closed k SET data = k.data
            || jsonb_build_object('adjBonus', round(((k.data->>'adjBonus')::numeric + $3)::numeric, 2),
                                  'total', round(((k.data->>'total')::numeric + $3)::numeric, 2),
                                  'fullTotal', round(((k.data->>'fullTotal')::numeric + $3)::numeric, 2),
                                  'minTotal', round(((k.data->>'minTotal')::numeric + $3)::numeric, 2))
          WHERE k.period = $1 AND k.staff_id = $2 AND (SELECT role FROM staff WHERE id = $2) <> 'admin'`,
        ['2026-11', id, add],
      );
    }
  }
  console.log(`Бонусы перенесены в ноябрь (${key}): ${moved.length}`);
  await db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [key, String(moved.length)]);
}
async function moveBonusesToNov(key: string, where: string): Promise<void> {
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = $1`, [key])).rowCount) return;
  const moved = (await db.query(
    `UPDATE staff_adjustments SET period = '2026-11', created_at = (TIMESTAMP '2026-11-30 12:00' AT TIME ZONE 'Europe/Kyiv')
      WHERE period = '2026-12' AND kind = 'bonus' AND ${where} RETURNING staff_id, amount::float AS amount`,
  )).rows as { staff_id: number; amount: number }[];
  // Закрытый ноябрь не пересчитываем целиком: к зафиксированному расчёту добавляем только сумму бонуса (у админа зарплаты нет — не трогаем)
  if (moved.length && (await isClosed('2026-11'))) {
    const sum = new Map<number, number>();
    for (const m of moved) sum.set(m.staff_id, (sum.get(m.staff_id) ?? 0) + m.amount);
    for (const [id, add] of sum) {
      await db.query(
        `UPDATE kpi_closed k SET data = k.data
            || jsonb_build_object('adjBonus', round(((k.data->>'adjBonus')::numeric + $3)::numeric, 2),
                                  'total', round(((k.data->>'total')::numeric + $3)::numeric, 2),
                                  'fullTotal', round(((k.data->>'fullTotal')::numeric + $3)::numeric, 2),
                                  'minTotal', round(((k.data->>'minTotal')::numeric + $3)::numeric, 2))
          WHERE k.period = $1 AND k.staff_id = $2 AND (SELECT role FROM staff WHERE id = $2) <> 'admin'`,
        ['2026-11', id, add],
      );
    }
  }
  console.log(`Бонусы перенесены в ноябрь (${key}): ${moved.length}`);
  await db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [key, String(moved.length)]);
}

/** Количество отчётов за месяц, которые ещё не проверены или не закончены */
export async function unreviewed(period: string): Promise<number> {
  return Number((await db.query(`SELECT count(*)::int AS n FROM shift_reports WHERE status IN ('pending','live') AND to_char(day, 'YYYY-MM') = $1`, [period])).rows[0].n);
}

/**
 * Скриншоты отчётов о сменах удаляются каждую неделю — в понедельник после 03:00 по Киеву (решение владельца 24.12, место на сервере):
 * у проверенных отчётов (не pending/live) за дни до этого понедельника пропадает картинка. Отчёты, время и зарплата не меняются.
 * Непроверенные отчёты не трогаем — картинка нужна для проверки, удалится в следующий понедельник после проверки.
 * Разово при первом запуске (метка shots_purge_now_1) удаляются все уже проверенные — по просьбе владельца, не дожидаясь понедельника.
 */
export async function autoPurgeShots(): Promise<{ period: string; n: number; mb: number } | null> {
  // Понедельник текущей недели (до 03:00 понедельника — ещё прошлой)
  const mon = (await db.query(`SELECT to_char(date_trunc('week', (now() AT TIME ZONE '${TZ}') - interval '3 hours'), 'YYYY-MM-DD') AS d, to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS today`)).rows[0];
  const now1 = !(await db.query(`SELECT 1 FROM app_settings WHERE key = 'shots_purge_now_1'`)).rowCount;
  const done = (await db.query(`SELECT value FROM app_settings WHERE key = 'shots_purged_week'`)).rows[0]?.value as string | undefined;
  if (!now1 && done && done >= mon.d) return null;
  // Разовая очистка — все проверенные по сегодня включительно; обычная — до понедельника
  const cut: string = now1 ? mon.today : mon.d;
  const r = (await db.query(
    `WITH old AS (SELECT id, octet_length(screenshot) AS b FROM shift_reports
                   WHERE screenshot IS NOT NULL AND status NOT IN ('pending','live') AND day ${now1 ? '<=' : '<'} $1::date),
          x AS (UPDATE shift_reports s SET screenshot = NULL, screenshot_type = NULL FROM old WHERE s.id = old.id RETURNING old.b)
     SELECT count(*)::int AS n, coalesce(sum(b), 0)::float AS b FROM x`,
    [cut],
  )).rows[0];
  await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('shots_purged_week', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [mon.d]);
  if (now1) await db.query(`INSERT INTO app_settings (key, value) VALUES ('shots_purge_now_1', $1) ON CONFLICT (key) DO NOTHING`, [String(r.n)]);
  // Место в базе: VACUUM FULL переписывает таблицу без удалённых картинок и отдаёт место диску (таблица без картинок маленькая)
  if (r.n) await db.query('VACUUM FULL shift_reports').catch((e) => console.error('VACUUM shift_reports', e));
  const mb = Math.round((Number(r.b) / 1048576) * 10) / 10;
  const chat = process.env.ALERT_TG_CHAT_ID || process.env.BACKUP_TG_CHAT_ID;
  const when = now1 ? `по ${cut.split('-').reverse().join('.')} включительно` : `до ${cut.split('-').reverse().join('.')}`;
  if (r.n && chat && process.env.BOT_TOKEN) {
    const text = `🧹 Hunter: удалены скриншоты проверенных отчётов о сменах ${when}: ${r.n} шт., около ${mb.toLocaleString('ru-RU')} МБ. Отчёты и зарплата не изменились. Картинки остались в копии базы за прошлую ночь. Дальше — каждый понедельник в 03:00.`;
    await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text }) }).catch(() => {});
  }
  return { period: when, n: r.n, mb };
}

/**
 * Автозакрытие прошлого месяца в 03:00 первого числа (по Киеву). Ждёт, пока проверены все отчёты месяца,
 * и не трогает месяц, который админ открыл заново.
 */
export async function autoCloseMonth(): Promise<string | null> {
  const t = (await db.query(`SELECT extract(day FROM now() AT TIME ZONE '${TZ}')::int AS d, extract(hour FROM now() AT TIME ZONE '${TZ}')::int AS h`)).rows[0];
  if (t.d === 1 && t.h < 3) return null;
  const prev = prevPeriod(await currentPeriod());
  if (await isClosed(prev)) return null;
  if ((await db.query('SELECT 1 FROM month_holds WHERE period = $1', [prev])).rowCount) return null;
  if (!(await db.query(`SELECT 1 FROM staff WHERE (role = 'streamer' OR streams) LIMIT 1`)).rowCount) return null;
  if ((await unreviewed(prev)) > 0) return null;
  try {
    const r = await closeMonth(prev, null);
    const chat = process.env.ALERT_TG_CHAT_ID || process.env.BACKUP_TG_CHAT_ID;
    if (chat && process.env.BOT_TOKEN) {
      const text = `🔒 Hunter: месяц ${prev} закрыт автоматически. Начислено стримерам $${r.total.toLocaleString('ru-RU')} (${r.streamers} чел.). Выплаты: Бухгалтерия → Выплаты и авансы.`;
      await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text }) }).catch(() => {});
    }
    return prev;
  } catch {
    return null;
  }
}

type Pre = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
interface Helpers {
  need: (...roles: Role[]) => Pre;
  str: (v: unknown, max?: number) => string;
  num: (v: unknown) => number;
}

const IMG_OK = (b: Buffer) => b.length > 12 && ((b[0] === 0xff && b[1] === 0xd8) || b.subarray(1, 4).toString() === 'PNG' || (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP'));
const imgType = (b: Buffer) => (b[0] === 0xff ? 'image/jpeg' : b.subarray(1, 4).toString() === 'PNG' ? 'image/png' : 'image/webp');

export async function accountingRoutes(app: FastifyInstance, h: Helpers): Promise<void> {
  const { need, str } = h;
  // Смены, отчёты и свои цифры: стример или админ, который тоже стримит
  const streamBase = need('streamer', 'admin');
  const stream = async (req: FastifyRequest, reply: FastifyReply) => {
    await streamBase(req, reply);
    if (reply.sent) return;
    if (req.staff!.role === 'admin' && !req.staff!.streams) return reply.code(403).send({ error: 'Нет доступа' });
  };
  const admin = need('admin');
  const anyStaff = need();

  const fieldsDef = async (activeOnly = true) =>
    (await db.query(`SELECT id, name, kind, required, on_dashboard, active, sort FROM report_fields ${activeOnly ? 'WHERE active' : ''} ORDER BY sort, id`)).rows;

  // ----- Настройки KPI -----
  app.get('/kpi/settings', { preHandler: admin }, async () => getPlan());
  app.put('/kpi/settings', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const cur = await getPlan();
    const n = (v: unknown, d: number, min = 0, max = 1e6) => (Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : d);
    const next: KpiPlan = {
      hours: n(b.hours, cur.hours, 1, 744),
      shiftH: n(b.shiftH, cur.shiftH, 0.5, 24),
      leads: n(b.leads, cur.leads, 0, 10000),
      base: n(b.base, cur.base),
      baseLow: n(b.baseLow, cur.baseLow),
      baseMinFtd: n(b.baseMinFtd, cur.baseMinFtd, 0, 10000),
      baseLowMinFtd: n(b.baseLowMinFtd, cur.baseLowMinFtd ?? 0, 0, 10000),
      ftdMin: n(b.ftdMin, cur.ftdMin ?? 0, 0, 1e6),
      ftdMinFrom: cur.ftdMinFrom,
      price: n(b.price, cur.price),
      priceLow: n(b.priceLow, cur.priceLow),
      tiers: Array.isArray(b.tiers) ? b.tiers.map((t: any) => ({ from: n(t.from, 0), price: n(t.price, 0) })).filter((t: any) => t.from > 0) : cur.tiers,
      ftd: Array.isArray(b.ftd) ? b.ftd.map((t: any) => ({ over: n(t.over, 0), bonus: n(t.bonus, 0) })).filter((t: any) => t.over > 0) : cur.ftd,
      day: { count: n(b.day?.count, cur.day.count, 1, 100), min: n(b.day?.min, cur.day.min), bonus: n(b.day?.bonus, cur.day.bonus), cutoffH: n(b.day?.cutoffH, cur.day.cutoffH, 0, 12) },
      week: { count: n(b.week?.count, cur.week?.count ?? 10, 1, 1000), bonus: n(b.week?.bonus, cur.week?.bonus ?? 100), from: cur.week?.from ?? '2026-12-21' },
      month: { count: n(b.month?.count, cur.month?.count ?? 30, 1, 10000), bonus: n(b.month?.bonus, cur.month?.bonus ?? 200), from: cur.month?.from ?? '2026-12' },
      tol: n(b.tol, cur.tol, 0, 0.5),
      shiftTol: n(b.shiftTol, cur.shiftTol, 0, 0.5),
      shiftTolMin: n(b.shiftTolMin, shiftTolMin(cur), 0, 720),
      advance: n(b.advance, cur.advance),
      advMinHours: n(b.advMinHours, cur.advMinHours ?? 0, 0, 744),
      advMinFtd: n(b.advMinFtd, cur.advMinFtd ?? 0, 0, 10000),
      birthday: n(b.birthday, cur.birthday),
      leadShift: n(b.leadShift, cur.leadShift),
      leadLeads: n(b.leadLeads, cur.leadLeads),
      leadAll: n(b.leadAll, cur.leadAll),
      depTiers: cur.depTiers,
      depStart: cur.depStart,
      goals: {
        regs: n(b.goals?.regs, cur.goals.regs, 0, 1e6),
        ftd: n(b.goals?.ftd, cur.goals.ftd, 0, 1e6),
        ftdSum: n(b.goals?.ftdSum, cur.goals.ftdSum, 0, 1e9),
        deposits: n(b.goals?.deposits, cur.goals.deposits, 0, 1e9),
        commission: n(b.goals?.commission, cur.goals.commission, 0, 1e9),
        net: n(b.goals?.net, cur.goals.net, 0, 1e9),
      },
    };
    if (Array.isArray(b.depTiers)) {
      const tiers = normTiers(b.depTiers.map((t: any) => ({ from: n(t?.from, 0, 0, 1e9), bonus: n(t?.bonus, 0, 0, 1e6) })));
      for (let i = 1; i < tiers.length; i++) if (tiers[i].from <= tiers[i - 1].from) return reply.code(400).send({ error: 'Пороги градаций должны расти: каждая следующая сумма больше предыдущей' });
      next.depTiers = tiers;
      // Дата первого включения бонусов хранится для справки: запрашивать можно и по старым лидам
      if (!next.depStart && tiers.some((t) => t.bonus > 0)) next.depStart = new Date().toISOString();
    }
    await db.query('UPDATE kpi_settings SET data = $1::jsonb WHERE id = 1', [JSON.stringify(next)]);
    const recalc = await recalcOpenMonths(next);
    return { ok: true, plan: next, recalc };
  });

  // ----- Поля формы отчёта -----
  app.get('/report-fields', { preHandler: anyStaff }, async (req) => fieldsDef(req.staff!.role !== 'admin'));
  app.put('/report-fields', { preHandler: admin }, async (req, reply) => {
    const list = (req.body as any)?.fields;
    if (!Array.isArray(list) || list.length > 30) return reply.code(400).send({ error: 'Неверный список полей' });
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      const f = list[i] ?? {};
      const name = str(f.name, 60);
      if (!name) return reply.code(400).send({ error: 'У каждого поля нужно название' });
      const kind = ['number', 'text', 'link', 'mmss'].includes(f.kind) ? f.kind : 'number';
      rows.push({ id: Number(f.id) || null, name, kind, required: Boolean(f.required), on_dashboard: Boolean(f.on_dashboard) && kind === 'number', active: f.active !== false, sort: i + 1 });
    }
    const keep = rows.map((r) => r.id).filter(Boolean);
    // Удалённые из списка поля удаляем совсем: старые отчёты хранят значения вместе с названиями, они не пострадают
    await db.query(`DELETE FROM report_fields WHERE NOT (id = ANY($1::int[]))`, [keep]);
    for (const r of rows) {
      if (r.id) await db.query('UPDATE report_fields SET name=$2, kind=$3, required=$4, on_dashboard=$5, active=$6, sort=$7 WHERE id=$1', [r.id, r.name, r.kind, r.required, r.on_dashboard, r.active, r.sort]);
      else await db.query('INSERT INTO report_fields (name, kind, required, on_dashboard, active, sort) VALUES ($1,$2,$3,$4,$5,$6)', [r.name, r.kind, r.required, r.on_dashboard, r.active, r.sort]);
    }
    return { ok: true, fields: await fieldsDef(false) };
  });

  // ----- Смены (стример) -----
  const todayInfo = async (staffId: number) => {
    const t = (
      await db.query(
        `SELECT coalesce(sum(approved_min) FILTER (WHERE status = 'approved'), 0)::int AS approved,
                coalesce(sum(declared_min) FILTER (WHERE status = 'pending'), 0)::int AS pending
           FROM shift_reports WHERE staff_id = $1 AND NOT team AND day = (now() AT TIME ZONE '${TZ}')::date`,
        [staffId],
      )
    ).rows[0];
    return { approvedToday: t.approved as number, pendingToday: t.pending as number };
  };

  app.get('/shifts/current', { preHandler: stream }, async (req) => {
    const me = req.staff!;
    const live = (await db.query(`SELECT id, stream_url, stream_url2, started_at FROM shift_reports WHERE staff_id = $1 AND status = 'live' AND NOT team ORDER BY id DESC LIMIT 1`, [me.id])).rows[0] ?? null;
    const awaiting = (await db.query(`SELECT id, started_at, ended_at, to_char(day, 'YYYY-MM-DD') AS day FROM shift_reports WHERE staff_id = $1 AND status = 'await' ORDER BY id`, [me.id])).rows;
    return { live, awaiting, now: new Date().toISOString(), ...(await todayInfo(me.id)), fields: await fieldsDef(true) };
  });

  // Админ открывает смену за стримера (например, когда тот забыл): та же ссылка на эфир, дальше стример заканчивает смену сам
  // Вторая ссылка на эфир — по желанию: пусто → null, не ссылка → false (ошибка)
  const url2Of = (v: unknown): string | null | false => {
    const raw = str(v, 500);
    if (!raw.trim()) return null;
    const u = raw.match(/https?:\/\/[^\s]+/i)?.[0] ?? '';
    return /^https?:\/\/[^\s]+\.[^\s]+$/i.test(u) ? u : false;
  };
  app.post('/shifts/start-for', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sid = Number(b.staff_id);
    const url = str(b.stream_url, 500).match(/https?:\/\/[^\s]+/i)?.[0] ?? '';
    if (!/^https?:\/\/[^\s]+\.[^\s]+$/i.test(url)) return reply.code(400).send({ error: 'Вставьте ссылку на эфир, например https://tiktok.com/@name/live' });
    const st = (await db.query(`SELECT id FROM staff WHERE id = $1 AND (role = 'streamer' OR streams) AND active`, [sid])).rows[0];
    if (!st) return reply.code(404).send({ error: 'Стример не найден' });
    if ((await db.query(`SELECT 1 FROM shift_reports WHERE staff_id = $1 AND status = 'live' AND NOT team`, [sid])).rowCount) return reply.code(409).send({ error: 'У этого стримера смена уже идёт' });
    const u2 = url2Of(b.stream_url2);
    if (u2 === false) return reply.code(400).send({ error: 'Вторая ссылка не похожа на ссылку, например https://youtube.com/live/…' });
    const r = await db.query(`INSERT INTO shift_reports (staff_id, stream_url, stream_url2, day) VALUES ($1,$2,$3,(now() AT TIME ZONE '${TZ}')::date) RETURNING id`, [sid, url, u2]);
    void announceLive(sid, url, u2);
    return { ok: true, id: r.rows[0].id };
  });

  app.post('/shifts/start', { preHandler: stream }, async (req, reply) => {
    const me = req.staff!;
    // Из вставленного текста берём первую ссылку (TikTok и другие делятся текстом со ссылкой внутри)
    const url = str((req.body as any)?.stream_url, 500).match(/https?:\/\/[^\s]+/i)?.[0] ?? '';
    if (!/^https?:\/\/[^\s]+\.[^\s]+$/i.test(url)) return reply.code(400).send({ error: 'Вставьте ссылку на эфир, например https://tiktok.com/@name/live' });
    if ((await db.query(`SELECT 1 FROM shift_reports WHERE staff_id = $1 AND status = 'live'`, [me.id])).rowCount) return reply.code(409).send({ error: 'Смена уже идёт' });
    const u2 = url2Of((req.body as any)?.stream_url2);
    if (u2 === false) return reply.code(400).send({ error: 'Вторая ссылка не похожа на ссылку, например https://youtube.com/live/…' });
    const r = await db.query(`INSERT INTO shift_reports (staff_id, stream_url, stream_url2, day) VALUES ($1,$2,$3,(now() AT TIME ZONE '${TZ}')::date) RETURNING id`, [me.id, url, u2]);
    void announceLive(me.id, url, u2);
    return { ok: true, id: r.rows[0].id };
  });

  // Значения полей отчёта по текущим настройкам формы (requireAll: проверять обязательные поля)
  const parseFields = async (given: Record<string, unknown>, requireAll: boolean): Promise<{ error: string } | { fields: { name: string; kind: string; value: string | number | null }[] }> => {
    const defs = await fieldsDef(true);
    const fields: { name: string; kind: string; value: string | number | null }[] = [];
    for (const d of defs) {
      const raw = given[String(d.id)];
      const has = raw !== undefined && raw !== null && String(raw).trim() !== '';
      if (!has) {
        if (d.required && requireAll) return { error: `Заполните поле «${d.name}»` };
        fields.push({ name: d.name, kind: d.kind, value: null });
        continue;
      }
      if (d.kind === 'number') {
        const v = Number(String(raw).replace(',', '.'));
        if (!Number.isFinite(v) || v < 0 || v > 1e9) return { error: `Поле «${d.name}»: введите число` };
        fields.push({ name: d.name, kind: d.kind, value: v });
      } else if (d.kind === 'mmss') {
        // Минуты и секунды: «2:35» (или число секунд) → строка «М:СС»
        const t = String(raw).trim();
        const m = /^(\d{1,3}):([0-5]?\d)$/.exec(t);
        const sec = m ? Number(m[1]) * 60 + Number(m[2]) : /^\d+$/.test(t) ? Number(t) : NaN;
        if (!Number.isFinite(sec) || sec < 0 || sec > 999 * 60) return { error: `Поле «${d.name}»: выберите минуты и секунды` };
        fields.push({ name: d.name, kind: d.kind, value: Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') });
      } else if (d.kind === 'link') {
        const v = str(raw, 500);
        if (!/^https?:\/\/[^\s]+$/i.test(v)) return { error: `Поле «${d.name}»: вставьте ссылку` };
        fields.push({ name: d.name, kind: d.kind, value: v });
      } else fields.push({ name: d.name, kind: d.kind, value: str(raw, 500) });
    }
    return { fields };
  };

  // Админ добавляет отчёт за прошедший день: сразу проверенный и зачтённый (для переноса того, что было до запуска системы)
  app.post('/shifts/add', { preHandler: admin, bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, any>;
    const sid = Number(b.staff_id);
    if (!(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND (role = 'streamer' OR streams)`, [sid])).rowCount) return reply.code(404).send({ error: 'Выберите стримера' });
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(b.start))) return reply.code(400).send({ error: 'Укажите дату и время начала эфира' });
    const mins = Math.trunc(Number(b.declared_min));
    // Админ указывает любое время (переработка, перенос нескольких дней); 1000 ч — защита от опечатки
    if (!Number.isFinite(mins) || mins < 1 || mins > 60000) return reply.code(400).send({ error: 'Время эфира от 1 минуты до 1000 часов' });
    const t = (await db.query(`SELECT ($1::timestamp AT TIME ZONE '${TZ}') AS s, to_char($1::timestamp, 'YYYY-MM-DD') AS day, to_char($1::timestamp, 'YYYY-MM') AS pm`, [String(b.start)]).catch(() => null))?.rows[0];
    if (!t) return reply.code(400).send({ error: 'Укажите дату и время начала эфира' });
    if (+t.s > Date.now() + 10 * 60_000) return reply.code(400).send({ error: 'Начало эфира не может быть в будущем' });
    if (await isClosed(t.pm)) return reply.code(409).send({ error: 'Месяц закрыт. Откройте его заново в Бухгалтерии, добавьте отчёт и закройте месяц снова.' });
    const pf = await parseFields((b.fields ?? {}) as Record<string, unknown>, false);
    if ('error' in pf) return reply.code(400).send({ error: pf.error });
    let photo: Buffer | null = null;
    if (typeof b.screenshot === 'string' && b.screenshot) {
      photo = Buffer.from(b.screenshot.replace(/^data:[^,]*,/, ''), 'base64');
      if (!IMG_OK(photo)) return reply.code(400).send({ error: 'Скриншот должен быть картинкой JPG, PNG или WebP' });
      if (photo.length > 6 * 1024 * 1024) return reply.code(400).send({ error: 'Скриншот больше 6 МБ' });
    }
    await db.query(
      `INSERT INTO shift_reports (staff_id, status, started_at, ended_at, day, declared_min, approved_min, declared_start, fields, comment, screenshot, screenshot_type, reviewed_by, reviewed_at)
       VALUES ($1,'approved',$2::timestamptz,$2::timestamptz + make_interval(mins => $3::int),$4::date,$3::int,$3::int,$2::timestamptz,$5::jsonb,$6,$7,$8,$9,now())`,
      [sid, t.s, mins, t.day, JSON.stringify(pf.fields), str(b.comment, 1000) || null, photo, photo ? imgType(photo) : null, me.id],
    );
    return { ok: true };
  });

  // Закрыть смену без отчёта: данные потом внесёт сам стример (у него это задача). Админ - любую, тимлид - своей команды,
  // стример - свою (статистика эфира приходит не сразу, отчёт заполнит позже)
  app.post<{ Params: { id: string } }>('/shifts/:id/close', { preHandler: need('streamer', 'admin', 'teamlead', 'analyst', 'buyer') }, async (req, reply) => {
    const me = req.staff!;
    const r = await db.query(
      `UPDATE shift_reports SET status = 'await', ended_at = now() WHERE id = $1 AND status = 'live' AND NOT team
          AND ($2 OR staff_id = $3 OR ($4 AND staff_id IN (SELECT id FROM staff WHERE parent_id = $3)))`,
      [Number(req.params.id), me.role === 'admin', me.id, me.role === 'teamlead'],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Идущая смена не найдена' });
    return { ok: true };
  });

  // Отчёт отправляет стример; админ (любого) или тимлид (своей команды) может заполнить его за стримера (смена идёт или ждёт отчёта)
  app.post<{ Params: { id: string } }>('/shifts/:id/finish', { preHandler: need('streamer', 'admin', 'teamlead', 'analyst', 'buyer'), bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, any>;
    const row = (await db.query(`SELECT id, started_at FROM shift_reports WHERE id = $1 AND ($2 OR staff_id = $3 OR ($4 AND staff_id IN (SELECT id FROM staff WHERE parent_id = $3))) AND status IN ('live','await')`, [Number(req.params.id), me.role === 'admin', me.id, me.role === 'teamlead'])).rows[0];
    if (!row) return reply.code(404).send({ error: 'Смена не найдена или уже отправлена' });
    const declared = Math.trunc(Number(b.declared_min));
    if (!Number.isFinite(declared) || declared < 1 || declared > 720) return reply.code(400).send({ error: 'Укажите время эфира в минутах, от 1 до 720' });
    // Начало эфира по Киеву, «ГГГГ-ММ-ДДTЧЧ:ММ»: не в будущем и не старше двух суток
    let declaredStart: Date | null = null;
    if (b.start !== undefined && b.start !== null && String(b.start) !== '') {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(b.start))) return reply.code(400).send({ error: 'Укажите дату и время начала эфира' });
      const t = (await db.query(`SELECT ($1::timestamp AT TIME ZONE '${TZ}') AS t`, [String(b.start)]).catch(() => null))?.rows[0]?.t as Date | undefined;
      if (!t || Number.isNaN(+t)) return reply.code(400).send({ error: 'Укажите дату и время начала эфира' });
      if (+t > Date.now() + 10 * 60_000) return reply.code(400).send({ error: 'Начало эфира не может быть в будущем' });
      // Не раньше двух суток до начала этой смены: отчёт по закрытой без данных смене можно заполнить и позже
      if (+t < Math.min(Date.now(), +new Date(row.started_at)) - 48 * 3600_000) return reply.code(400).send({ error: 'Начало эфира не раньше двух суток до начала смены' });
      declaredStart = t;
    }
    // Скриншот обязателен: только настоящие jpg/png/webp до 6 МБ
    const rawPhoto = b.screenshot;
    if (typeof rawPhoto !== 'string' || !rawPhoto) return reply.code(400).send({ error: 'Загрузите скриншот статистики эфира' });
    const photo = Buffer.from(rawPhoto.replace(/^data:[^,]*,/, ''), 'base64');
    if (!IMG_OK(photo)) return reply.code(400).send({ error: 'Скриншот должен быть картинкой JPG, PNG или WebP' });
    if (photo.length > 6 * 1024 * 1024) return reply.code(400).send({ error: 'Скриншот больше 6 МБ' });
    // Поля формы из текущих настроек, значения сохраняются вместе с названиями
    const pf = await parseFields((b.fields ?? {}) as Record<string, unknown>, true);
    if ('error' in pf) return reply.code(400).send({ error: pf.error });
    const fields = pf.fields;
    await db.query(
      `UPDATE shift_reports SET status = 'pending', ended_at = coalesce(ended_at, now()), declared_min = $2, fields = $3::jsonb, comment = $4, screenshot = $5, screenshot_type = $6, declared_start = $7 WHERE id = $1`,
      [row.id, declared, JSON.stringify(fields), str(b.comment, 1000) || null, photo, imgType(photo), declaredStart],
    );
    return { ok: true };
  });

  // Второй отчёт (эфир параллельно с другого устройства): сразу на проверку, время идёт в общие часы, как у первого отчёта (declared_min = extra_min)
  app.post('/shifts/extra', { preHandler: stream, bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, any>;
    const declared = Math.trunc(Number(b.declared_min));
    if (!Number.isFinite(declared) || declared < 1 || declared > 720) return reply.code(400).send({ error: 'Укажите время эфира: от 1 минуты до 12 часов' });
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(b.start))) return reply.code(400).send({ error: 'Укажите дату и время начала эфира' });
    const t = (await db.query(`SELECT ($1::timestamp AT TIME ZONE '${TZ}') AS s, to_char($1::timestamp, 'YYYY-MM-DD') AS day, to_char($1::timestamp, 'YYYY-MM') AS pm`, [String(b.start)]).catch(() => null))?.rows[0];
    if (!t || Number.isNaN(+t.s)) return reply.code(400).send({ error: 'Укажите дату и время начала эфира' });
    if (+t.s > Date.now() + 10 * 60_000) return reply.code(400).send({ error: 'Начало эфира не может быть в будущем' });
    if (+t.s < Date.now() - 48 * 3600_000) return reply.code(400).send({ error: 'Начало эфира не раньше двух суток назад' });
    if (await isClosed(t.pm)) return reply.code(409).send({ error: 'Месяц закрыт' });
    const rawPhoto = b.screenshot;
    if (typeof rawPhoto !== 'string' || !rawPhoto) return reply.code(400).send({ error: 'Загрузите скриншот статистики эфира' });
    const photo = Buffer.from(rawPhoto.replace(/^data:[^,]*,/, ''), 'base64');
    if (!IMG_OK(photo)) return reply.code(400).send({ error: 'Скриншот должен быть картинкой JPG, PNG или WebP' });
    if (photo.length > 6 * 1024 * 1024) return reply.code(400).send({ error: 'Скриншот больше 6 МБ' });
    const pf = await parseFields((b.fields ?? {}) as Record<string, unknown>, true);
    if ('error' in pf) return reply.code(400).send({ error: pf.error });
    await db.query(
      `INSERT INTO shift_reports (staff_id, status, started_at, ended_at, day, declared_min, extra, extra_min, declared_start, fields, comment, screenshot, screenshot_type)
       VALUES ($1,'pending',$2::timestamptz,$2::timestamptz + make_interval(mins => $3::int),$4::date,$3::int,TRUE,$3::int,$2::timestamptz,$5::jsonb,$6,$7,$8)`,
      [me.id, t.s, declared, t.day, JSON.stringify(pf.fields), str(b.comment, 1000) || null, photo, imgType(photo)],
    );
    return { ok: true };
  });

  const reportRow = (r: any) => ({
    id: r.id,
    staff_id: r.staff_id,
    staff_name: r.staff_name,
    status: r.status,
    stream_url: r.stream_url,
    started_at: r.started_at,
    declared_start: r.declared_start,
    ended_at: r.ended_at,
    day: r.day,
    declared_min: r.declared_min,
    approved_min: r.approved_min,
    fields: r.fields,
    comment: r.comment,
    reject_reason: r.reject_reason,
    has_screenshot: r.has_screenshot,
    team: r.team,
    extra: r.extra,
    extra_min: r.extra_min,
    reviewed_by_name: r.reviewed_by_name,
    reviewed_at: r.reviewed_at,
  });
  const REPORT_COLS = `s.id, s.staff_id, st.name AS staff_name, s.status, s.stream_url, s.started_at, s.declared_start, s.ended_at, to_char(s.day, 'YYYY-MM-DD') AS day, s.declared_min, s.approved_min,
         s.fields, s.comment, s.reject_reason, (s.screenshot IS NOT NULL) AS has_screenshot, s.team, s.extra, s.extra_min,
         (SELECT name FROM staff WHERE id = s.reviewed_by) AS reviewed_by_name, s.reviewed_at`;

  // История отчётов стримера
  app.get('/shifts/mine', { preHandler: stream }, async (req) => {
    const me = req.staff!;
    const rows = (await db.query(`SELECT ${REPORT_COLS} FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.staff_id = $1 AND s.status <> 'live' ORDER BY s.day DESC, s.id DESC LIMIT 200`, [me.id])).rows;
    return rows.map(reportRow);
  });

  // Удалить можно только то, что не принято
  app.delete<{ Params: { id: string } }>('/shifts/:id', { preHandler: anyStaff }, async (req, reply) => {
    const me = req.staff!;
    const row = (await db.query(`SELECT staff_id, status, to_char(day, 'YYYY-MM') AS pm FROM shift_reports WHERE id = $1`, [Number(req.params.id)])).rows[0];
    if (!row) return reply.code(404).send({ error: 'Отчёт не найден' });
    if (me.role !== 'admin') {
      if (row.staff_id !== me.id) return reply.code(404).send({ error: 'Отчёт не найден' });
      if (row.status === 'approved') return reply.code(409).send({ error: 'Принятый отчёт удалить нельзя' });
    } else if (row.status === 'approved' && (await isClosed(row.pm))) {
      return reply.code(409).send({ error: 'Месяц закрыт: принятый отчёт удалить нельзя. Откройте месяц заново в Бухгалтерии.' });
    }
    // Админ может удалить любой отчёт, в том числе принятый: время из расчёта уйдёт
    await db.query('DELETE FROM shift_reports WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/shifts/:id/screenshot', { preHandler: anyStaff }, async (req, reply) => {
    const me = req.staff!;
    const r = (await db.query('SELECT s.screenshot, s.screenshot_type, s.staff_id, st.parent_id FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.id = $1', [Number(req.params.id)])).rows[0];
    if (!r || !r.screenshot || (me.role !== 'admin' && r.staff_id !== me.id && !(me.role === 'teamlead' && r.parent_id === me.id))) return reply.code(404).send({ error: 'Не найдено' });
    return reply.type(r.screenshot_type).header('Cache-Control', 'private, max-age=3600').send(r.screenshot);
  });

  // ----- Проверка отчётов (админ) -----
  // Тимлид проверяет отчёты своей команды (стримеры, у которых он тимлид); админ видит все
  const reviewer = need('admin', 'teamlead');
  const teamScope = (req: FastifyRequest) => (req.staff!.role === 'teamlead' ? req.staff!.id : null);
  app.get('/shifts/pending', { preHandler: reviewer }, async (req) => {
    const rows = (await db.query(`SELECT ${REPORT_COLS} FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.status = 'pending' AND ($1::int IS NULL OR (st.parent_id = $1 AND NOT s.team)) ORDER BY s.ended_at`, [teamScope(req)])).rows;
    return rows.map(reportRow);
  });
  app.get<{ Querystring: { period?: string; staff?: string } }>('/shifts/all', { preHandler: reviewer }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const sid = Number(req.query.staff) || null;
    const rows = (
      await db.query(`SELECT ${REPORT_COLS} FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.status <> 'live' AND to_char(s.day, 'YYYY-MM') = $1 AND ($2::int IS NULL OR s.staff_id = $2) AND ($3::int IS NULL OR (st.parent_id = $3 AND NOT s.team)) ORDER BY s.day DESC, s.id DESC LIMIT 500`, [period, sid, teamScope(req)])
    ).rows;
    return rows.map(reportRow);
  });
  app.post<{ Params: { id: string } }>('/shifts/:id/review', { preHandler: reviewer }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, any>;
    const cur = (await db.query(
      `SELECT s.id, s.status, s.declared_min, s.extra, to_char(s.day, 'YYYY-MM') AS pm FROM shift_reports s JOIN staff st ON st.id = s.staff_id
        WHERE s.id = $1 AND s.status = 'pending' AND ($2::int IS NULL OR (st.parent_id = $2 AND NOT s.team))`,
      [Number(req.params.id), teamScope(req)],
    )).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Отчёт не найден или уже проверен' });
    // Отклонить отчёт на проверке можно и в закрытом месяце: в расчёт он ещё не входил, закрытые цифры не меняются
    const keepsClosed = b.action === 'reject' && cur.status === 'pending';
    if (!keepsClosed && (await isClosed(cur.pm))) return reply.code(409).send({ error: 'Месяц отчёта закрыт. Откройте месяц заново в Бухгалтерии, проверьте отчёт и закройте месяц снова.' });
    if (b.action === 'approve') {
      const min = b.minutes === undefined ? cur.declared_min : Math.trunc(Number(b.minutes));
      if (!Number.isFinite(min) || min < 1 || min > 60000) return reply.code(400).send({ error: 'Время от 1 минуты до 1000 часов' });
      await db.query(`UPDATE shift_reports SET status = 'approved', approved_min = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`, [cur.id, min, me.id]);
    } else if (b.action === 'reject') {
      await db.query(`UPDATE shift_reports SET status = 'rejected', reject_reason = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`, [cur.id, str(b.reason, 500) || null, me.id]);
    } else return reply.code(400).send({ error: 'Неизвестное действие' });
    return { ok: true };
  });

  // ----- Смены команды (админ, тимлидер, аналитик, медиабайер) -----
  // Ссылка на эфир необязательна, в конце смены пишут, что сделали. Отчёт уходит на проверку вместе с отчётами стримеров
  const TEAM_ROLES: Role[] = ['admin', 'teamlead', 'analyst', 'buyer'];
  const team = need(...TEAM_ROLES);
  const TEAM_COLS = `id, status, stream_url, started_at, ended_at, to_char(day, 'YYYY-MM-DD') AS day, declared_min, approved_min, comment, reject_reason, reviewed_by, (SELECT name FROM staff x WHERE x.id = reviewed_by) AS reviewed_by_name`;
  app.get('/team-shift', { preHandler: team }, async (req) => {
    const me = req.staff!;
    const live = (await db.query(`SELECT ${TEAM_COLS} FROM shift_reports WHERE staff_id = $1 AND status = 'live' AND team ORDER BY id DESC LIMIT 1`, [me.id])).rows[0] ?? null;
    const recent = (await db.query(`SELECT ${TEAM_COLS} FROM shift_reports WHERE staff_id = $1 AND team AND status <> 'live' ORDER BY id DESC LIMIT 30`, [me.id])).rows;
    const pay = (await db.query('SELECT mode, amount::float AS amount FROM team_pay WHERE staff_id = $1', [me.id])).rows[0] ?? null;
    return { live, recent, pay, now: new Date().toISOString() };
  });
  app.post('/team-shift/start', { preHandler: team }, async (req, reply) => {
    const me = req.staff!;
    const url = str((req.body as any)?.stream_url, 500).match(/https?:\/\/[^\s]+/i)?.[0] ?? null;
    if ((await db.query(`SELECT 1 FROM shift_reports WHERE staff_id = $1 AND status = 'live'`, [me.id])).rowCount) return reply.code(409).send({ error: 'Смена уже идёт' });
    const r = await db.query(`INSERT INTO shift_reports (staff_id, stream_url, day, team) VALUES ($1,$2,(now() AT TIME ZONE '${TZ}')::date,TRUE) RETURNING id`, [me.id, url]);
    return { ok: true, id: r.rows[0].id };
  });
  app.post<{ Params: { id: string } }>('/team-shift/:id/finish', { preHandler: team }, async (req, reply) => {
    const me = req.staff!;
    const comment = str((req.body as any)?.comment, 2000);
    if (comment.length < 3) return reply.code(400).send({ error: 'Напишите, что сделали за смену' });
    const row = (await db.query(`SELECT id, started_at FROM shift_reports WHERE id = $1 AND staff_id = $2 AND team AND status = 'live'`, [Number(req.params.id), me.id])).rows[0];
    if (!row) return reply.code(404).send({ error: 'Смена не найдена или уже закончена' });
    const mins = Math.min(720, Math.max(1, Math.round((Date.now() - +new Date(row.started_at)) / 60000)));
    await db.query(`UPDATE shift_reports SET status = 'pending', ended_at = now(), declared_min = $2, comment = $3 WHERE id = $1`, [row.id, mins, comment]);
    return { ok: true };
  });

  // ----- ЗП команды: ставка каждому (за месяц или за смену) и начисление за месяц -----
  app.get<{ Querystring: { period?: string } }>('/team-pay', { preHandler: admin }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const rows = (await db.query(
      `SELECT s.id, s.name, s.role, s.active, coalesce(p.mode, 'month') AS mode, coalesce(p.amount, 0)::float AS amount,
              (SELECT count(*)::int FROM shift_reports r WHERE r.staff_id = s.id AND r.team AND r.status = 'approved' AND to_char(r.day, 'YYYY-MM') = $1) AS shifts,
              (SELECT coalesce(sum(r.approved_min), 0)::int FROM shift_reports r WHERE r.staff_id = s.id AND r.team AND r.status = 'approved' AND to_char(r.day, 'YYYY-MM') = $1) AS minutes,
              (SELECT count(*)::int FROM shift_reports r WHERE r.staff_id = s.id AND r.team AND r.status = 'pending') AS pending
         FROM staff s LEFT JOIN team_pay p ON p.staff_id = s.id
        WHERE s.role IN ('admin','teamlead','analyst','buyer') AND s.deleted_at IS NULL
        ORDER BY s.active DESC, array_position(ARRAY['admin','teamlead','analyst','buyer'], s.role), s.name`,
      [period],
    )).rows;
    const plan = await planFor(period);
    const out = [];
    for (const r of rows as any[]) {
      const base = r2(r.mode === 'shift' ? r.shifts * r.amount : r.amount);
      const lead = r.role === 'teamlead' ? await teamleadPay(r.id, period, plan) : null;
      out.push({ ...r, base, teamBonus: lead?.bonus ?? 0, accrued: r2(base + (lead?.bonus ?? 0)) });
    }
    return { period, rows: out, total: r2(out.reduce((a: number, r: any) => a + r.accrued, 0)) };
  });
  app.put<{ Params: { id: string } }>('/team-pay/:id', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = Number(req.params.id);
    const mode = b.mode === 'shift' ? 'shift' : 'month';
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1e6) return reply.code(400).send({ error: 'Сумма от 0' });
    if (!(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND role IN ('admin','teamlead','analyst','buyer')`, [id])).rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    await db.query(
      `INSERT INTO team_pay (staff_id, mode, amount) VALUES ($1,$2,$3) ON CONFLICT (staff_id) DO UPDATE SET mode = EXCLUDED.mode, amount = EXCLUDED.amount, updated_at = now()`,
      [id, mode, amount],
    );
    return { ok: true };
  });

  // Суммы числовых полей отчётов (просмотры, подписчики…) по зачтённым отчётам: за даты или за месяц
  const fieldSums = async (r: { from: string; to: string } | null, period: string, lead: number | null = null) => {
    const defs = (await fieldsDef(true)).filter((d: any) => d.on_dashboard);
    const rows = (
      await db.query(
        r
          ? `SELECT s.staff_id, st.name, s.fields, s.approved_min FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.status = 'approved' AND NOT s.team AND s.day BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR st.parent_id = $3)`
          : `SELECT s.staff_id, st.name, s.fields, s.approved_min FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.status = 'approved' AND NOT s.team AND to_char(s.day, 'YYYY-MM') = $1 AND ($2::int IS NULL OR st.parent_id = $2)`,
        r ? [r.from, r.to, lead] : [period, lead],
      )
    ).rows;
    type Agg = { staff_id: number; name: string; reports: number; minutes: number; sums: Record<string, number> };
    const by = new Map<number, Agg>();
    for (const x of rows) {
      const e: Agg = by.get(x.staff_id) ?? { staff_id: x.staff_id, name: x.name, reports: 0, minutes: 0, sums: {} };
      e.reports++;
      e.minutes += x.approved_min ?? 0;
      for (const f of x.fields as any[]) if (f.kind === 'number' && typeof f.value === 'number') e.sums[f.name] = (e.sums[f.name] ?? 0) + f.value;
      by.set(x.staff_id, e);
    }
    return { fields: defs.map((d: any) => d.name), rows: [...by.values()] };
  };

  // Сводка по полям формы для общего дашборда: суммы числовых полей по зачтённым отчётам
  // Тимлид видит охваты только своей команды
  app.get<{ Querystring: { period?: string; from?: string; to?: string } }>('/shifts/fieldstats', { preHandler: need('admin', 'teamlead') }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const r = DATE.test(String(req.query.from)) && DATE.test(String(req.query.to)) ? { from: String(req.query.from), to: String(req.query.to) } : null;
    const fs = await fieldSums(r, period, req.staff!.role === 'teamlead' ? req.staff!.id : null);
    return { period, from: r?.from ?? null, to: r?.to ?? null, fields: fs.fields, rows: fs.rows };
  });

  // ----- KPI: свой (стример) и сводка (админ) -----
  // Аванс: фиксированная сумма раз в месяц. Если заданы пороги часов и FTD — доступен, когда оба набраны;
  // иначе (оба 0) — как раньше, когда по минимальным ставкам накопилась сумма аванса
  const advState = async (staffId: number, period: string, k: { minTotal: number; hoursMin: number; ftdCount: number }, plan: KpiPlan) => {
    const rq = (await db.query(`SELECT id, status, amount FROM advance_requests WHERE staff_id = $1 AND period = $2 AND status <> 'rejected'`, [staffId, period])).rows[0] ?? null;
    const needH = plan.advMinHours || 0, needF = plan.advMinFtd || 0, byRules = needH > 0 || needF > 0;
    const leftMin = Math.max(0, Math.round(needH * 60 - k.hoursMin)), leftFtd = Math.max(0, needF - k.ftdCount);
    const ok = byRules ? leftMin === 0 && leftFtd === 0 : k.minTotal >= plan.advance;
    return { request: rq, can: !rq && ok, amount: plan.advance, byRules, needH, needF, leftMin, leftFtd };
  };

  app.get('/kpi/me', { preHandler: stream }, async (req) => {
    const me = req.staff!;
    const plan = await getPlan();
    const period = await currentPeriod();
    const k = await kpiFor(me.id, period, plan);
    const t = await todayInfo(me.id);
    const live = (await db.query(`SELECT id, stream_url, stream_url2, started_at FROM shift_reports WHERE staff_id = $1 AND status = 'live' AND NOT team LIMIT 1`, [me.id])).rows[0] ?? null;
    const unpaidShort = (await db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, minutes FROM shift_shortfalls WHERE staff_id = $1 AND reason IS NULL AND dismissed_at IS NULL ORDER BY day`, [me.id])).rows;
    // Стримеру показываем суммы бонусов и штрафов без комментариев
    const awaiting = (await db.query(`SELECT id, started_at, ended_at, to_char(day, 'YYYY-MM-DD') AS day FROM shift_reports WHERE staff_id = $1 AND status = 'await' ORDER BY id`, [me.id])).rows;
    return { plan, kpi: k, ...t, live, awaiting, now: new Date().toISOString(), advance: await advState(me.id, period, k, plan), shortfalls: unpaidShort };
  });

  app.post('/advance/request', { preHandler: stream }, async (req, reply) => {
    const me = req.staff!;
    const plan = await getPlan();
    const period = await currentPeriod();
    const k = await kpiFor(me.id, period, plan);
    const st = await advState(me.id, period, k, plan);
    if (st.request) return reply.code(409).send({ error: 'Аванс в этом месяце уже запрошен' });
    if (!st.can) return reply.code(400).send({ error: st.byRules ? `Аванс откроется от ${st.needH} ч в эфире и ${st.needF} FTD за месяц` : `Аванс откроется, когда по минимальным ставкам накопится $${plan.advance}` });
    await db.query('INSERT INTO advance_requests (staff_id, period, amount) VALUES ($1,$2,$3)', [me.id, period, plan.advance]);
    return { ok: true };
  });

  // Ставка из «ЗП (команда)» за месяц: фикс или ставка × принятые смены команды, у тимлида ещё бонус за команду. null, если ставки нет
  const teamPayFor = async (s: { id: number; role: string }, period: string, plan: KpiPlan) => {
    if (!['admin', 'teamlead', 'analyst', 'buyer'].includes(s.role)) return null;
    const p = (await db.query('SELECT mode, amount::float AS amount FROM team_pay WHERE staff_id = $1', [s.id])).rows[0] as { mode: string; amount: number } | undefined;
    if (!p && s.role !== 'teamlead') return null;
    const shifts = Number((await db.query(`SELECT count(*)::int AS n FROM shift_reports WHERE staff_id = $1 AND team AND status = 'approved' AND to_char(day, 'YYYY-MM') = $2`, [s.id, period])).rows[0].n);
    const base = r2(p ? (p.mode === 'shift' ? shifts * p.amount : p.amount) : 0);
    const bonus = s.role === 'teamlead' ? (await teamleadPay(s.id, period, plan)).bonus : 0;
    if (!base && !bonus && !(p && p.amount > 0)) return null;
    return { mode: p?.mode ?? 'month', amount: p?.amount ?? 0, shifts, base, bonus: r2(bonus), accrued: r2(base + bonus) };
  };
  // КPI стримера плюс ставка из «ЗП (команда)»: итог и «к выплате» считаются по обоим, выплаты одни на человека
  const withTeam = (k: KpiResult, team: Awaited<ReturnType<typeof teamPayFor>>) => {
    if (!team) return { ...k, team: null };
    const total = r2(k.total + team.accrued);
    return { ...k, team, total, due: r2(Math.max(0, total - k.paid)) };
  };

  app.get<{ Querystring: { period?: string; all?: string } }>('/kpi/summary', { preHandler: admin }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const plan = await planFor(period);
    // Стримеры и все, у кого есть ставка в «ЗП (команда)» (админы, тимлиды, аналитики, медиабайеры)
    const staff = (await db.query(
      `SELECT id, name || CASE WHEN deleted_at IS NULL THEN '' ELSE ' (уволен)' END AS name, login, active, role, streams, (deleted_at IS NOT NULL) AS gone FROM staff
        WHERE ${req.query.all ? '(active OR deleted_at IS NOT NULL)' : `(role = 'streamer' OR streams OR role = 'teamlead' OR id IN (SELECT staff_id FROM team_pay WHERE amount > 0) OR id IN (SELECT staff_id FROM staff_adjustments WHERE period = $1))`}
          AND (deleted_at IS NULL OR ((role = 'streamer' OR streams) AND to_char(deleted_at AT TIME ZONE '${TZ}', 'YYYY-MM') >= $1))
        ORDER BY active DESC, (role = 'streamer' OR streams) DESC, name`,
      [period],
    )).rows;
    const rows = [];
    for (const s of staff) {
      const team = await teamPayFor(s, period, plan);
      const k = await kpiFor(s.id, period, plan);
      if (s.gone && !k.total && !k.paid && !k.hoursMin && !k.ftdCount) continue; // уволенный без работы в этом месяце
      if (!req.query.all && s.role !== 'streamer' && !s.streams && !team && !k.adjBonus && !k.adjPenalty) continue;
      rows.push({ staff: s, kpi: withTeam(k, team) });
    }
    // Рефералы: заработок клиентов за месяц и кто сколько привёл (ставка стримерам уже в «Доп.»)
    return { plan, period, rows, ref: await refLeadPay(`${period}-01`, new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10)) };
  });

  // Окупаемость сотрудников за месяц: сколько стоил компании (начислено, а если выплатили больше — выплаченное) и сколько комиссии
  // принесли его клиенты; прибыль, маржа и цена одного FTD
  // Тимлидеру — только стримеры его команды: стоимость, FTD, цена FTD и комиссия их клиентов
  app.get<{ Querystring: { period?: string } }>('/kpi/payback', { preHandler: reviewer }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const plan = await planFor(period);
    const lead = teamScope(req);
    const staff = (await db.query(
      `SELECT id, name || CASE WHEN deleted_at IS NULL THEN '' ELSE ' (уволен)' END AS name, role, streams, active FROM staff
        WHERE (deleted_at IS NULL OR ((role = 'streamer' OR streams) AND to_char(deleted_at AT TIME ZONE '${TZ}', 'YYYY-MM') >= $2)) AND ($1::int IS NULL AND (role = 'streamer' OR streams OR role = 'teamlead' OR id IN (SELECT staff_id FROM team_pay WHERE amount > 0))
                                  OR parent_id = $1 AND (role = 'streamer' OR streams))
        ORDER BY name`,
      [lead, period],
    )).rows as { id: number; name: string; role: string; streams: boolean; active: boolean }[];
    const money = new Map(
      ((await db.query(
        `SELECT coalesce(e.credit_to, d.owner_id) AS owner_id, coalesce(sum(e.amount) FILTER (WHERE e.type = 'comm'), 0)::float AS comm,
                coalesce(sum(e.amount) FILTER (WHERE e.type IN ('ftd','dep')), 0)::float AS deps,
                coalesce(sum(e.amount) FILTER (WHERE e.type = 'ftd'), 0)::float AS ftd_sum,
                count(*) FILTER (WHERE e.type = 'ftd' AND e.amount IS NOT NULL)::int AS ftd_n
           FROM events e JOIN leads d ON d.tg_id = e.tg_id
          WHERE d.lead_role = 'lead' AND to_char(e.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $1 GROUP BY 1`,
        [period],
      )).rows as { owner_id: number; comm: number; deps: number; ftd_sum: number; ftd_n: number }[]).map((r) => [r.owner_id, r]),
    );
    const rows = [];
    for (const s of staff) {
      const k = withTeam(await kpiFor(s.id, period, plan), await teamPayFor(s, period, plan));
      const m = money.get(s.id);
      const comm = m?.comm ?? 0, deps = m?.deps ?? 0;
      const cost = r2(Math.max(k.total, k.paid));
      if (!s.active && !cost && !comm) continue;
      rows.push({ id: s.id, name: s.name, role: s.role, cost, paid: k.paid, ftd: k.ftdCount, deposits: r2(deps), commission: r2(comm), profit: r2(comm - cost),
        margin: comm > 0 ? Math.round(((comm - cost) / comm) * 100) : null, ftdCost: k.ftdCount ? r2(cost / k.ftdCount) : null,
        // Средний чек FTD: сумма первых депозитов клиентов за месяц / их число (FTD без суммы не считаем)
        ftdSum: r2(m?.ftd_sum ?? 0), ftdN: m?.ftd_n ?? 0, ftdAvg: m?.ftd_n ? r2((m.ftd_sum ?? 0) / m.ftd_n) : null });
    }
    rows.sort((a, b) => b.profit - a.profit);
    // Тимлидеру по решению владельца видна комиссия клиентов его команды (прибыль компании считается с комиссии, а не с депозитов)
    const expenses = r2(Number((await db.query(`SELECT coalesce(sum(amount), 0)::float AS s FROM expenses WHERE to_char(day, 'YYYY-MM') = $1`, [period])).rows[0].s));
    if (lead) return { period, lead: true, rows: rows.map((r) => ({ ...r, deposits: null, profit: null, margin: null })).sort((a, b) => (a.ftdCost ?? 1e9) - (b.ftdCost ?? 1e9)) };
    return { period, rows, expenses };
  });

  /** Принятые бонусы за додепы по градациям — для текста отчёта о зарплате */
  const depItemsOf = async (id: number, period: string, plan: KpiPlan) =>
    ((await db.query(`SELECT tier, amount::float AS amount, count(*)::int AS n FROM dep_bonus_requests WHERE staff_id = $1 AND period = $2 AND status = 'approved' GROUP BY tier, amount ORDER BY tier`, [id, period])).rows as { tier: number; amount: number; n: number }[]).map((r) => ({ ...r, name: plan.depTiers[r.tier - 1]?.name ?? '', from: plan.depTiers[r.tier - 1]?.from ?? 0 }));
  // Стримеру — подробный расчёт его зарплаты («Мой дашборд» → «Подробнее»). Скрытые комментарии к премиям и штрафам не отдаём
  app.get<{ Querystring: { period?: string } }>('/my/pay-report', { preHandler: stream }, async (req) => {
    const me = req.staff!;
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const plan = await planFor(period);
    const adjustments = (await db.query(`SELECT kind, amount::float AS amount, CASE WHEN visible THEN comment END AS comment FROM staff_adjustments WHERE staff_id = $1 AND period = $2 ORDER BY id`, [me.id, period])).rows;
    return { plan, period, staff: { id: me.id, name: me.name }, kpi: withTeam(await kpiFor(me.id, period, plan), await teamPayFor(me, period, plan)), adjustments, depItems: await depItemsOf(me.id, period, plan) };
  });
  app.get<{ Params: { id: string }; Querystring: { period?: string } }>('/kpi/:id', { preHandler: admin }, async (req, reply) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const plan = await planFor(period);
    const id = Number(req.params.id);
    const s = (await db.query(`SELECT id, name, login, role, streams FROM staff WHERE id = $1 AND (role IN ('streamer','admin','teamlead','analyst','buyer') OR streams)`, [id])).rows[0];
    if (!s) return reply.code(404).send({ error: 'Сотрудник не найден' });
    const adj = (await db.query(`SELECT a.id, a.kind, a.amount::float AS amount, a.comment, a.created_at, c.name AS by FROM staff_adjustments a LEFT JOIN staff c ON c.id = a.created_by WHERE a.staff_id = $1 AND a.period = $2 ORDER BY a.id`, [id, period])).rows;
    const pay = (await db.query(`SELECT id, kind, amount::float AS amount, note, created_at FROM staff_payouts WHERE staff_id = $1 AND period = $2 ORDER BY id`, [id, period])).rows;
    const depItems = await depItemsOf(id, period, plan);
    return { plan, period, staff: s, kpi: withTeam(await kpiFor(id, period, plan), await teamPayFor(s, period, plan)), adjustments: adj, payouts: pay, depItems };
  });

  // ----- Закрытие месяца -----
  const monthInfo = async (period: string) => {
    const c = (await db.query(`SELECT m.closed_at, m.closed_by, s.name AS by FROM month_closes m LEFT JOIN staff s ON s.id = m.closed_by WHERE m.period = $1`, [period])).rows[0] ?? null;
    const cur = await currentPeriod();
    const hold = ((await db.query('SELECT 1 FROM month_holds WHERE period = $1', [period])).rowCount ?? 0) > 0;
    return { period, closed: !!c, closed_at: c?.closed_at ?? null, auto: c ? c.closed_by === null : false, by: c?.by ?? null, canClose: period < cur, current: period === cur, hold, pending: await unreviewed(period) };
  };
  app.get<{ Querystring: { period?: string } }>('/month/status', { preHandler: admin }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    return monthInfo(period);
  });
  app.post('/month/close', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const period = PERIOD.test(String(b.period)) ? String(b.period) : '';
    if (!period) return reply.code(400).send({ error: 'Укажите месяц' });
    const info = await monthInfo(period);
    if (!info.canClose) return reply.code(400).send({ error: 'Текущий месяц закрыть нельзя: он ещё идёт. Закроется автоматически в 03:00 первого числа.' });
    if (info.closed) return reply.code(409).send({ error: 'Месяц уже закрыт' });
    if (info.pending > 0 && !b.force) return reply.code(409).send({ error: `За месяц есть непроверенные отчёты: ${info.pending}. Проверьте их или закройте всё равно.`, pending: info.pending });
    try {
      const r = await closeMonth(period, req.staff!.id);
      return { ok: true, ...r };
    } catch (e: any) {
      return reply.code(409).send({ error: e?.message ?? 'Не удалось закрыть месяц' });
    }
  });
  app.post('/month/reopen', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const period = PERIOD.test(String(b.period)) ? String(b.period) : '';
    if (!period) return reply.code(400).send({ error: 'Укажите месяц' });
    const r = await db.query('DELETE FROM month_closes WHERE period = $1 RETURNING period', [period]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Месяц не закрыт' });
    // Чтобы автозакрытие не закрыло его снова, пока админ правит
    await db.query('INSERT INTO month_holds (period) VALUES ($1) ON CONFLICT DO NOTHING', [period]);
    return { ok: true };
  });

  // ----- Бонусы и штрафы (админ). Стример видит только суммы -----
  // Бонусы и штрафы: админ — все, тимлидер — своей команды (выписывает и удаляет только свои). Кто выписал — by_name
  app.get<{ Querystring: { period?: string } }>('/adjustments', { preHandler: reviewer }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    return (
      await db.query(
        `SELECT a.id, a.staff_id, s.name AS staff_name, s.role AS staff_role, a.kind, a.amount::float AS amount, a.comment, a.created_at, to_char(a.created_at AT TIME ZONE '${TZ}', 'DD.MM') AS d, to_char(a.created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS iso,
                a.created_by, c.name AS by_name, c.role AS by_role,
                EXISTS (SELECT 1 FROM referral_rewards w WHERE w.adjustment_id = a.id) AS ref
           FROM staff_adjustments a JOIN staff s ON s.id = a.staff_id LEFT JOIN staff c ON c.id = a.created_by
          WHERE a.period = $1 AND ($2::int IS NULL OR s.parent_id = $2) ORDER BY a.id DESC`,
        [period, teamScope(req)],
      )
    ).rows; // комментарии видят админ и тимлидер (стример — нет)
  });
  app.post('/adjustments', { preHandler: reviewer }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const kind = b.kind === 'penalty' ? 'penalty' : b.kind === 'bonus' ? 'bonus' : '';
    const amount = Math.abs(Number(b.amount));
    if (!kind || !Number.isFinite(amount) || amount <= 0 || amount > 100000) return reply.code(400).send({ error: 'Укажите тип и сумму' });
    const sid = Number(b.staff_id);
    if (!(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND active AND ($2::int IS NULL OR parent_id = $2)`, [sid, teamScope(req)])).rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    // Дата по желанию (ГГГГ-ММ-ДД, по Киеву): месяц бонуса — месяц этой даты; без даты — выбранный месяц и сейчас
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date ?? '')) && !Number.isNaN(Date.parse(String(b.date))) ? String(b.date) : null;
    const today = (await db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d`)).rows[0].d as string;
    if (date && date > today) return reply.code(400).send({ error: 'Дата не может быть позже сегодняшней' });
    const period = date ? date.slice(0, 7) : PERIOD.test(String(b.period)) ? String(b.period) : await currentPeriod();
    if (await isClosed(period)) return reply.code(409).send({ error: 'Месяц закрыт, бонусы и штрафы менять нельзя. Откройте месяц заново в Бухгалтерии.' });
    await db.query(
      `INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::date IS NULL OR $7::date = (now() AT TIME ZONE '${TZ}')::date THEN now() ELSE ($7::date + time '12:00') AT TIME ZONE '${TZ}' END)`,
      [sid, period, kind, amount, str(b.comment, 500) || null, req.staff!.id, date],
    );
    return { ok: true, period };
  });
  // Сменить дату бонуса/штрафа (например, перенести в следующий месяц): месяц записи — месяц новой даты.
  // Тимлидер — только то, что выписал сам; оба месяца (старый и новый) должны быть открыты
  app.patch<{ Params: { id: string } }>('/adjustments/:id', { preHandler: reviewer }, async (req, reply) => {
    const id = Number(req.params.id);
    const date = String((req.body as Record<string, any> | undefined)?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return reply.code(400).send({ error: 'Укажите дату' });
    const row = (await db.query(
      `SELECT a.period, a.created_by FROM staff_adjustments a JOIN staff s ON s.id = a.staff_id WHERE a.id = $1 AND ($2::int IS NULL OR s.parent_id = $2)`,
      [id, teamScope(req)],
    )).rows[0];
    if (!row) return reply.code(404).send({ error: 'Запись не найдена' });
    if (req.staff!.role === 'teamlead' && row.created_by !== req.staff!.id) return reply.code(403).send({ error: 'Менять дату можно только у того, что выписали вы' });
    const period = date.slice(0, 7);
    if ((await isClosed(row.period)) || (await isClosed(period))) return reply.code(409).send({ error: 'Месяц закрыт, бонусы и штрафы менять нельзя. Откройте месяц заново в Бухгалтерии.' });
    await db.query(`UPDATE staff_adjustments SET period = $2, created_at = ($3::date + time '12:00') AT TIME ZONE '${TZ}' WHERE id = $1`, [id, period, date]);
    return { ok: true, period };
  });
  app.delete<{ Params: { id: string } }>('/adjustments/:id', { preHandler: reviewer }, async (req, reply) => {
    const row = (await db.query('SELECT period, created_by FROM staff_adjustments WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (row && req.staff!.role === 'teamlead' && row.created_by !== req.staff!.id) return reply.code(403).send({ error: 'Удалить можно только то, что выписали вы' });
    if (row && (await isClosed(row.period))) return reply.code(409).send({ error: 'Месяц закрыт, бонусы и штрафы менять нельзя. Откройте месяц заново в Бухгалтерии.' });
    await db.query('DELETE FROM staff_adjustments WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // ----- Выплаты и авансы (админ) -----
  // ----- Бонусы за додепы лидов -----
  // Стример запрашивает бонус за достигнутую градацию лида: сообщение и скрин, что с лидом шла работа
  app.post('/dep-bonus/request', { preHandler: stream, bodyLimit: 9 * 1024 * 1024 }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (me.role !== 'streamer') return reply.code(403).send({ error: 'Бонусы за додепы у админа не начисляются' });
    const tgId = Number(b.tg_id);
    const message = str(b.message, 1000);
    if (!Number.isSafeInteger(tgId)) return reply.code(400).send({ error: 'Неверный лид' });
    if (message.length < 5) return reply.code(400).send({ error: 'Напишите сообщение: что вы делали с этим лидом' });
    if (typeof b.screenshot !== 'string' || !b.screenshot) return reply.code(400).send({ error: 'Прикрепите скриншот' });
    const photo = Buffer.from(b.screenshot.replace(/^data:[^,]*,/, ''), 'base64');
    if (!IMG_OK(photo)) return reply.code(400).send({ error: 'Скриншот должен быть картинкой JPG, PNG или WebP' });
    if (photo.length > 6 * 1024 * 1024) return reply.code(400).send({ error: 'Скриншот больше 6 МБ' });
    const lead = (await db.query(`SELECT tg_id FROM leads WHERE tg_id = $1 AND owner_id = $2 AND lead_role = 'lead' AND removed_at IS NULL`, [tgId, me.id])).rows[0];
    if (!lead) return reply.code(404).send({ error: 'Лид не найден' });
    const cfg = await loadDepConfig();
    const st = await leadTierState(tgId, cfg);
    if (!st.eligible) return reply.code(409).send({ error: 'Сейчас запросить бонус по этому лиду нельзя' });
    try {
      await db.query(
        `INSERT INTO dep_bonus_requests (tg_id, staff_id, tier, amount, message, screenshot, screenshot_type) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tgId, me.id, st.eligible, cfg.tiers[st.eligible - 1].bonus, message, photo, imgType(photo)],
      );
    } catch (e: any) {
      if (e.code === '23505') return reply.code(409).send({ error: 'Запрос по этой градации уже отправлен' });
      throw e;
    }
    return { ok: true };
  });
  // Свои лиды, по которым можно запросить бонус (для блока «Требует внимания»), и недавние решения
  // Свои лиды, по которым можно запросить бонус (для блока «Требует внимания»), и недавние отказы
  const depBonusMine = async (me: { id: number; role: string }) => {
    if (me.role !== 'streamer') return { eligible: [] as any[], recent: [] as any[] };
    const cfg = await loadDepConfig();
    const min = Math.min(...cfg.tiers.map((t) => t.from));
    const leads = (
      await db.query(
        `SELECT d.tg_id, d.username, d.first_name FROM leads d
          WHERE d.owner_id = $1 AND d.lead_role = 'lead' AND d.removed_at IS NULL
            AND coalesce((SELECT sum(amount) FROM events e WHERE e.tg_id = d.tg_id AND e.type IN ('ftd','dep')), 0) >= $2
          ORDER BY d.created_at DESC LIMIT 200`,
        [me.id, min],
      )
    ).rows as { tg_id: string; username: string | null; first_name: string | null }[];
    const eligible: { tg_id: string; name: string; tier: number; tier_name: string }[] = [];
    for (const l of leads) {
      const st = await leadTierState(Number(l.tg_id), cfg);
      if (st.eligible) eligible.push({ tg_id: l.tg_id, name: l.username ? '@' + l.username : l.first_name || l.tg_id, tier: st.eligible, tier_name: cfg.tiers[st.eligible - 1].name });
    }
    const recent = (
      await db.query(
        `SELECT r.id, r.tg_id, r.tier, r.status, r.reject_reason, r.decided_at, coalesce('@' || d.username, d.first_name, r.tg_id::text) AS name
           FROM dep_bonus_requests r JOIN leads d ON d.tg_id = r.tg_id
          WHERE r.staff_id = $1 AND r.status = 'rejected' AND r.seen_at IS NULL ORDER BY r.decided_at DESC LIMIT 10`,
        [me.id],
      )
    ).rows as any[];
    return { eligible, recent: recent.map((r) => ({ ...r, tier_name: cfg.tiers[r.tier - 1]?.name })) };
  };
  // Новые события клиентов стримера (без сумм): сгруппированы по клиенту и виду события, показываются, пока он не откроет карточку
  const leadNoticesMine = async (me: { id: number; role: string }) => {
    if (me.role !== 'streamer') return [] as any[];
    return (
      await db.query(
        // Сумма только у первого депозита (FTD). У додепов и выводов суммы стримеру не отдаём
        `SELECT n.tg_id, n.kind, count(*)::int AS n, max(n.created_at) AS at,
                CASE WHEN n.kind = 'ftd' THEN (SELECT e.amount::float FROM events e WHERE e.tg_id = n.tg_id AND e.type = 'ftd' ORDER BY e.id LIMIT 1) END AS amount,
                coalesce('@' || d.username, nullif(d.first_name, ''), n.tg_id::text) AS name
           FROM lead_notices n JOIN leads d ON d.tg_id = n.tg_id
          WHERE n.staff_id = $1 AND n.seen_at IS NULL AND n.created_at > now() - interval '7 days' AND d.removed_at IS NULL
          GROUP BY n.tg_id, n.kind, d.username, d.first_name ORDER BY max(n.created_at) DESC LIMIT 20`,
        [me.id],
      )
    ).rows as any[];
  };
  // Цифра у «Дашборда» стримера: сколько строк новых событий его клиентов ждёт в «Требует внимания»
  // «Очистить» в «Требует внимания»: все новые события клиентов стримера отмечены просмотренными
  app.post('/lead-notices/seen-all', { preHandler: stream }, async (req) => {
    await db.query(`UPDATE lead_notices SET seen_at = now() WHERE staff_id = $1 AND seen_at IS NULL`, [req.staff!.id]);
    return { ok: true };
  });
  app.get('/lead-notices/count', { preHandler: stream }, async (req) => ({ n: (await leadNoticesMine(req.staff!)).length }));
  app.get('/dep-bonus/mine', { preHandler: stream }, async (req) => depBonusMine(req.staff!));
  // Бонусы за додепы: админ видит все, тимлидер — своей команды. Кто принял или отклонил — decided_by_name
  app.get('/dep-bonus', { preHandler: reviewer }, async (req) => {
    const cfg = await loadDepConfig();
    const rows = (
      await db.query(
        `SELECT r.id, r.tg_id, r.tier, r.amount::float AS amount, r.message, r.status, r.period, r.reject_reason, r.created_at, r.decided_at,
                (r.screenshot IS NOT NULL) AS has_shot, s.name AS staff_name, coalesce('@' || d.username, d.first_name, r.tg_id::text) AS lead_name,
                db.name AS decided_by_name, db.role AS decided_by_role
           FROM dep_bonus_requests r JOIN staff s ON s.id = r.staff_id JOIN leads d ON d.tg_id = r.tg_id LEFT JOIN staff db ON db.id = r.decided_by
          WHERE ($1::int IS NULL OR s.parent_id = $1)
          ORDER BY (r.status = 'pending') DESC, coalesce(r.decided_at, r.created_at) DESC LIMIT 100`,
        [teamScope(req)],
      )
    ).rows as any[];
    return rows.map((r) => ({ ...r, tier_name: cfg.tiers[r.tier - 1]?.name ?? '' }));
  });
  app.get<{ Params: { id: string } }>('/dep-bonus/:id/screenshot', { preHandler: anyStaff }, async (req, reply) => {
    const me = req.staff!;
    const r = (await db.query('SELECT screenshot, screenshot_type, staff_id FROM dep_bonus_requests WHERE id = $1', [Number(req.params.id)])).rows[0];
    const teamOk = me.role === 'teamlead' && ((await db.query('SELECT 1 FROM staff WHERE id = $1 AND parent_id = $2', [r?.staff_id, me.id])).rowCount ?? 0) > 0;
    if (!r || !r.screenshot || (me.role !== 'admin' && r.staff_id !== me.id && !teamOk)) return reply.code(404).send({ error: 'Не найдено' });
    return reply.type(r.screenshot_type).header('Cache-Control', 'private, max-age=3600').send(r.screenshot);
  });
  app.post<{ Params: { id: string } }>('/dep-bonus/:id/decide', { preHandler: reviewer }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = (await db.query(`SELECT r.id, r.staff_id, r.status FROM dep_bonus_requests r JOIN staff s ON s.id = r.staff_id WHERE r.id = $1 AND ($2::int IS NULL OR s.parent_id = $2)`, [Number(req.params.id), teamScope(req)])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Запрос не найден' });
    if (r.status !== 'pending') return reply.code(409).send({ error: 'Запрос уже обработан' });
    if (b.approve === true) {
      const period = await currentPeriod();
      if (await isClosed(period)) return reply.code(409).send({ error: 'Месяц закрыт. Откройте его заново в Бухгалтерии и примите бонус' });
      await db.query(`UPDATE dep_bonus_requests SET status = 'approved', period = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [r.id, period, me.id]);
    } else {
      const reason = str(b.reason, 300);
      if (!reason) return reply.code(400).send({ error: 'Укажите причину отказа' });
      await db.query(`UPDATE dep_bonus_requests SET status = 'rejected', reject_reason = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [r.id, reason, me.id]);
    }
    return { ok: true };
  });

  // Тимлиду: что ждёт его в «Моей команде» (цифры у пункта меню и вкладок)
  app.get('/team/pending', { preHandler: need('teamlead') }, async (req) => {
    const id = req.staff!.id;
    const n = async (sql: string) => (await db.query(sql, [id])).rows[0].n as number;
    const review = await n(`SELECT count(*)::int AS n FROM shift_reports s JOIN staff st ON st.id = s.staff_id WHERE s.status = 'pending' AND NOT s.team AND st.parent_id = $1`);
    const why = await n(`SELECT count(*)::int AS n FROM shift_shortfalls f JOIN staff s ON s.id = f.staff_id WHERE s.parent_id = $1 AND f.dismissed_at IS NULL AND f.reason IS NOT NULL AND f.accepted_at IS NULL AND f.penalty_id IS NULL`);
    // Задачи: мои открытые (вкладка «Мои задачи») + задачи команды на проверке (вкладка «Задачи для команды»)
    const tasksMine = await n(`SELECT count(*)::int AS n FROM staff_tasks WHERE staff_id = $1 AND status = 'open'`);
    const tasks = tasksMine + await n(
      `SELECT count(*)::int AS n FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE s.parent_id = $1 AND t.status = 'done'`,
    );
    const depb = await n(`SELECT count(*)::int AS n FROM dep_bonus_requests r JOIN staff s ON s.id = r.staff_id WHERE s.parent_id = $1 AND r.status = 'pending'`);
    return { review, why, tasks, tasksMine, depb, total: review + why + tasks + depb };
  });
  // Сколько всего ждёт решения админа: отчёты на проверке, причины по сменам без решения, запросы авансов
  app.get('/accounting/pending', { preHandler: admin }, async () => {
    const n = async (sql: string) => (await db.query(sql)).rows[0].n as number;
    const review = await n(`SELECT count(*)::int AS n FROM shift_reports WHERE status = 'pending'`);
    const why = await n(`SELECT count(*)::int AS n FROM shift_shortfalls f JOIN staff s ON s.id = f.staff_id WHERE s.role <> 'admin' AND f.dismissed_at IS NULL AND f.reason IS NOT NULL AND f.accepted_at IS NULL AND f.penalty_id IS NULL`);
    const pay = await n(`SELECT count(*)::int AS n FROM advance_requests WHERE status = 'pending'`);
    const depb = await n(`SELECT count(*)::int AS n FROM dep_bonus_requests WHERE status = 'pending'`);
    return { review, why, pay, depb, total: review + why + pay + depb };
  });
  app.get('/advances', { preHandler: admin }, async () =>
    (await db.query(`SELECT r.id, r.staff_id, s.name AS staff_name, r.period, r.amount::float AS amount, r.status, r.created_at FROM advance_requests r JOIN staff s ON s.id = r.staff_id WHERE r.status = 'pending' ORDER BY r.id`)).rows,
  );
  app.post<{ Params: { id: string } }>('/advances/:id/decide', { preHandler: admin }, async (req, reply) => {
    const me = req.staff!;
    const r = (await db.query(`SELECT id, staff_id, period, amount FROM advance_requests WHERE id = $1 AND status = 'pending'`, [Number(req.params.id)])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Запрос не найден или уже решён' });
    const pay = (req.body as any)?.action === 'pay';
    if (pay) await db.query(`INSERT INTO staff_payouts (staff_id, period, kind, amount, note, created_by) VALUES ($1,$2,'advance',$3,'Аванс по запросу',$4)`, [r.staff_id, r.period, r.amount, me.id]);
    await db.query(`UPDATE advance_requests SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [r.id, pay ? 'paid' : 'rejected', me.id]);
    return { ok: true };
  });
  // Запись выплаты вручную любому сотруднику: итоговая или дополнительная (в том числе аванс больше обычного)
  app.post('/payouts', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const kind = ['advance', 'final', 'extra'].includes(b.kind) ? b.kind : 'final';
    const amount = Number(b.amount);
    const sid = Number(b.staff_id);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e6) return reply.code(400).send({ error: 'Укажите сумму выплаты' });
    // Любой сотрудник, и уволенный тоже (расчёт после увольнения): стример, админ, тимлид, аналитик, медиабайер (у них ставка из «ЗП (команда)», бонусы и штрафы)
    if (!(await db.query(`SELECT 1 FROM staff WHERE id = $1`, [sid])).rowCount) return reply.code(404).send({ error: 'Сотрудник не найден' });
    const period = PERIOD.test(String(b.period)) ? String(b.period) : await currentPeriod();
    await db.query('INSERT INTO staff_payouts (staff_id, period, kind, amount, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)', [sid, period, kind, amount, str(b.note, 300) || null, req.staff!.id]);
    return { ok: true };
  });
  // Перенести выплату в другой месяц (например, итоговую за октябрь записали в ноябре)
  app.patch<{ Params: { id: string } }>('/payouts/:id', { preHandler: admin }, async (req, reply) => {
    const period = String(((req.body ?? {}) as Record<string, unknown>).period ?? '');
    if (!PERIOD.test(period)) return reply.code(400).send({ error: 'Укажите месяц' });
    const r = await db.query('UPDATE staff_payouts SET period = $2 WHERE id = $1', [Number(req.params.id), period]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Выплата не найдена' });
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/payouts/:id', { preHandler: admin }, async (req) => {
    await db.query('DELETE FROM staff_payouts WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // ----- Невыполненный день: стример пишет причину -----
  // Дни без выполненной нормы создаются при открытии страницы (вчера и раньше в этом месяце), без отдельного планировщика
  app.post('/shortfalls/sync', { preHandler: stream }, async (req) => {
    const me = req.staff!;
    const plan = await getPlan();
    // Норма смены с допуском в минутах: например, 3 ч и допуск 30 мин значит, что 2 ч 30 мин и больше считается выполненным днём
    const need = Math.max(0, Math.round(plan.shiftH * 60 - shiftTolMin(plan)));
    // Прежние дни без причины, которые теперь укладываются в допуск, убираем
    await db.query(
      `DELETE FROM shift_shortfalls f WHERE f.staff_id = $1 AND f.reason IS NULL
         AND coalesce((SELECT sum(coalesce(approved_min, declared_min)) FROM shift_reports r WHERE NOT r.team AND r.staff_id = f.staff_id AND r.day = f.day AND r.status IN ('approved','pending')), 0) >= $2`,
      [me.id, need],
    );
    await db.query(
      `INSERT INTO shift_shortfalls (staff_id, day, minutes)
       SELECT $1, d::date, coalesce((SELECT sum(coalesce(approved_min, declared_min)) FROM shift_reports r WHERE NOT r.team AND r.staff_id = $1 AND r.day = d::date AND r.status IN ('approved','pending')), 0)
         FROM generate_series(date_trunc('month', now() AT TIME ZONE '${TZ}')::date,
                              ((now() AT TIME ZONE '${TZ}')::date - 1), interval '1 day') AS d
        WHERE d::date >= (SELECT (created_at AT TIME ZONE '${TZ}')::date FROM staff WHERE id = $1)
          AND coalesce((SELECT sum(coalesce(approved_min, declared_min)) FROM shift_reports r WHERE NOT r.team AND r.staff_id = $1 AND r.day = d::date AND r.status IN ('approved','pending')), 0) < $2
       ON CONFLICT (staff_id, day) DO NOTHING`,
      [me.id, need],
    );
    return { ok: true };
  });
  app.post('/shortfalls/reason', { preHandler: stream }, async (req, reply) => {
    const me = req.staff!;
    const b = (req.body ?? {}) as Record<string, any>;
    const reason = str(b.reason, 1000);
    if (reason.length < 3) return reply.code(400).send({ error: 'Напишите причину' });
    const r = await db.query(`UPDATE shift_shortfalls SET reason = $3, reason_at = now() WHERE staff_id = $1 AND day = $2::date AND reason IS NULL AND dismissed_at IS NULL RETURNING id`, [me.id, String(b.day), reason]);
    if (!r.rowCount) return reply.code(404).send({ error: 'День не найден или причина уже указана' });
    return { ok: true };
  });
  // Тимлид видит и решает только дни своей команды
  const shortOk = async (req: FastifyRequest, id: number) =>
    (await db.query(`SELECT 1 FROM shift_shortfalls f JOIN staff s ON s.id = f.staff_id WHERE f.id = $1 AND f.dismissed_at IS NULL AND ($2::int IS NULL OR s.parent_id = $2)`, [id, teamScope(req)])).rowCount;
  app.get<{ Querystring: { period?: string } }>('/shortfalls', { preHandler: reviewer }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    return (
      await db.query(
        `SELECT f.id, f.staff_id, s.name AS staff_name, to_char(f.day, 'YYYY-MM-DD') AS day, f.minutes, f.reason, f.reason_at,
                f.accepted_at, f.penalty_id, a.amount::float AS penalty_amount, a.comment AS penalty_comment,
                (SELECT name FROM staff WHERE id = f.accepted_by) AS accepted_by_name, (SELECT name FROM staff WHERE id = a.created_by) AS penalty_by_name
           FROM shift_shortfalls f JOIN staff s ON s.id = f.staff_id LEFT JOIN staff_adjustments a ON a.id = f.penalty_id
          -- Плюс причины из других месяцев, которые ещё ждут решения: их считает цифра у вкладки, значит они должны быть видны
          WHERE (to_char(f.day, 'YYYY-MM') = $1 OR (f.reason IS NOT NULL AND f.accepted_at IS NULL AND f.penalty_id IS NULL))
            AND f.dismissed_at IS NULL AND s.role <> 'admin' AND ($2::int IS NULL OR s.parent_id = $2) ORDER BY f.day DESC, s.name`,
        [period, teamScope(req)],
      )
    ).rows;
  });
  // Админ удаляет день из списка (один или все за месяц). Штраф, если был выписан, остаётся в «Бонусах и штрафах»
  app.delete<{ Params: { id: string } }>('/shortfalls/:id', { preHandler: admin }, async (req, reply) => {
    const r = await db.query('UPDATE shift_shortfalls SET dismissed_at = now() WHERE id = $1 AND dismissed_at IS NULL RETURNING id', [Number(req.params.id)]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Запись не найдена' });
    return { ok: true };
  });
  app.post('/shortfalls/clear', { preHandler: admin }, async (req, reply) => {
    const period = String(((req.body ?? {}) as Record<string, unknown>).period ?? '');
    if (!PERIOD.test(period)) return reply.code(400).send({ error: 'Укажите месяц' });
    const r = await db.query(
      `UPDATE shift_shortfalls f SET dismissed_at = now() FROM staff s WHERE s.id = f.staff_id AND s.role <> 'admin' AND f.dismissed_at IS NULL AND to_char(f.day, 'YYYY-MM') = $1`,
      [period],
    );
    return { ok: true, count: r.rowCount };
  });
  // Принять причину (галочка): день больше не требует внимания
  app.post<{ Params: { id: string } }>('/shortfalls/:id/accept', { preHandler: reviewer }, async (req, reply) => {
    if (!(await shortOk(req, Number(req.params.id)))) return reply.code(404).send({ error: 'Запись не найдена' });
    // Принять: если стример причину не написал, руководитель может вписать её сам (необязательно)
    const reason = str((req.body as Record<string, any> | undefined)?.reason, 1000);
    const r = await db.query(
      `UPDATE shift_shortfalls SET accepted_at = CASE WHEN accepted_at IS NULL THEN now() END, accepted_by = CASE WHEN accepted_at IS NULL THEN $2::int END,
              reason = CASE WHEN reason IS NULL AND $3 <> '' THEN $3 ELSE reason END, reason_at = CASE WHEN reason IS NULL AND $3 <> '' THEN now() ELSE reason_at END
        WHERE id = $1 RETURNING id`,
      [Number(req.params.id), req.staff!.id, reason],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Запись не найдена' });
    return { ok: true };
  });
  // Вернуть принятый день стримеру (только админ): принятие и причина снимаются, стример заново пишет причину
  app.post<{ Params: { id: string } }>('/shortfalls/:id/reopen', { preHandler: admin }, async (req, reply) => {
    if (!(await shortOk(req, Number(req.params.id)))) return reply.code(404).send({ error: 'Запись не найдена' });
    const r = await db.query(
      `UPDATE shift_shortfalls SET accepted_at = NULL, accepted_by = NULL, reason = NULL, reason_at = NULL WHERE id = $1 AND penalty_id IS NULL RETURNING id`,
      [Number(req.params.id)],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'По этому дню выписан штраф — сначала удалите штраф' });
    return { ok: true };
  });
  // Штраф за невыполненный день: сумма и причина. Причина видна стримеру во вкладке «Штрафы». Удаляется в «Бонусах и штрафах»
  app.post<{ Params: { id: string } }>('/shortfalls/:id/penalty', { preHandler: reviewer }, async (req, reply) => {
    if (!(await shortOk(req, Number(req.params.id)))) return reply.code(404).send({ error: 'Запись не найдена' });
    const b = (req.body ?? {}) as Record<string, any>;
    const amount = Math.abs(Number(b.amount));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) return reply.code(400).send({ error: 'Укажите сумму штрафа' });
    const f = (await db.query(`SELECT staff_id, to_char(day, 'YYYY-MM') AS period, penalty_id FROM shift_shortfalls WHERE id = $1`, [Number(req.params.id)])).rows[0];
    if (!f) return reply.code(404).send({ error: 'Запись не найдена' });
    if (f.penalty_id) return reply.code(409).send({ error: 'Штраф за этот день уже выписан' });
    if (await isClosed(f.period)) return reply.code(409).send({ error: 'Месяц закрыт, штрафы менять нельзя. Откройте месяц заново в Бухгалтерии' });
    const a = await db.query(
      `INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, created_by, visible) VALUES ($1,$2,'penalty',$3,$4,$5,TRUE) RETURNING id`,
      [f.staff_id, f.period, amount, str(b.comment, 500) || null, req.staff!.id],
    );
    await db.query('UPDATE shift_shortfalls SET penalty_id = $2 WHERE id = $1', [Number(req.params.id), a.rows[0].id]);
    return { ok: true };
  });
  // Свои штрафы стримера: сумма и причина
  app.get('/my/penalties', { preHandler: stream }, async (req) => {
    return (
      await db.query(
        `SELECT a.id, a.period, a.amount::float AS amount, CASE WHEN a.visible THEN a.comment END AS comment, a.created_at,
                to_char(f.day, 'YYYY-MM-DD') AS day
           FROM staff_adjustments a LEFT JOIN shift_shortfalls f ON f.penalty_id = a.id
          WHERE a.staff_id = $1 AND a.kind = 'penalty' ORDER BY a.created_at DESC LIMIT 200`,
        [req.staff!.id],
      )
    ).rows;
  });

  // ----- Расходы компании (админ) -----
  // Расходы: админ видит все, тимлидер — только записанные им самим (они тоже идут в расходы компании на дашборде)
  app.get<{ Querystring: { period?: string } }>('/expenses', { preHandler: reviewer }, async (req) => {
    const period = PERIOD.test(String(req.query.period)) ? String(req.query.period) : await currentPeriod();
    const rows = (
      await db.query(
        `SELECT e.id, to_char(e.day, 'YYYY-MM-DD') AS day, e.amount::float AS amount, e.comment, c.name AS by, c.role AS by_role
           FROM expenses e LEFT JOIN staff c ON c.id = e.created_by WHERE to_char(e.day, 'YYYY-MM') = $1 AND ($2::int IS NULL OR e.created_by = $2) ORDER BY e.day DESC, e.id DESC`,
        [period, teamScope(req)],
      )
    ).rows;
    return { period, total: r2(rows.reduce((a: number, x: any) => a + x.amount, 0)), rows };
  });
  app.post('/expenses', { preHandler: reviewer }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const amount = Math.abs(Number(String(b.amount).replace(',', '.')));
    const comment = str(b.comment, 300);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e7) return reply.code(400).send({ error: 'Укажите сумму расхода в долларах' });
    if (!comment) return reply.code(400).send({ error: 'Напишите, на что потрачено' });
    const day = DATE.test(String(b.day)) ? String(b.day) : (await db.query(`SELECT to_char((now() AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d`)).rows[0].d;
    await db.query('INSERT INTO expenses (day, amount, comment, created_by) VALUES ($1::date, $2, $3, $4)', [day, r2(amount), comment, req.staff!.id]);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/expenses/:id', { preHandler: reviewer }, async (req) => {
    await db.query('DELETE FROM expenses WHERE id = $1 AND ($2::int IS NULL OR created_by = $2)', [Number(req.params.id), teamScope(req)]);
    return { ok: true };
  });

  // ----- Дашборд админа: план/факт, воронка, зарплаты, расходы, чистая прибыль -----
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const addDays = (s: string, n: number) => {
    const d = new Date(`${s}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return ymd(d);
  };
  const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  const monthLen = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
  const lastOfMonth = (m: string) => `${m}-${String(monthLen(m)).padStart(2, '0')}`;
  const nextMonth = (m: string) => {
    const y = Number(m.slice(0, 4));
    const mo = Number(m.slice(5, 7));
    return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  };

  type Agg = { reg: number; ftd: number; ftdSum: number; dep: number; depSum: number; comm: number; wdSum: number };
  const emptyAgg = (): Agg => ({ reg: 0, ftd: 0, ftdSum: 0, dep: 0, depSum: 0, comm: 0, wdSum: 0 });
  // По дням для графика «План / факт»: события лидов выбранных владельцев (у тимлида - его команда)
  type DayRow = { d: string; regs: number; ftd: number; ftdSum: number; deposits: number; wd: number; comm: number };
  const dailyEvents = async (from: string, to: string, owners: number[]): Promise<DayRow[]> => {
    const rows = (await db.query(
      `SELECT to_char((e.created_at AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d, e.type, count(*)::int AS n, coalesce(sum(e.amount), 0)::float AS s
         FROM events e JOIN leads d ON d.tg_id = e.tg_id
        WHERE coalesce(e.credit_to, d.owner_id) = ANY($3::int[]) AND d.lead_role = 'lead' AND e.type IN ('reg','ftd','dep','comm','wd')
          AND (e.created_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
        GROUP BY 1, 2`,
      [from, to, owners],
    )).rows as { d: string; type: string; n: number; s: number }[];
    const by = new Map<string, DayRow>();
    for (const r of rows) {
      const x = by.get(r.d) ?? { d: r.d, regs: 0, ftd: 0, ftdSum: 0, deposits: 0, wd: 0, comm: 0 };
      if (r.type === 'reg') x.regs = r.n;
      else if (r.type === 'ftd') { x.ftd = r.n; x.ftdSum = r2(r.s); x.deposits = r2(x.deposits + r.s); }
      else if (r.type === 'dep') x.deposits = r2(x.deposits + r.s);
      else if (r.type === 'wd') x.wd = r2(r.s);
      else x.comm = r2(r.s);
      by.set(r.d, x);
    }
    return [...by.values()].sort((a, b) => a.d.localeCompare(b.d));
  };
  const aggEvents = async (from: string, to: string): Promise<Map<number, Agg>> => {
    const rows = (
      await db.query(
        `SELECT coalesce(e.credit_to, d.owner_id) AS owner_id, e.type, count(*)::int AS n, coalesce(sum(e.amount), 0)::float AS s
           FROM events e JOIN leads d ON d.tg_id = e.tg_id
          WHERE coalesce(e.credit_to, d.owner_id) IS NOT NULL AND d.lead_role = 'lead' AND e.type IN ('reg','ftd','dep','comm','wd')
            AND (e.created_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
          GROUP BY 1, e.type`,
        [from, to],
      )
    ).rows as { owner_id: number; type: string; n: number; s: number }[];
    const m = new Map<number, Agg>();
    for (const r of rows) {
      const a = m.get(r.owner_id) ?? emptyAgg();
      if (r.type === 'reg') a.reg = r.n;
      else if (r.type === 'ftd') {
        a.ftd = r.n;
        a.ftdSum = r.s;
      } else if (r.type === 'dep') {
        a.dep = r.n;
        a.depSum = r.s;
      } else if (r.type === 'wd') a.wdSum = r.s;
      else a.comm = r.s;
      m.set(r.owner_id, a);
    }
    return m;
  };

  // План команды тимлида на месяц: заданный админом или автоматический (план по лидам × активные стримеры, суммы долей плана компании)
  const teamGoals = async (leadId: number, plan: KpiPlan) => {
    const g = plan.goals;
    // Авто (пустое поле): план компании делится между тимлидами пропорционально числу активных стримеров в их командах.
    // Сумма планов всех команд = план компании
    const teamN = Number((await db.query(`SELECT count(*)::int AS n FROM staff WHERE role = 'streamer' AND active AND deleted_at IS NULL AND parent_id = $1`, [leadId])).rows[0].n);
    const allN = Number((await db.query(`SELECT count(*)::int AS n FROM staff s JOIN staff t ON t.id = s.parent_id AND t.role = 'teamlead' AND t.active AND t.deleted_at IS NULL
                                          WHERE s.role = 'streamer' AND s.active AND s.deleted_at IS NULL`)).rows[0].n);
    const share = allN ? teamN / allN : 0;
    const auto = { ftd: Math.round(g.ftd * share), ftdSum: r2(g.ftdSum * share), deposits: r2(g.deposits * share), regs: Math.round(g.regs * share) };
    const set = (await db.query('SELECT ftd::float AS ftd, ftd_sum::float AS ftd_sum, deposits::float AS deposits, regs::float AS regs FROM team_goals WHERE staff_id = $1', [leadId])).rows[0] ?? {};
    return {
      teamN,
      auto,
      set: { ftd: set.ftd ?? null, ftdSum: set.ftd_sum ?? null, deposits: set.deposits ?? null, regs: set.regs ?? null },
      // Все четыре поля - ровно 0: у тимлида на дашборде общий план и результат компании
      company: set.ftd === 0 && set.ftd_sum === 0 && set.deposits === 0 && set.regs === 0,
      ftd: set.ftd ?? auto.ftd,
      ftdSum: set.ftd_sum ?? auto.ftdSum,
      deposits: set.deposits ?? auto.deposits,
      regs: set.regs ?? auto.regs,
    };
  };
  app.get('/team-goals', { preHandler: admin }, async () => {
    const plan = await getPlan();
    const leads = (await db.query(`SELECT id, name, active FROM staff WHERE role = 'teamlead' AND deleted_at IS NULL ORDER BY active DESC, name`)).rows as { id: number; name: string; active: boolean }[];
    const out = [];
    for (const l of leads) out.push({ ...l, ...(await teamGoals(l.id, plan)) });
    return out;
  });
  // Индивидуальный план стримеров на месяц (для зарплаты стримера и бонусов тимлида), по командам
  app.get<{ Querystring: { period?: string } }>('/streamer-goals', { preHandler: admin }, async (req, reply) => {
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period)) ? String(req.query.period) : (await db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS m`)).rows[0].m as string;
    const plan = await planFor(period);
    const rows = (await db.query(
      `SELECT s.id, s.name, s.active, s.parent_id, t.name AS lead_name, g.hours::float AS hours, g.ftd
         FROM staff s JOIN staff t ON t.id = s.parent_id AND t.role = 'teamlead' AND t.deleted_at IS NULL
         LEFT JOIN streamer_goals g ON g.staff_id = s.id AND g.period = $1
        WHERE (s.role = 'streamer' OR s.streams) AND s.deleted_at IS NULL AND s.active
        ORDER BY t.name, s.name`, [period])).rows;
    return { period, closed: await isClosed(period), plan: { hours: plan.hours, leads: plan.leads }, rows };
  });
  app.put('/streamer-goals', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as { period?: string; rows?: { id: number; hours: unknown; ftd: unknown }[] };
    const period = String(b.period);
    if (!/^\d{4}-\d{2}$/.test(period)) return reply.code(400).send({ error: 'Неверный месяц' });
    if (await isClosed(period)) return reply.code(400).send({ error: 'Месяц закрыт — план не меняется' });
    const v = (x: unknown) => (x === null || x === undefined || x === '' ? null : Number.isFinite(Number(x)) && Number(x) >= 0 && Number(x) <= 1000 ? Number(x) : NaN);
    for (const r of b.rows ?? []) {
      const h = v(r.hours), f = v(r.ftd);
      if (Number.isNaN(h) || Number.isNaN(f)) return reply.code(400).send({ error: 'Проверьте числа: от 0 до 1000' });
      if (h === null && f === null) await db.query('DELETE FROM streamer_goals WHERE staff_id = $1 AND period = $2', [Number(r.id), period]);
      else await db.query(
        `INSERT INTO streamer_goals (staff_id, period, hours, ftd, updated_at) SELECT id, $2, $3, $4, now() FROM staff WHERE id = $1
         ON CONFLICT (staff_id, period) DO UPDATE SET hours = $3, ftd = $4, updated_at = now()`, [Number(r.id), period, h, f === null ? null : Math.round(f)]);
    }
    return { ok: true };
  });
  app.put<{ Params: { id: string } }>('/team-goals/:id', { preHandler: admin }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND role = 'teamlead'`, [id])).rowCount) return reply.code(404).send({ error: 'Тимлидер не найден' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const v = (x: unknown) => (x === null || x === undefined || x === '' ? null : Number.isFinite(Number(x)) && Number(x) >= 0 && Number(x) <= 1e9 ? Number(x) : NaN);
    const [ftd, ftdSum, deposits, regs] = [v(b.ftd), v(b.ftdSum), v(b.deposits), v(b.regs)];
    if ([ftd, ftdSum, deposits, regs].some((x) => Number.isNaN(x))) return reply.code(400).send({ error: 'Проверьте числа: от 0 и больше' });
    if (ftd === null && ftdSum === null && deposits === null && regs === null) await db.query('DELETE FROM team_goals WHERE staff_id = $1', [id]);
    else
      await db.query(
        `INSERT INTO team_goals (staff_id, ftd, ftd_sum, deposits, regs, updated_at) VALUES ($1,$2,$3,$4,$5,now())
         ON CONFLICT (staff_id) DO UPDATE SET ftd = $2, ftd_sum = $3, deposits = $4, regs = $5, updated_at = now()`,
        [id, ftd, ftdSum, deposits, regs],
      );
    return { ok: true };
  });
  app.get<{ Querystring: { from?: string; to?: string; all?: string } }>('/dashboard', { preHandler: need('admin', 'teamlead') }, async (req) => {
    const plan = await getPlan();
    // Тимлид видит только свою команду, без расходов и прибыли компании; вместо прибыли его зарплата
    const lead = req.staff!.role === 'teamlead' ? req.staff!.id : null;
    const today = (await db.query(`SELECT to_char((now() AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d`)).rows[0].d as string;
    const allTime = req.query.all === '1';
    let from: string;
    let to: string;
    if (allTime) {
      const first = (
        await db.query(
          `SELECT to_char(least(
              (SELECT min(created_at AT TIME ZONE '${TZ}') FROM events),
              (SELECT min(day)::timestamp FROM shift_reports),
              (SELECT min(day)::timestamp FROM expenses)), 'YYYY-MM-DD') AS d`,
        )
      ).rows[0].d as string | null;
      from = first ?? today;
      to = today;
    } else if (DATE.test(String(req.query.from)) && DATE.test(String(req.query.to))) {
      from = String(req.query.from);
      to = String(req.query.to);
      if (from > to) [from, to] = [to, from];
      if (daysBetween(from, to) > 800) from = addDays(to, -800);
    } else {
      const m = today.slice(0, 7);
      from = `${m}-01`;
      to = lastOfMonth(m);
    }
    const rangeDays = daysBetween(from, to) + 1;
    const ref = to > today ? today : to; // последний день периода, который уже наступил
    const refMonth = ref.slice(0, 7);

    // Месяцы периода и доля каждого: для зарплаты неполного месяца
    const months: { m: string; w: number }[] = [];
    for (let m = from.slice(0, 7); m <= to.slice(0, 7) && months.length < 36; m = nextMonth(m)) {
      const s = `${m}-01` > from ? `${m}-01` : from;
      const e = lastOfMonth(m) < to ? lastOfMonth(m) : to;
      months.push({ m, w: allTime ? 1 : (daysBetween(s, e) + 1) / monthLen(m) });
    }
    const goalFactor = allTime ? null : months.reduce((a, x) => a + x.w, 0);
    const g = plan.goals;
    const goalsAll = goalFactor === null ? null : { regs: g.regs * goalFactor, ftd: g.ftd * goalFactor, ftdSum: g.ftdSum * goalFactor, deposits: g.deposits * goalFactor, commission: g.commission * goalFactor, net: g.net * goalFactor };
    let goals = goalFactor === null || lead ? null : { regs: g.regs * goalFactor, ftd: g.ftd * goalFactor, ftdSum: g.ftdSum * goalFactor, deposits: g.deposits * goalFactor, commission: g.commission * goalFactor, net: g.net * goalFactor };
    // Где должны быть сегодня: доля прошедших дней периода
    const pace = ref >= to ? 1 : Math.max(0, Math.min(1, (daysBetween(from, ref) + 1) / rangeDays));

    // План команды тимлида; если в нём все поля 0 - тимлид видит общий план и результат компании (все стримеры)
    const tgl = lead ? (await teamGoals(lead, plan))! : null;
    // Тимлид всегда видит только свою команду (решение владельца 21.12); план «0» в «Планах» — тогда план команды считается автоматически
    const scopeLead = lead;
    const staffRows = (await db.query(`SELECT id, name || CASE WHEN deleted_at IS NULL THEN '' ELSE ' (уволен)' END AS name, login, tg_username, active, role FROM staff WHERE (role = 'streamer' OR streams) AND ($1::int IS NULL OR parent_id = $1) AND (deleted_at IS NULL OR ((role = 'streamer' OR streams) AND to_char(deleted_at AT TIME ZONE '${TZ}', 'YYYY-MM') >= $2)) ORDER BY id`, [scopeLead, from.slice(0, 7)])).rows as { id: number; name: string; login: string; tg_username: string | null; active: boolean; role: string }[];
    const ids = staffRows.map((s) => s.id);
    // План команды тимлида: доля плана компании по числу активных стримеров в команде (см. teamGoals)
    // Если админ прописал план команды в «Планах», берём его
    if (lead && goalFactor !== null) {
      const tg = tgl!;
      const t = tg.company ? tg.auto : tg;
      goals = { regs: t.regs * goalFactor, ftd: t.ftd * goalFactor, ftdSum: t.ftdSum * goalFactor, deposits: t.deposits * goalFactor, commission: 0, net: 0 };
    }

    const evRange = await aggEvents(from, to);
    const refStart = `${refMonth}-01`;
    const evMonth = refStart === from && lastOfMonth(refMonth) === to ? evRange : await aggEvents(refStart, lastOfMonth(refMonth));
    // Тимлид комиссию не видит
    // Комиссия за месяц по стримеру — только для блока «Выгоден ли сотрудник» в карточке (тимлиду тоже); в остальных цифрах тимлид её не видит
    const commMonth = new Map([...evMonth.entries()].map(([id, a]) => [id, a.comm]));
    if (lead) for (const m of [evRange, evMonth]) for (const a of m.values()) a.comm = 0;

    const clicksRows = (
      allTime
        ? await db.query(`SELECT owner_id, coalesce(sum(clicks), 0)::int AS n FROM links GROUP BY owner_id`)
        : await db.query(
            `SELECT l.owner_id, count(*)::int AS n FROM link_clicks c JOIN links l ON l.id = c.link_id
              WHERE (c.at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date GROUP BY l.owner_id`,
            [from, to],
          )
    ).rows as { owner_id: number; n: number }[];
    const clicks = new Map(clicksRows.map((r) => [r.owner_id, r.n]));
    const clicksSince = (await db.query(`SELECT to_char(min(at) AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d FROM link_clicks`)).rows[0].d as string | null;
    // Отвал в воронке: только ушедшие (заблокировали бота) из FTD и активных, по дате их FTD, как и счётчик FTD
    const churned = new Map(
      ((await db.query(
        `SELECT d.owner_id, count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')}
          WHERE ${churnedAfterFtdEv('d', 'ev')} AND d.owner_id IS NOT NULL AND d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead'
            ${allTime ? '' : `AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date`}
          GROUP BY d.owner_id`,
        allTime ? [] : [from, to],
      )).rows as { owner_id: number; n: number }[]).map((r) => [r.owner_id, r.n]),
    );

    const nowIso = new Date().toISOString();
    const live = new Map(
      ((await db.query(`SELECT DISTINCT ON (staff_id) staff_id, id, started_at, stream_url, stream_url2 FROM shift_reports WHERE status = 'live' AND NOT team ORDER BY staff_id, id DESC`)).rows as { staff_id: number; id: number; started_at: string; stream_url: string; stream_url2: string | null }[]).map((r) => [r.staff_id, r]),
    );
    const lastEnd = new Map(
      ((await db.query(`SELECT staff_id, max(ended_at) AS t FROM shift_reports WHERE status <> 'live' AND NOT team AND ended_at IS NOT NULL GROUP BY staff_id`)).rows as { staff_id: number; t: string }[]).map((r) => [r.staff_id, r.t]),
    );
    const lastLen = new Map(
      ((await db.query(`SELECT DISTINCT ON (staff_id) staff_id, coalesce(approved_min, declared_min) AS m FROM shift_reports WHERE status <> 'live' AND NOT team AND NOT extra AND ended_at IS NOT NULL ORDER BY staff_id, ended_at DESC`)).rows as { staff_id: number; m: number | null }[]).map((r) => [r.staff_id, r.m]),
    );
    const todayMin = new Map(
      ((await db.query(`SELECT staff_id, coalesce(sum(coalesce(approved_min, declared_min)), 0)::int AS m FROM shift_reports WHERE NOT team AND status IN ('approved','pending') AND day = $1::date GROUP BY staff_id`, [today])).rows as { staff_id: number; m: number }[]).map((r) => [r.staff_id, r.m]),
    );
    const pendingBy = new Map(
      ((await db.query(`SELECT staff_id, count(*)::int AS n FROM shift_reports WHERE status = 'pending' AND NOT team GROUP BY staff_id`)).rows as { staff_id: number; n: number }[]).map((r) => [r.staff_id, r.n]),
    );
    const shortBy = new Map(
      ((await db.query(`SELECT staff_id, count(*)::int AS n FROM shift_shortfalls WHERE reason IS NULL AND dismissed_at IS NULL AND accepted_at IS NULL AND penalty_id IS NULL AND staff_id IN (SELECT id FROM staff WHERE role <> 'admin') AND to_char(day, 'YYYY-MM') = $1 GROUP BY staff_id`, [refMonth])).rows as { staff_id: number; n: number }[]).map((r) => [r.staff_id, r.n]),
    );
    const advances = lead ? [] : (await db.query(`SELECT r.id, r.staff_id, s.name AS staff_name, r.amount::float AS amount FROM advance_requests r JOIN staff s ON s.id = r.staff_id WHERE r.status = 'pending' ORDER BY r.id`)).rows as { id: number; staff_id: number; staff_name: string; amount: number }[];

    // KPI: по месяцам периода (зарплата за период) и за «текущий» месяц (карточка стримера)
    const kpiCache = new Map<string, KpiResult>();
    const kpi = async (id: number, m: string) => {
      const key = `${id}:${m}`;
      let v = kpiCache.get(key);
      if (!v) {
        v = await kpiFor(id, m, plan);
        kpiCache.set(key, v);
      }
      return v;
    };
    const paceMin = plan.hours * 60 * (refMonth === today.slice(0, 7) ? Number(today.slice(8, 10)) / monthLen(refMonth) : 1);
    // Индивидуальные планы стримеров (Планы → «Индивидуальный план»): показываем в «Статистике стримеров» тимлиду и админу
    const indGoals = new Map(((await db.query(`SELECT staff_id, hours::float AS hours, ftd FROM streamer_goals WHERE period = $1 AND (hours IS NOT NULL OR ftd IS NOT NULL)`, [refMonth])).rows as { staff_id: number; hours: number | null; ftd: number | null }[]).map((r) => [r.staff_id, { hours: r.hours, ftd: r.ftd }]));

    const out: any[] = [];
    let salaries = 0;
    for (const s of staffRows) {
      let salary = 0;
      let paid = 0;
      for (const mm of months) {
        const k = await kpi(s.id, mm.m);
        // Расход компании: начислено по полным ставкам, а если выплатили ещё больше — сколько выплатили (переплата не долг стримера).
        // У админов и тимлидов, которые стримят, выплаты общие со ставкой «ЗП (команда)»: переплату считаем там, один раз на человека
        salary += (s.role === 'streamer' ? Math.max(k.fullTotal, k.paid) : k.fullTotal) * mm.w;
        paid += k.paid * mm.w;
      }
      const a = evRange.get(s.id) ?? emptyAgg();
      const am = evMonth.get(s.id) ?? emptyAgg();
      const k = await kpi(s.id, refMonth);
      const lv = live.get(s.id) ?? null;
      const elapsed = lv ? Math.max(0, Math.floor((Date.now() - Date.parse(lv.started_at)) / 60000)) : 0;
      const doneToday = (todayMin.get(s.id) ?? 0) + elapsed;
      const has = a.reg || a.ftd || a.dep || a.comm || (clicks.get(s.id) ?? 0) || k.hoursMin || salary || lv;
      if (!s.active && !has) continue;
      salaries += salary;
      out.push({
        id: s.id,
        name: s.name,
        login: s.login,
        tg: s.tg_username,
        role: s.role,
        active: s.active,
        live: lv ? { id: lv.id, started_at: lv.started_at, stream_url: lv.stream_url, stream_url2: lv.stream_url2 ?? null, elapsed } : null,
        lastEnd: lastEnd.get(s.id) ?? null,
        lastMin: lastLen.get(s.id) ?? null,
        minLeft: lv ? Math.max(0, plan.shiftH * 60 - doneToday) : null,
        todayMin: doneToday,
        pending: pendingBy.get(s.id) ?? 0,
        range: { clicks: clicks.get(s.id) ?? 0, regs: a.reg, ftd: a.ftd, churned: churned.get(s.id) ?? 0, ftdSum: a.ftdSum, dep: a.dep, depSum: a.depSum, deposits: a.ftdSum + a.depSum, withdrawals: a.wdSum, commission: a.comm, salary: r2(salary), paid: r2(paid) },
        month: {
          period: refMonth,
          ftd: am.ftd,
          ftdSum: am.ftdSum,
          deposits: am.ftdSum + am.depSum,
          commission: am.comm,
          commissionCard: commMonth.get(s.id) ?? 0,
          hoursMin: k.hoursMin,
          planMin: k.planMin,
          planLeads: k.planLeads ?? plan.leads,
          shifts: k.shifts,
          baseMin: k.min.base,
          baseFull: k.full.base,
          leadsPaid: k.payCount,
          smallN: k.smallN ?? 0,
          ftdMin: k.ftdMin ?? 0,
          adapt: k.adapt ?? null,
          ind: indGoals.get(s.id) ?? null,
          leadsMin: k.min.leadsPay,
          leadsFull: k.full.leadsPay,
          ftdBonus: k.ftdBonus,
          dayBonus: k.dayBonus,
          weekBonus: k.weekBonus ?? 0,
          monthBonus: k.monthBonus ?? 0,
          depBonus: k.depBonus ?? 0,
          bonus: k.adjBonus,
          refBonus: k.refBonus ?? 0,
          refN: k.refN ?? 0,
          penalty: k.adjPenalty,
          paid: k.paid,
          totalMin: k.minTotal,
          totalFull: k.fullTotal,
          total: k.total,
          hoursDone: k.hoursDone ?? k.shiftsDone,
          leadsDone: k.leadsDone,
          ftdAll: k.ftdCount,
        },
      });
    }
    // Тимлиду в верхней полосе ещё и админы (в эфире ли, FTD за месяц), без карточки и без денег. В его план и суммы они не входят
    const adminsLive = lead
      ? ((await db.query(`SELECT id, name, role, active FROM staff WHERE role = 'admin' AND streams AND active AND deleted_at IS NULL ORDER BY id`)).rows as any[]).map((s) => {
          const lv = live.get(s.id) ?? null;
          return {
            id: s.id,
            name: s.name,
            role: s.role,
            active: true,
            noCard: true,
            live: lv ? { id: lv.id, started_at: lv.started_at, stream_url: lv.stream_url, stream_url2: lv.stream_url2 ?? null, elapsed: Math.max(0, Math.floor((Date.now() - Date.parse(lv.started_at)) / 60000)) } : null,
            lastEnd: lastEnd.get(s.id) ?? null,
            lastMin: lastLen.get(s.id) ?? null,
            month: { ftd: (evMonth.get(s.id) ?? emptyAgg()).ftd, hoursMin: 0 },
          };
        })
      : [];
    out.sort((x, y) => (y.live ? y.live.elapsed + 1e6 : 0) - (x.live ? x.live.elapsed + 1e6 : 0) || (Date.parse(y.lastEnd ?? '0') || 0) - (Date.parse(x.lastEnd ?? '0') || 0));

    const sum = (f: (x: any) => number) => out.reduce((acc, x) => acc + f(x), 0);
    const commission = sum((x) => x.range.commission);
    // ЗП команды (админы, тимлиды, аналитики, медиабайеры) из «ЗП (команда)»: тоже расход компании. Тимлиду не показываем
    const teamSal: { id: number; name: string; role: string; salary: number; paid: number }[] = [];
    if (!lead) {
      // Плюс бонусы и штрафы из «Бонусы и штрафы» у тех, кто не стримит (у стримящих они уже в зарплате стримера)
      const tm = (await db.query(
        `SELECT s.id, s.name, s.role, coalesce(s.streams, FALSE) AS streams FROM staff s LEFT JOIN team_pay p ON p.staff_id = s.id
          WHERE s.role IN ('admin','teamlead','analyst','buyer') AND s.deleted_at IS NULL
            AND (p.amount > 0 OR s.role = 'teamlead' OR (NOT s.streams AND EXISTS (SELECT 1 FROM staff_adjustments a WHERE a.staff_id = s.id AND a.period = ANY($1::text[]))))
          ORDER BY s.id`,
        [months.map((mm) => mm.m)],
      )).rows as { id: number; name: string; role: string; streams: boolean }[];
      for (const t of tm) {
        let salary = 0;
        let paid = 0;
        for (const mm of months) {
          const p = (await db.query('SELECT mode, amount::float AS amount FROM team_pay WHERE staff_id = $1', [t.id])).rows[0] as { mode: string; amount: number } | undefined;
          const n = Number((await db.query(`SELECT count(*)::int AS n FROM shift_reports WHERE staff_id = $1 AND team AND status = 'approved' AND to_char(day, 'YYYY-MM') = $2`, [t.id, mm.m])).rows[0].n);
          const base = !p ? 0 : p.mode === 'shift' ? n * p.amount : p.amount;
          const bonus = t.role === 'teamlead' ? (await teamleadPay(t.id, mm.m, await planFor(mm.m))).bonus : 0;
          const adj = t.streams ? 0 : Number((await db.query(`SELECT coalesce(sum(CASE WHEN kind = 'bonus' THEN amount ELSE -amount END), 0)::float AS s FROM staff_adjustments WHERE staff_id = $1 AND period = $2`, [t.id, mm.m])).rows[0].s);
          const pm = Number((await db.query(`SELECT coalesce(sum(amount), 0)::float AS s FROM staff_payouts WHERE staff_id = $1 AND period = $2`, [t.id, mm.m])).rows[0].s);
          // Переплата — тоже расход, но один раз на человека: у стримящих из выплат сначала вычитаем начисленное за смены и лиды
          const streamFull = t.streams ? (await kpi(t.id, mm.m)).fullTotal : 0;
          salary += Math.max(base + bonus + adj, pm - streamFull) * mm.w;
          paid += pm * mm.w;
        }
        if (salary > 0 || paid > 0) teamSal.push({ ...t, salary: r2(salary), paid: r2(paid) });
      }
      salaries += teamSal.reduce((a, x) => a + x.salary, 0);
    }
    // Оплата клиентам за рефералов: тоже выплата людям, идёт в «Зарплаты» и в расход чистой прибыли (админу)
    const refPay = lead ? null : await refLeadPay(from, to);
    if (refPay) salaries += refPay.earned;
    const expRows = (
      lead ? { rows: [] } : await db.query(`SELECT id, to_char(day, 'YYYY-MM-DD') AS day, amount::float AS amount, comment FROM expenses WHERE day BETWEEN $1::date AND $2::date ORDER BY day DESC, id DESC`, [from, to])
    ).rows as { id: number; day: string; amount: number; comment: string }[];
    const expenses = r2(expRows.reduce((acc, x) => acc + x.amount, 0));
    const net = r2(commission - salaries - expenses);

    const lagging = out
      // График — от плана самого стримера (личного, если поставлен)
      .map((x) => ({ x, pm: plan.hours ? (paceMin * x.month.planMin) / (plan.hours * 60) : 0 }))
      .filter(({ x, pm }) => x.role === 'streamer' && x.active && pm > 0 && x.month.hoursMin < pm)
      .map(({ x, pm }) => ({ id: x.id, name: x.name, hoursMin: x.month.hoursMin, planMin: x.month.planMin, level: x.month.hoursMin < pm * 0.85 ? 'bad' : 'warn' }))
      .sort((a, b) => a.hoursMin - b.hoursMin);

    // Тимлиду: кольца общего результата компании (все стримеры) против плана месяца
    let company = null;
    if (lead && goalsAll) {
      const all = new Set(((await db.query(`SELECT id FROM staff WHERE role = 'streamer' OR streams`)).rows as { id: number }[]).map((r) => r.id));
      let ftd = 0;
      let deposits = 0;
      for (const [id, a] of evRange) if (all.has(id)) { ftd += a.ftd; deposits += a.ftdSum + a.depSum; }
      company = { goals: goalsAll, totals: { ftd, deposits: r2(deposits) }, pace };
    }
    return {
      company,
      leadPay: lead ? await teamleadPay(lead, refMonth, await planFor(refMonth)) : null,
      now: nowIso,
      today,
      range: { from, to, days: rangeDays, all: allTime, ref, refMonth, whole: months.length === 1 && months[0].w === 1 },
      plan: { hours: plan.hours, shiftH: plan.shiftH, leads: plan.leads, paceMin, planMin: plan.hours * 60, dayCount: plan.day.count, weekCount: plan.week?.count ?? 10, monthCount: plan.month?.count ?? 30 },
      pace,
      goals,
      goalsMonthly: g,
      clicksSince,
      streamers: out,
      adminsLive,
      totals: {
        clicks: sum((x) => x.range.clicks),
        regs: sum((x) => x.range.regs),
        ftd: sum((x) => x.range.ftd),
        churned: sum((x) => x.range.churned),
        ftdSum: sum((x) => x.range.ftdSum),
        dep: sum((x) => x.range.dep),
        depSum: sum((x) => x.range.depSum),
        deposits: sum((x) => x.range.deposits),
        withdrawals: sum((x) => x.range.withdrawals),
        commission: r2(commission),
        salaries: r2(salaries),
        expenses,
        net,
        netPlanToDate: goals && !lead ? r2(goals.net * pace) : null,
      },
      // По дням для графика плитки «План / факт»; тимлиду без комиссии
      daily: await (async () => {
        const ev = (await dailyEvents(from, to, ids)).map((x) => ({ ...(lead ? { ...x, comm: 0 } : x), minutes: 0 }));
        const mins = (await db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS d, coalesce(sum(approved_min), 0)::int AS m FROM shift_reports WHERE staff_id = ANY($1::int[]) AND status = 'approved' AND NOT team AND day BETWEEN $2::date AND $3::date GROUP BY 1`, [ids, from, to])).rows as { d: string; m: number }[];
        const by = new Map(ev.map((x) => [x.d, x]));
        for (const r of mins) { const x = by.get(r.d) ?? { d: r.d, regs: 0, ftd: 0, ftdSum: 0, deposits: 0, wd: 0, comm: 0, minutes: 0 }; x.minutes = r.m; by.set(r.d, x); }
        return [...by.values()].sort((a, b) => a.d.localeCompare(b.d));
      })(),
      // Статусы лидов за период (как «Мои лиды по статусам» у стримера): админу все лиды, тимлиду - его команды
      byStatus: Object.fromEntries((await db.query(
        `SELECT CASE WHEN ${churnedAfterFtdEv('d', 'ev')} THEN 'churned' ELSE ${funnelStageEv('d', 'ev')} END AS status, count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')}
          WHERE d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND ($1::int[] IS NULL OR d.owner_id = ANY($1::int[]))
            AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date GROUP BY 1`,
        [scopeLead ? ids : null, from, to],
      )).rows.map((r: any) => [r.status, r.n])),
      // Из них заблокировали бота до первого депозита (остались в своём этапе); ушедшие после депозита - это «Отвал»
      blockedBy: Object.fromEntries((await db.query(
        `SELECT ${funnelStageEv('d', 'ev')} AS status, count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')}
          WHERE d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND ($1::int[] IS NULL OR d.owner_id = ANY($1::int[]))
            AND d.status = 'churned' AND NOT ${churnedAfterFtdEv('d', 'ev')} AND ${funnelStageEv('d', 'ev')} <> 'churned'
            AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date GROUP BY 1`,
        [scopeLead ? ids : null, from, to],
      )).rows.map((r: any) => [r.status, r.n])),
      planScope: lead ? 'team' : 'company',
      teamSalaries: teamSal,
      refPay: refPay ? { earned: refPay.earned, won: refPay.won, cash: refPay.cash, paid: refPay.paid, n: refPay.n } : null,
      expenses: expRows,
      tasks: {
        pending: out.filter((x) => x.pending).map((x) => ({ id: x.id, name: x.name, n: x.pending })),
        advances,
        lagging,
        shortfalls: out.filter((x) => shortBy.get(x.id)).map((x) => ({ id: x.id, name: x.name, n: shortBy.get(x.id) as number })),
        // Тимлиду - только его команда: закрытие месяца и чужие задачи ему не показываем
        monthWaiting: lead ? null : await (async () => {
          const prev = prevPeriod(await currentPeriod());
          if (await isClosed(prev)) return null;
          const hold = ((await db.query('SELECT 1 FROM month_holds WHERE period = $1', [prev])).rowCount ?? 0) > 0;
          const pending = await unreviewed(prev);
          return pending > 0 || hold ? { period: prev, pending, hold } : null;
        })(),
        tasksDone: (await db.query(`SELECT t.id, s.name AS staff_name, t.title FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE t.status = 'done' AND ($1::int IS NULL OR s.parent_id = $1) ORDER BY t.done_at`, [lead])).rows,
        tasksOverdue: (await db.query(`SELECT t.id, s.name AS staff_name, t.title FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE t.status = 'open' AND t.due < $1::date AND ($2::int IS NULL OR s.parent_id = $2) ORDER BY t.due`, [today, lead])).rows,
      },
    };
  });

  // ----- Задачи сотрудникам -----
  // Тимлид ставит задачи своей команде и видит только их (teamScope); админ видит все
  const taskRow = (r: any) => ({ id: r.id, staff_id: r.staff_id, staff_name: r.staff_name, title: r.title, details: r.details, due: r.due, status: r.status, created_at: r.created_at, done_at: r.done_at, accepted_at: r.accepted_at, created_by: r.created_by, created_by_name: r.created_by_name });
  const TASK_COLS = `t.id, t.staff_id, s.name AS staff_name, t.title, t.details, to_char(t.due, 'YYYY-MM-DD') AS due, t.status, t.created_at, t.done_at, t.accepted_at,
    t.created_by, (SELECT name FROM staff WHERE id = t.created_by) AS created_by_name`;
  const taskOk = async (req: FastifyRequest, id: number) =>
    (await db.query(`SELECT t.created_by FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE t.id = $1 AND ($2::int IS NULL OR s.parent_id = $2)`, [id, teamScope(req)])).rows[0] as { created_by: number | null } | undefined;

  app.get<{ Querystring: { status?: string } }>('/tasks', { preHandler: reviewer }, async (req) => {
    const st = ['open', 'done', 'accepted'].includes(String(req.query.status)) ? String(req.query.status) : null;
    const rows = (
      await db.query(
        `SELECT ${TASK_COLS} FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE ($1::text IS NULL OR t.status = $1) AND ($2::int IS NULL OR s.parent_id = $2)
          ORDER BY (t.status = 'done') DESC, (t.status = 'open') DESC, t.due NULLS LAST, t.id DESC LIMIT 500`,
        [st, teamScope(req)],
      )
    ).rows;
    return rows.map(taskRow);
  });
  app.post('/tasks', { preHandler: reviewer }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const title = str(b.title, 200);
    if (!title) return reply.code(400).send({ error: 'Напишите, что нужно сделать' });
    const details = str(b.details, 2000) || null;
    const due = DATE.test(String(b.due)) ? String(b.due) : null;
    let ids: number[] = [];
    const lead = teamScope(req);
    if (b.all_streamers) ids = (await db.query(`SELECT id FROM staff WHERE (role = 'streamer' OR streams) AND active AND deleted_at IS NULL AND ($1::int IS NULL OR parent_id = $1)`, [lead])).rows.map((r: any) => r.id);
    else if (Array.isArray(b.staff_ids)) ids = b.staff_ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
    if (!ids.length) return reply.code(400).send({ error: 'Выберите, кому поставить задачу' });
    const ok = (await db.query(`SELECT id FROM staff WHERE id = ANY($1::int[]) AND active AND role <> 'admin' AND ($2::int IS NULL OR parent_id = $2)`, [ids, lead])).rows.map((r: any) => r.id);
    if (!ok.length) return reply.code(404).send({ error: 'Сотрудники не найдены' });
    for (const id of ok) await db.query('INSERT INTO staff_tasks (staff_id, title, details, due, created_by) VALUES ($1,$2,$3,$4::date,$5)', [id, title, details, due, req.staff!.id]);
    return { ok: true, count: ok.length };
  });
  app.patch<{ Params: { id: string } }>('/tasks/:id', { preHandler: reviewer }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const id = Number(req.params.id);
    if (!(await taskOk(req, id))) return reply.code(404).send({ error: 'Задача не найдена' });
    if (b.action === 'accept') {
      const r = await db.query(`UPDATE staff_tasks SET status = 'accepted', accepted_at = now(), done_at = coalesce(done_at, now()) WHERE id = $1 RETURNING id`, [id]);
      if (!r.rowCount) return reply.code(404).send({ error: 'Задача не найдена' });
    } else if (b.action === 'reopen') {
      const r = await db.query(`UPDATE staff_tasks SET status = 'open', done_at = NULL, accepted_at = NULL WHERE id = $1 RETURNING id`, [id]);
      if (!r.rowCount) return reply.code(404).send({ error: 'Задача не найдена' });
    } else return reply.code(400).send({ error: 'Неизвестное действие' });
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/tasks/:id', { preHandler: reviewer }, async (req, reply) => {
    const t = await taskOk(req, Number(req.params.id));
    if (!t) return reply.code(404).send({ error: 'Задача не найдена' });
    // Задачу, которую поставил админ, тимлид не удаляет
    if (teamScope(req) && t.created_by !== req.staff!.id) return reply.code(403).send({ error: 'Эту задачу поставил руководитель, удалить её может только он' });
    await db.query('DELETE FROM staff_tasks WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });
  // Свои задачи: открытые и ждущие принятия
  app.get<{ Querystring: { all?: string } }>('/tasks/mine', { preHandler: anyStaff }, async (req) => {
    const withAccepted = req.query.all === '1';
    const rows = (
      await db.query(
        `SELECT ${TASK_COLS} FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE t.staff_id = $1 AND ($2::boolean OR t.status <> 'accepted')
          ORDER BY (t.status = 'open') DESC, (t.status = 'done') DESC, t.due NULLS LAST, t.id DESC LIMIT 60`,
        [req.staff!.id, withAccepted],
      )
    ).rows;
    return rows.map(taskRow);
  });
  app.post<{ Params: { id: string } }>('/tasks/:id/done', { preHandler: anyStaff }, async (req, reply) => {
    const r = await db.query(`UPDATE staff_tasks SET status = 'done', done_at = now() WHERE id = $1 AND staff_id = $2 AND status = 'open' RETURNING id`, [Number(req.params.id), req.staff!.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Задача не найдена или уже отмечена' });
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>('/tasks/:id/undo', { preHandler: anyStaff }, async (req, reply) => {
    const r = await db.query(`UPDATE staff_tasks SET status = 'open', done_at = NULL WHERE id = $1 AND staff_id = $2 AND status = 'done' RETURNING id`, [Number(req.params.id), req.staff!.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Задачу уже приняли или она не отмечена' });
    return { ok: true };
  });

  // ----- Дашборд стримера: только его данные и список коллег без денег -----
  app.get<{ Querystring: { from?: string; to?: string } }>('/my/dashboard', { preHandler: stream }, async (req) => {
    const me = req.staff!;
    const plan = await getPlan();
    const today = (await db.query(`SELECT to_char((now() AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d`)).rows[0].d as string;
    let from: string;
    let to: string;
    if (DATE.test(String(req.query.from)) && DATE.test(String(req.query.to))) {
      from = String(req.query.from);
      to = String(req.query.to);
      if (from > to) [from, to] = [to, from];
      if (daysBetween(from, to) > 800) from = addDays(to, -800);
    } else {
      from = `${today.slice(0, 7)}-01`;
      to = lastOfMonth(today.slice(0, 7));
    }
    const ref = to > today ? today : to;
    const refMonth = ref.slice(0, 7);
    const curMonth = today.slice(0, 7);
    const k = await kpiFor(me.id, refMonth, plan);
    // План самого стримера: личный, если он поставлен
    const planMin = k.planMin, planHours = Math.round(planMin / 6) / 10, planLeads = k.planLeads ?? plan.leads;
    const paceMin = planMin * (refMonth === curMonth ? Number(today.slice(8, 10)) / monthLen(refMonth) : 1);
    const pace = refMonth === curMonth ? Number(today.slice(8, 10)) / monthLen(refMonth) : 1;

    const ev = (await aggEvents(from, to)).get(me.id) ?? emptyAgg();
    const clicks = Number(
      (await db.query(`SELECT count(*)::int AS n FROM link_clicks c JOIN links l ON l.id = c.link_id WHERE l.owner_id = $1 AND (c.at AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date`, [me.id, from, to])).rows[0].n,
    );
    const clicksSince = (await db.query(`SELECT to_char(min(at) AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d FROM link_clicks`)).rows[0].d as string | null;
    // Полоса «Мои лиды по статусам»: заблокировавшие бота после FTD отдельным сегментом «Отвал», остальные по этапу (лид с первым депозитом это FTD).
    // Период по дате этапа: у FTD по дате первого депозита. Счётчик FTD и зарплату это не меняет
    const byStatus: Record<string, number> = {};
    for (const r of (await db.query(`SELECT CASE WHEN ${churnedAfterFtdEv('d', 'ev')} THEN 'churned' ELSE ${funnelStageEv('d', 'ev')} END AS status, count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')} WHERE d.owner_id = $1 AND d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date GROUP BY 1`, [me.id, from, to])).rows) byStatus[r.status] = r.n;
    // Заблокировали бота до первого депозита, по этапу (ушедшие после депозита - это «Отвал»)
    const blockedBy: Record<string, number> = {};
    for (const r of (await db.query(`SELECT ${funnelStageEv('d', 'ev')} AS status, count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')} WHERE d.owner_id = $1 AND d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND d.status = 'churned' AND NOT ${churnedAfterFtdEv('d', 'ev')} AND ${funnelStageEv('d', 'ev')} <> 'churned' AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date GROUP BY 1`, [me.id, from, to])).rows) blockedBy[r.status] = r.n;
    // Отвал: свои лиды, пришедшие за период, у которых сейчас статус «Отвал» (как в воронке у админа). На FTD и зарплату не влияет
    const churnedN = Number((await db.query(`SELECT count(*)::int AS n FROM leads d ${mainPocketEv('d', 'ev')} WHERE d.owner_id = $1 AND ${churnedAfterFtdEv('d', 'ev')} AND d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND (${funnelStageDateEv('d', 'ev')} AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date`, [me.id, from, to])).rows[0].n);

    const live = (await db.query(`SELECT id, stream_url, stream_url2, started_at FROM shift_reports WHERE staff_id = $1 AND status = 'live' AND NOT team ORDER BY id DESC LIMIT 1`, [me.id])).rows[0] ?? null;
    const t = await todayInfo(me.id);
    const elapsed = live ? Math.max(0, Math.floor((Date.now() - Date.parse(live.started_at)) / 60000)) : 0;
    const todayMin = t.approvedToday + t.pendingToday + elapsed;
    const shiftMin = plan.shiftH * 60;

    // Коллеги: имена, часы за месяц и эфир, без денег и без карточек
    const colRows = (await db.query(`SELECT id, name, role, parent_id FROM staff WHERE (role = 'streamer' OR streams) AND active AND id <> $1 ORDER BY id`, [me.id])).rows as { id: number; name: string; role: string; parent_id: number | null }[];
    const liveBy = new Map(((await db.query(`SELECT DISTINCT ON (staff_id) staff_id, started_at, stream_url, stream_url2 FROM shift_reports WHERE status = 'live' AND NOT team ORDER BY staff_id, id DESC`)).rows as any[]).map((r) => [r.staff_id, r]));
    const lastBy = new Map(((await db.query(`SELECT DISTINCT ON (staff_id) staff_id, ended_at, coalesce(approved_min, declared_min) AS m FROM shift_reports WHERE status <> 'live' AND NOT team AND NOT extra AND ended_at IS NOT NULL ORDER BY staff_id, ended_at DESC`)).rows as any[]).map((r) => [r.staff_id, r]));
    const hoursBy = new Map(((await db.query(`SELECT staff_id, coalesce(sum(approved_min), 0)::int AS m FROM shift_reports WHERE status = 'approved' AND NOT team AND to_char(day, 'YYYY-MM') = $1 GROUP BY staff_id`, [refMonth])).rows as any[]).map((r) => [r.staff_id, r.m]));
    // FTD за месяц по стримерам (только количество, без денег)
    const ftdBy = new Map(
      ((await db.query(`SELECT coalesce(e.credit_to, d.owner_id) AS owner_id, count(*)::int AS n FROM events e JOIN leads d ON d.tg_id = e.tg_id WHERE e.type = 'ftd' AND d.lead_role = 'lead' AND d.owner_id IS NOT NULL AND to_char(e.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $1 GROUP BY 1`, [refMonth])).rows as any[]).map((r) => [r.owner_id, r.n]),
    );
    // Общая сумма команды (FTD + додепы): без разбивки, кто сколько внёс
    const teamDeposits = Number(
      (await db.query(`SELECT coalesce(sum(e.amount), 0)::float AS s FROM events e JOIN leads d ON d.tg_id = e.tg_id WHERE e.type IN ('ftd','dep') AND d.lead_role = 'lead' AND d.owner_id IS NOT NULL AND to_char(e.created_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $1`, [refMonth])).rows[0].s,
    );
    // В полосе коллег стример видит только свою команду (тот же тимлидер), админов не видит. Общие суммы выше считаются по всем
    const colleagues = colRows
      .filter((c) => c.role !== 'admin' && c.parent_id === me.parent_id)
      .map((c) => {
        const lv = liveBy.get(c.id) ?? null;
        const ls = lastBy.get(c.id) ?? null;
        return { id: c.id, name: c.name, role: c.role, hoursMin: hoursBy.get(c.id) ?? 0, ftd: ftdBy.get(c.id) ?? 0, live: lv ? { started_at: lv.started_at, stream_url: lv.stream_url, stream_url2: lv.stream_url2 ?? null } : null, lastEnd: ls?.ended_at ?? null, lastMin: ls?.m ?? null };
      })
      .sort((a, b) => (b.live ? Date.now() - Date.parse(b.live.started_at) + 1e12 : 0) - (a.live ? Date.now() - Date.parse(a.live.started_at) + 1e12 : 0) || (Date.parse(b.lastEnd ?? '0') || 0) - (Date.parse(a.lastEnd ?? '0') || 0));

    const adv = await advState(me.id, curMonth, await kpiFor(me.id, curMonth, plan), plan);

    // Задачи: от админа и то, что требует внимания по смене
    const tasks = (await db.query(`SELECT ${TASK_COLS} FROM staff_tasks t JOIN staff s ON s.id = t.staff_id WHERE t.staff_id = $1 AND t.status <> 'accepted' ORDER BY (t.status = 'open') DESC, t.due NULLS LAST, t.id DESC`, [me.id])).rows.map(taskRow);
    const rejected = (await db.query(`SELECT id, to_char(day, 'YYYY-MM-DD') AS day, reject_reason FROM shift_reports WHERE staff_id = $1 AND NOT team AND status = 'rejected' AND day >= (now() AT TIME ZONE '${TZ}')::date - 14 ORDER BY day DESC`, [me.id])).rows;
    const short = (await db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, minutes FROM shift_shortfalls WHERE staff_id = $1 AND reason IS NULL AND dismissed_at IS NULL ORDER BY day`, [me.id])).rows;

    const socialFs = await fieldSums({ from, to }, refMonth);
    const defs = ((await fieldsDef(true)) as any[]).filter((d) => d.on_dashboard);
    const last = (
      await db.query(
        `SELECT id, to_char(day, 'YYYY-MM-DD') AS day, status, coalesce(approved_min, declared_min) AS minutes, fields, reject_reason
           FROM shift_reports WHERE staff_id = $1 AND NOT team AND status <> 'live' AND day BETWEEN $2::date AND $3::date ORDER BY day DESC, id DESC LIMIT 8`,
        [me.id, from, to],
      )
    ).rows;

    return {
      now: new Date().toISOString(),
      today,
      range: { from, to, ref, refMonth, whole: from.endsWith('-01') && to === lastOfMonth(from.slice(0, 7)) },
      plan: { hours: planHours, shiftH: plan.shiftH, leads: planLeads, planMin, paceMin, pace, common: { hours: plan.hours, planMin: plan.hours * 60, paceMin: plan.hours * 60 * pace }, dayCount: plan.day.count, weekCount: plan.week?.count ?? 10, monthCount: plan.month?.count ?? 30, advance: plan.advance },
      me: { id: me.id, name: me.name },
      month: { period: refMonth, hoursMin: k.hoursMin, totalMin: k.hoursMin + (refMonth === today.slice(0, 7) ? t.pendingToday + elapsed : 0), shifts: k.shifts, planShifts: planHours / plan.shiftH, ftd: k.ftdCount },
      today_: { minutes: todayMin, shiftMin, minLeft: Math.max(0, shiftMin - todayMin), live },
      // Сумма только по FTD: додепы и комиссию стример не видит
      funnel: { clicks, regs: ev.reg, ftd: ev.ftd, ftdSum: r2(ev.ftdSum), churned: churnedN },
      // По дням для графика: зачтённые минуты эфира и его лиды (только FTD-суммы - додепы стример не видит)
      daily: await (async () => {
        const ev2 = (await dailyEvents(from, to, [me.id])).map((x) => ({ d: x.d, regs: x.regs, ftd: x.ftd, ftdSum: x.ftdSum, minutes: 0 }));
        const mins = (await db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS d, coalesce(sum(approved_min), 0)::int AS m FROM shift_reports WHERE staff_id = $1 AND status = 'approved' AND NOT team AND day BETWEEN $2::date AND $3::date GROUP BY 1`, [me.id, from, to])).rows as { d: string; m: number }[];
        const by = new Map(ev2.map((x) => [x.d, x]));
        for (const r of mins) { const x = by.get(r.d) ?? { d: r.d, regs: 0, ftd: 0, ftdSum: 0, minutes: 0 }; x.minutes = r.m; by.set(r.d, x); }
        return [...by.values()].sort((a, b) => a.d.localeCompare(b.d));
      })(),
      // Просмотры, подписчики и т. д. только самого стримера за период
      social: { fields: socialFs.fields, totals: socialFs.fields.map((f: string) => socialFs.rows.filter((r) => r.staff_id === me.id).reduce((a, r) => a + (r.sums[f] ?? 0), 0)) },
      clicksSince,
      byStatus,
      blockedBy,
      colleagues,
      // Общий план команды (как кольца у админа): депозиты и FTD всей команды за месяц против целей компании
      team: { ftd: (k.ftdAll ?? k.ftdCount) + colRows.reduce((a, c) => a + (ftdBy.get(c.id) ?? 0), 0), ftdGoal: plan.goals.ftd, deposits: teamDeposits, depositsGoal: plan.goals.deposits },
      salary: {
        period: refMonth,
        base: [k.min.base, k.full.base],
        leads: [k.min.leadsPay, k.full.leadsPay],
        leadsN: k.payCount,
        smallN: k.smallN ?? 0,
        ftdMin: k.ftdMin ?? 0,
        adapt: k.adapt ?? null,
        fullRate: !!k.fullRate,
        shifts: k.shifts,
        ftdBonus: k.ftdBonus,
        dayBonus: k.dayBonus,
        weekBonus: k.weekBonus ?? 0,
        monthBonus: k.monthBonus ?? 0,
        depBonus: k.depBonus ?? 0,
        bonus: k.adjBonus,
        refBonus: k.refBonus ?? 0,
        refN: k.refN ?? 0,
        penalty: k.adjPenalty,
        paid: k.paid,
        totalMin: k.minTotal,
        totalFull: k.fullTotal,
        advance: refMonth === curMonth ? adv : null,
        minForAdvance: plan.advance,
      },
      tasks,
      adapt: await erpMine(me.id),
      alerts: { depBonus: await depBonusMine(me), notices: await leadNoticesMine(me), rejected, shortfalls: short, awaiting: (await db.query(`SELECT id, started_at, ended_at, to_char(day, 'YYYY-MM-DD') AS day FROM shift_reports WHERE staff_id = $1 AND status = 'await' ORDER BY id`, [me.id])).rows },
      fields: defs.map((d) => d.name),
      last: last.map((r: any) => ({ id: r.id, day: r.day, status: r.status, minutes: r.minutes, reject_reason: r.reject_reason, values: Object.fromEntries((r.fields as any[]).filter((f) => f.kind === 'number').map((f) => [f.name, f.value])) })),
    };
  });
}
