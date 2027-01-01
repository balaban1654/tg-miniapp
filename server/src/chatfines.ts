import { db } from './db.js';

/**
 * Автоштрафы по чатам поддержки (правило владельца). Отвечает только владелец-стример, его тимлидер или админ.
 *  - Клиент написал, и за 1 час никто из команды не ответил — штраф $10 владельцу лида (стримеру).
 *  - Стример ответил и 30 минут не закрыл чат (клиент больше не писал) — штраф $5 этому стримеру.
 * Один штраф на один случай: случай — первое неотвеченное сообщение клиента / последний ответ стримера (chat_fines, уникально по сообщению).
 * Время с 02:00 до 11:00 по Киеву не считается (тихие часы); для «нет ответа» не считается и время, пока владелец в эфире (отсчёт с конца эфира). Считаются только сообщения после включения правила (метка chat_fines_from). Причина коротко в комментарии, стример её видит.
 */
export const CHAT_FINE_NOREPLY = 10;
export const CHAT_FINE_NOCLOSE = 5;
const TZ = 'Europe/Kyiv';
// Тихие часы по Киеву: с 02:00 до 11:00 время не считается (ночью не штрафуем, отсчёт продолжается с 11:00)
const QUIET_FROM = 2, QUIET_TO = 11;
const kyivHour = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
/** Сколько минут между a и b приходится не на тихие часы и не на промежутки skip (эфиры стримера) */
export function activeMinutes(a: Date, b: Date, skip: { from: number; to: number }[] = []): number {
  let n = 0;
  const end = Math.min(b.getTime(), a.getTime() + 7 * 86400_000);
  for (let t = a.getTime(); t < end; t += 60_000) {
    if (skip.some((x) => t >= x.from && t < x.to)) continue;
    const h = Number(kyivHour.format(new Date(t)));
    if (h < QUIET_FROM || h >= QUIET_TO) n++;
  }
  return n;
}
/** Эфиры владельца с момента сообщения: пока стример в эфире, час на ответ не идёт (отсчёт — с конца эфира) */
async function liveSpans(staffId: number, from: Date): Promise<{ from: number; to: number }[]> {
  return ((await db.query(
    `SELECT started_at, coalesce(ended_at, now()) AS ended_at FROM shift_reports
      WHERE staff_id = $1 AND NOT team AND started_at < now() AND coalesce(ended_at, now()) > $2`,
    [staffId, from],
  )).rows as { started_at: Date; ended_at: Date }[]).map((r) => ({ from: new Date(r.started_at).getTime(), to: new Date(r.ended_at).getTime() }));
}

let running = false;
export async function chatFinesTick(): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS chat_fines (
      id SERIAL PRIMARY KEY, kind TEXT NOT NULL, msg_id BIGINT NOT NULL, tg_id BIGINT NOT NULL, staff_id INT NOT NULL,
      adjustment_id INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (kind, msg_id))`);
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('chat_fines_from', now()::text) ON CONFLICT (key) DO NOTHING`);
    const from = (await db.query(`SELECT value FROM app_settings WHERE key = 'chat_fines_from'`)).rows[0].value as string;
    const who = `coalesce('@' || d.username, nullif(d.first_name, ''), d.tg_id::text)`;
    // 1) Нет ответа час: первое сообщение клиента после последнего ответа команды (сообщение сотрудника, не автоматическое)
    const noReply = (await db.query(
      `SELECT d.tg_id, d.owner_id, ${who} AS who, f.id AS msg_id, greatest(f.created_at, coalesce(d.chat_open_from, '-infinity'), coalesce(d.owner_since, '-infinity')) AS at
         FROM leads d JOIN staff s ON s.id = d.owner_id AND s.role = 'streamer'
         JOIN LATERAL (SELECT m.id, m.created_at FROM messages m
                        WHERE m.tg_id = d.tg_id AND m.direction = 'in' AND m.created_at >= $1::timestamptz
                          AND m.created_at > coalesce(d.chat_closed_last, '-infinity')
                          AND m.id > coalesce((SELECT max(o.id) FROM messages o WHERE o.tg_id = d.tg_id AND o.direction = 'out' AND o.staff_id IS NOT NULL), 0)
                        ORDER BY m.id LIMIT 1) f ON TRUE
        WHERE d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead' AND NOT d.ban_full AND d.status <> 'churned'
          -- чат открыт и сообщение в нём видно стримеру (в закрытый чат клиент пишет — бот спрашивает «нужна поддержка?», штрафа нет)
          AND (d.chat_closed_at IS NULL OR f.created_at > d.chat_closed_at)
          AND greatest(f.created_at, coalesce(d.chat_open_from, '-infinity'), coalesce(d.owner_since, '-infinity')) < now() - interval '1 hour'`,
      [from],
    )).rows as { tg_id: number; owner_id: number; who: string; msg_id: number; at: Date }[];
    // 2) Не закрыл чат 30 минут: последнее сообщение — ответ владельца, чат после него не закрыт
    const noClose = (await db.query(
      `SELECT d.tg_id, d.owner_id, ${who} AS who, l.id AS msg_id, l.created_at AS at
         FROM leads d JOIN staff s ON s.id = d.owner_id AND s.role = 'streamer'
         JOIN LATERAL (SELECT m.id, m.created_at, m.direction, m.staff_id FROM messages m WHERE m.tg_id = d.tg_id ORDER BY m.id DESC LIMIT 1) l ON TRUE
        WHERE d.removed_at IS NULL AND coalesce(d.lead_role, 'lead') = 'lead'
          AND l.direction = 'out' AND l.staff_id = d.owner_id AND l.created_at >= $1::timestamptz
          AND l.created_at < now() - interval '30 minutes' AND (d.chat_closed_at IS NULL OR d.chat_closed_at < l.created_at)
          AND (d.chat_closed_last IS NULL OR d.chat_closed_last < l.created_at)`,
      [from],
    )).rows as { tg_id: number; owner_id: number; who: string; msg_id: number; at: Date }[];
    let n = 0;
    const fine = async (kind: string, r: { tg_id: number; owner_id: number; who: string; msg_id: number; at: Date }, amount: number, why: string) => {
      const ins = await db.query(`INSERT INTO chat_fines (kind, msg_id, tg_id, staff_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [kind, r.msg_id, r.tg_id, r.owner_id]);
      if (!ins.rowCount) return;
      const t = (await db.query(`SELECT to_char($1::timestamptz AT TIME ZONE '${TZ}', 'DD.MM HH24:MI') AS t, to_char(now() AT TIME ZONE '${TZ}', 'YYYY-MM') AS p`, [r.at])).rows[0];
      const adj = await db.query(
        `INSERT INTO staff_adjustments (staff_id, period, kind, amount, comment, visible) VALUES ($1,$2,'penalty',$3,$4,TRUE) RETURNING id`,
        [r.owner_id, t.p, amount, `Чат ${r.who}: ${why} (${t.t})`],
      );
      await db.query('UPDATE chat_fines SET adjustment_id = $2 WHERE id = $1', [ins.rows[0].id, adj.rows[0].id]);
      n++;
    };
    const now = new Date();
    for (const r of noReply) if (activeMinutes(new Date(r.at), now, await liveSpans(r.owner_id, new Date(r.at))) >= 60) await fine('noreply', r, CHAT_FINE_NOREPLY, 'нет ответа клиенту больше 1 часа');
    for (const r of noClose) if (activeMinutes(new Date(r.at), now) >= 30) await fine('noclose', r, CHAT_FINE_NOCLOSE, 'чат не закрыт 30 минут после ответа');
    return n;
  } finally {
    running = false;
  }
}

/** Проверка уже начисленных штрафов по чатам (в лог деплоя, строки «Штраф чат»): какие похожи на ошибочные по старой логике.
 *  «не закрыл» — после ответа стримера чат был закрыт (журнал лида), но кнопка «Поддержка» в Mini App сбросила закрытие;
 *  «нет ответа» — клиент писал в уже закрытый чат (закрытие после последнего ответа команды и до сообщения клиента). */
export async function chatFinesAudit(): Promise<{ id: number; staff: string; amount: number; comment: string; kind: string }[]> {
  const rows = (await db.query(
    `SELECT a.id, st.name AS staff, a.amount::float AS amount, a.comment, f.kind
       FROM chat_fines f JOIN staff_adjustments a ON a.id = f.adjustment_id JOIN staff st ON st.id = f.staff_id
       JOIN messages m ON m.id = f.msg_id
      WHERE NOT EXISTS (SELECT 1 FROM kpi_closed k WHERE k.staff_id = a.staff_id AND k.period = a.period)
        AND (
          (f.kind = 'noclose' AND EXISTS (SELECT 1 FROM lead_log l WHERE l.tg_id = f.tg_id AND l.kind = 'chat' AND l.text LIKE '%закрыл чат'
                                           AND l.created_at > m.created_at AND l.created_at < f.created_at))
          OR
          (f.kind = 'noreply' AND EXISTS (SELECT 1 FROM lead_log l WHERE l.tg_id = f.tg_id AND l.kind = 'chat' AND l.text LIKE '%закрыл чат'
                                           AND l.created_at < m.created_at
                                           AND l.created_at > coalesce((SELECT max(o.created_at) FROM messages o WHERE o.tg_id = f.tg_id AND o.direction = 'out' AND o.staff_id IS NOT NULL AND o.id < m.id), '-infinity')))
        )
      ORDER BY a.id`,
  )).rows;
  return rows as { id: number; staff: string; amount: number; comment: string; kind: string }[];
}
