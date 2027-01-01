import type { FastifyInstance, FastifyRequest } from 'fastify';
import { db } from './db.js';
import type { Role } from './auth.js';

/**
 * Employee Referral Program (ERP) — реферальная программа для сотрудников.
 * Сотрудник приводит новичка. Новичок проходит адаптацию: за adHours часов в эфире получает adHoursPay,
 * если за это время сделал от adFtd FTD — ещё adFtdPay. Пока адаптация идёт, обычная ставка за часы и за лидов ему не платится
 * (см. kpiCompute: часы и FTD внутри адаптации исключены из оплаты) и в Office вместо зарплаты он видит план адаптации.
 * Когда новичок набрал refHours часов и refFtd FTD — пригласившему бонус refPay. Все бонусы — в «Бонусы и штрафы» с подписью.
 * Часы и FTD новичка считаются с даты добавления пары (start_at). Часы — зачтённые отчёты (approved).
 */
const TZ = 'Europe/Kyiv';
export interface ErpSettings { refHours: number; refFtd: number; refPay: number; adHours: number; adHoursPay: number; adFtd: number; adFtdPay: number }
export const ERP_DEFAULT: ErpSettings = { refHours: 30, refFtd: 10, refPay: 100, adHours: 30, adHoursPay: 100, adFtd: 5, adFtdPay: 100 };

export async function erpSettings(): Promise<ErpSettings> {
  const v = (await db.query(`SELECT value FROM app_settings WHERE key = 'erp_settings'`)).rows[0]?.value;
  try { return { ...ERP_DEFAULT, ...(v ? JSON.parse(v) : {}) }; } catch { return { ...ERP_DEFAULT }; }
}

type Pair = {
  id: number; referrer_id: number; referrer_name: string; newbie_id: number; newbie_name: string; newbie_parent: number | null;
  start_at: string; start_d: string; adapt_done_at: string | null; ref_paid_at: string | null;
  ad_hours_amt: number | null; ad_ftd_amt: number | null; ref_amt: number | null; minutes: number; ftd: number; adapt_ftd: number;
};

/** Пары с цифрами новичка: минуты в эфире (зачтённые) и FTD с даты добавления; FTD за адаптацию — до её конца */
async function loadPairs(where = 'TRUE', args: unknown[] = []): Promise<Pair[]> {
  return (await db.query(
    `SELECT p.id, p.referrer_id, r.name AS referrer_name, p.newbie_id, n.name AS newbie_name, n.parent_id AS newbie_parent,
            p.start_at, to_char(p.start_at AT TIME ZONE '${TZ}', 'DD.MM.YYYY') AS start_d, p.adapt_done_at, p.ref_paid_at,
            ah.amount::float AS ad_hours_amt, af.amount::float AS ad_ftd_amt, ra.amount::float AS ref_amt,
            coalesce((SELECT sum(s.approved_min) FROM shift_reports s WHERE s.staff_id = p.newbie_id AND s.status = 'approved' AND NOT s.team
                       AND s.day >= (p.start_at AT TIME ZONE '${TZ}')::date), 0)::int AS minutes,
            (SELECT count(*) FROM events e JOIN leads d ON d.tg_id = e.tg_id
              WHERE coalesce(e.credit_to, d.owner_id) = p.newbie_id AND coalesce(d.lead_role, 'lead') = 'lead' AND e.type = 'ftd' AND coalesce(e.raw->>'nopay', '') <> '1'
                AND e.created_at >= p.start_at)::int AS ftd,
            (SELECT count(*) FROM events e JOIN leads d ON d.tg_id = e.tg_id
              WHERE coalesce(e.credit_to, d.owner_id) = p.newbie_id AND coalesce(d.lead_role, 'lead') = 'lead' AND e.type = 'ftd' AND coalesce(e.raw->>'nopay', '') <> '1'
                AND e.created_at >= p.start_at AND (p.adapt_done_at IS NULL OR e.created_at < p.adapt_done_at))::int AS adapt_ftd
       FROM erp_pairs p JOIN staff r ON r.id = p.referrer_id JOIN staff n ON n.id = p.newbie_id
       LEFT JOIN staff_adjustments ah ON ah.id = p.ad_hours_adj LEFT JOIN staff_adjustments af ON af.id = p.ad_ftd_adj LEFT JOIN staff_adjustments ra ON ra.id = p.ref_adj
      WHERE ${where} ORDER BY p.id DESC`,
    args,
  )).rows as Pair[];
}

async function bonus(staffId: number, amount: number, comment: string): Promise<number | null> {
  if (!(amount > 0)) return null;
  const p = (await db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS p`)).rows[0].p as string;
  return (await db.query(
    `INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, visible) VALUES ($1,$2,'bonus',$3,$4,TRUE) RETURNING id`,
    [staffId, p, amount, comment],
  )).rows[0].id as number;
}

/** Начисления: конец адаптации новичка и бонус пригласившему. Каждое — один раз (метки в erp_pairs) */
let busy = false;
export async function erpTick(): Promise<number> {
  if (busy) return 0;
  busy = true;
  try {
    const s = await erpSettings();
    let n = 0;
    for (const p of await loadPairs('p.adapt_done_at IS NULL OR p.ref_paid_at IS NULL')) {
      if (!p.adapt_done_at && p.minutes >= s.adHours * 60) {
        const lock = await db.query(`UPDATE erp_pairs SET adapt_done_at = now() WHERE id = $1 AND adapt_done_at IS NULL RETURNING id`, [p.id]);
        if (lock.rowCount) {
          const h = await bonus(p.newbie_id, s.adHoursPay, `ERP · Адаптация: ${s.adHours} ч в эфире`);
          const f = p.adapt_ftd >= s.adFtd ? await bonus(p.newbie_id, s.adFtdPay, `ERP · Адаптация: ${p.adapt_ftd} FTD (план ${s.adFtd})`) : null;
          await db.query('UPDATE erp_pairs SET ad_hours_adj = $2, ad_ftd_adj = $3 WHERE id = $1', [p.id, h, f]);
          n++;
        }
      }
      if (!p.ref_paid_at && p.minutes >= s.refHours * 60 && p.ftd >= s.refFtd) {
        const lock = await db.query(`UPDATE erp_pairs SET ref_paid_at = now() WHERE id = $1 AND ref_paid_at IS NULL RETURNING id`, [p.id]);
        if (lock.rowCount) {
          const a = await bonus(p.referrer_id, s.refPay, `ERP: за ${p.newbie_name} — ${s.refHours} ч и ${s.refFtd} FTD выполнены`);
          await db.query('UPDATE erp_pairs SET ref_adj = $2 WHERE id = $1', [p.id, a]);
          n++;
        }
      }
    }
    return n;
  } finally {
    busy = false;
  }
}

/** Адаптация сотрудника для его дашборда (null — не новичок или адаптация пройдена) */
export async function erpMine(staffId: number) {
  const p = (await loadPairs('p.newbie_id = $1 AND p.adapt_done_at IS NULL', [staffId]))[0];
  if (!p) return null;
  const s = await erpSettings();
  return { minutes: p.minutes, ftd: p.adapt_ftd, hours: s.adHours, hoursPay: s.adHoursPay, ftdNeed: s.adFtd, ftdPay: s.adFtdPay, since: p.start_d };
}

const pub = (p: Pair) => ({
  id: p.id, referrer: { id: p.referrer_id, name: p.referrer_name }, newbie: { id: p.newbie_id, name: p.newbie_name }, since: p.start_d,
  minutes: p.minutes, ftd: p.ftd, adaptFtd: p.adapt_ftd, adaptDone: !!p.adapt_done_at, adHoursAmt: p.ad_hours_amt, adFtdAmt: p.ad_ftd_amt,
  refPaid: !!p.ref_paid_at, refAmt: p.ref_amt, refPaidAt: p.ref_paid_at,
});

export async function erpRoutes(app: FastifyInstance, need: (...roles: Role[]) => any): Promise<void> {
  const reviewer = need('admin', 'teamlead');
  const admin = need('admin');
  const lead = (req: FastifyRequest) => (req.staff!.role === 'teamlead' ? req.staff!.id : null);
  // Список: админ — все пары, тимлидер — новички своей команды. staff — для выбора при добавлении
  app.get('/erp', { preHandler: reviewer }, async (req) => {
    await erpTick().catch(() => 0);
    const L = lead(req);
    const pairs = await loadPairs(L ? 'n.parent_id = $1' : 'TRUE', L ? [L] : []);
    const staff = (await db.query(
      `SELECT id, name, role, parent_id, EXISTS (SELECT 1 FROM erp_pairs p WHERE p.newbie_id = s.id) AS in_erp
         FROM staff s WHERE s.active AND s.deleted_at IS NULL ORDER BY name`,
    )).rows;
    return { settings: await erpSettings(), pairs: pairs.map(pub), staff, canEdit: !L };
  });
  app.put('/erp/settings', { preHandler: admin }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = await erpSettings();
    const next = { ...cur };
    for (const k of Object.keys(ERP_DEFAULT) as (keyof ErpSettings)[]) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!Number.isFinite(v) || v < 0 || v > 100000) return reply.code(400).send({ error: 'Проверьте числа: от 0 и больше' });
      next[k] = v;
    }
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('erp_settings', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(next)]);
    return next;
  });
  // Добавить пару: тимлидер — только новичка из своей команды
  app.post('/erp/pairs', { preHandler: reviewer }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ref = Number(b.referrer_id), nb = Number(b.newbie_id);
    if (!ref || !nb || ref === nb) return reply.code(400).send({ error: 'Выберите, кто пригласил и кого пригласили (разные сотрудники)' });
    const L = lead(req);
    const ok = (await db.query(`SELECT 1 FROM staff WHERE id = $1 AND active AND deleted_at IS NULL AND ($2::int IS NULL OR parent_id = $2)`, [nb, L])).rowCount;
    if (!ok) return reply.code(404).send({ error: L ? 'Новый сотрудник должен быть в вашей команде' : 'Сотрудник не найден' });
    if (!(await db.query(`SELECT 1 FROM staff WHERE id = $1 AND deleted_at IS NULL`, [ref])).rowCount) return reply.code(404).send({ error: 'Пригласивший не найден' });
    // С какой даты считать часы и FTD новичка (по Киеву, с 00:00): по умолчанию — сейчас; можно его первый день (не позже сегодня)
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.start_date ?? '')) ? String(b.start_date) : null;
    const today = (await db.query(`SELECT to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d`)).rows[0].d as string;
    if (date && date > today) return reply.code(400).send({ error: 'Дата начала не может быть позже сегодняшней' });
    const r = await db.query(
      `INSERT INTO erp_pairs (referrer_id, newbie_id, created_by, start_at)
       VALUES ($1,$2,$3, CASE WHEN $4::date IS NULL OR $4::date = (now() AT TIME ZONE '${TZ}')::date THEN now() ELSE ($4::date)::timestamp AT TIME ZONE '${TZ}' END)
       ON CONFLICT (newbie_id) DO NOTHING RETURNING id`,
      [ref, nb, req.staff!.id, date],
    );
    if (!r.rowCount) return reply.code(409).send({ error: 'Этот сотрудник уже в программе' });
    return { ok: true };
  });
  // Убрать пару (начисленные бонусы остаются — их можно удалить в «Бонусах и штрафах»)
  app.delete<{ Params: { id: string } }>('/erp/pairs/:id', { preHandler: reviewer }, async (req, reply) => {
    const L = lead(req);
    const r = await db.query(
      `DELETE FROM erp_pairs p USING staff n WHERE p.id = $1 AND n.id = p.newbie_id AND ($2::int IS NULL OR n.parent_id = $2) RETURNING p.id`,
      [Number(req.params.id), L],
    );
    if (!r.rowCount) return reply.code(404).send({ error: 'Запись не найдена' });
    return { ok: true };
  });
}
