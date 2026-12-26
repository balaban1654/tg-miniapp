import { db } from './db.js';
import { buildKeyboard, deliver, loadTarget, pickText, renderText, type Button } from './push.js';
import { markLeadBlocked } from './leadblock.js';
import { leadLog } from './leadlog.js';
import { getMinDeposit, TOL } from './connect.js';

/** Подключился по акции (внёс меньше полной суммы) — доступ на 1 месяц. За WARN_DAYS дня до конца бот напоминает,
 *  в срок доступ закрывается. Когда депозиты в сумме дошли до полной суммы (порог «Подключения», $50) — доступ без срока, сам.
 *  leads.access_until — до какого числа (NULL — без срока), access_ended_at — закрыт по сроку и ещё не продлён */
const TERM = '1 month';
const WARN_DAYS = 3;
/** Клиентам пишем и закрываем доступ только днём по Киеву */
const HOUR_FROM = 10, HOUR_TO = 21;

const usd = (n: number) => '$' + String(Math.round(n * 100) / 100).replace('.', ',');
const day = (d: Date) => new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Kyiv' }).format(d);
const CLIENT = `d.removed_at IS NULL AND d.banned_at IS NULL AND coalesce(d.lead_role, 'lead') IN ('lead','test') AND NOT (coalesce(d.is_tester, FALSE) AND d.lead_role <> 'test')`;

/** Внесено по основному Pocket ID */
async function deposited(tgId: number | string): Promise<number> {
  return Number((await db.query(`SELECT coalesce(sum(amount), 0) AS s FROM events WHERE tg_id = $1 AND type IN ('ftd','dep') AND pocket IS NOT DISTINCT FROM (SELECT trader_id FROM leads WHERE tg_id = $1)`, [tgId])).rows[0].s);
}

async function send(tgId: number | string, ru: string, en: string, buttons: Button[]): Promise<boolean> {
  const t = await loadTarget(tgId);
  if (!t) return false;
  const res = await deliver(String(tgId), renderText(pickText(ru, en, t.lang), t), buildKeyboard(buttons, t));
  if (!res.ok && res.blocked) await markLeadBlocked(tgId);
  return res.ok;
}
const TOP_UP: Button[] = [{ label: 'Пополнить счёт', label_en: 'Top up', type: 'url', url: 'https://pocketoption.com/', style: 'success' }, { label: 'Открыть приложение', label_en: 'Open the app', type: 'miniapp' }];
const OPEN: Button[] = [{ label: 'Открыть приложение', label_en: 'Open the app', type: 'miniapp', style: 'success' }];

/** Акция сработала: внесено меньше полной суммы — доступ на месяц, иначе без срока.
 *  Сумма неизвестна (партнёрка прислала FTD без суммы) — проверить нечем, срок не ставим */
export async function startPromoTerm(tgId: number | string, total: number): Promise<void> {
  if (!(total > 0) || total >= (await getMinDeposit()) * TOL) return;
  const r = await db.query(
    `UPDATE leads SET access_until = now() + $2::interval, access_warned_at = NULL, access_ended_at = NULL WHERE tg_id = $1 RETURNING access_until`, [tgId, TERM]);
  if (r.rowCount) await leadLog(tgId, 'access', `Доступ по акции на 1 месяц — до ${day(r.rows[0].access_until)} (внесено ${usd(total)})`);
}

/** Пришёл депозит у лида с доступом по акции (или уже закрытым по сроку): набралась полная сумма — доступ без срока */
export async function settlePromoTerm(tgId: number | string): Promise<boolean> {
  const L = (await db.query('SELECT access_until, access_ended_at FROM leads WHERE tg_id = $1', [tgId])).rows[0];
  if (!L || (!L.access_until && !L.access_ended_at)) return false;
  const tot = await deposited(tgId);
  if (tot < (await getMinDeposit()) * TOL) return false;
  const r = await db.query(
    `UPDATE leads SET access = (removed_at IS NULL), access_until = NULL, access_warned_at = NULL, access_ended_at = NULL
      WHERE tg_id = $1 AND (access_until IS NOT NULL OR access_ended_at IS NOT NULL) RETURNING banned_at, bot_blocked, removed_at`, [tgId]);
  if (!r.rowCount) return false;
  await leadLog(tgId, 'access', `Внесено всего ${usd(tot)} — доступ ${L.access_ended_at ? 'снова открыт' : 'продлён'}, теперь без срока`);
  const x = r.rows[0];
  if (!x.banned_at && !x.bot_blocked && !x.removed_at) {
    void send(tgId, '✅ Пополнение получено. Доступ к Hunter AI открыт без ограничения по времени.', '✅ Top-up received. Your Hunter AI access is now open with no time limit.', OPEN).catch(() => {});
  }
  return true;
}

let running = false;
/** Напоминания за 3 дня и закрытие доступа в срок. force — для проверки, без ограничения по часам */
export async function promoTermTick(force = false): Promise<{ warned: number; closed: number }> {
  const out = { warned: 0, closed: 0 };
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Kyiv' }).format(new Date()));
  if (running || (!force && (h < HOUR_FROM || h >= HOUR_TO))) return out;
  running = true;
  try {
    const base = await getMinDeposit();
    const rows = (await db.query(
      `SELECT d.tg_id, d.access_until, d.access_warned_at, d.bot_started, d.bot_blocked, (d.access_until <= now()) AS due
         FROM leads d WHERE d.access AND d.access_until IS NOT NULL AND ${CLIENT}
          AND (d.access_until <= now() OR (d.access_warned_at IS NULL AND d.access_until <= now() + ($1 || ' days')::interval))
        ORDER BY d.access_until LIMIT 300`, [String(WARN_DAYS)])).rows;
    for (const d of rows) {
      try {
        // Полная сумма уже набрана (например, порог снизили): срок снимаем, ничего не закрываем
        if (await settlePromoTerm(d.tg_id)) continue;
        const tot = await deposited(d.tg_id), left = usd(Math.max(1, base - tot));
        const can = d.bot_started && !d.bot_blocked;
        if (d.due) {
          // Условие в самом UPDATE: если депозит пришёл в эту же секунду, доступ не закроется
          const u = await db.query(`UPDATE leads SET access = FALSE, access_until = NULL, access_ended_at = now() WHERE tg_id = $1 AND access_until <= now()`, [d.tg_id]);
          if (!u.rowCount) continue;
          out.closed++;
          await leadLog(d.tg_id, 'access', `Месяц доступа по акции закончился — доступ закрыт (внесено ${usd(tot)} из ${usd(base)})`);
          if (can) await send(d.tg_id,
            `⌛️ Месяц доступа по акции закончился.\n\nХотите пользоваться Hunter AI дальше? Пополните счёт Pocket Option до **${usd(base)}** в сумме: вы внесли ${usd(tot)}, осталось **${left}**. Доступ откроется автоматически.`,
            `⌛️ Your one-month promo access has ended.\n\nWant to keep using Hunter AI? Bring your total Pocket Option deposits to **${usd(base)}**: you have deposited ${usd(tot)}, **${left}** to go. Access will unlock automatically.`, TOP_UP);
        } else {
          const u = await db.query(`UPDATE leads SET access_warned_at = now() WHERE tg_id = $1 AND access_warned_at IS NULL AND access_until IS NOT NULL`, [d.tg_id]);
          if (!u.rowCount || !can) continue;
          const until = day(new Date(d.access_until));
          if (await send(d.tg_id,
            `⏳ Ваш доступ к Hunter AI по акции действует до **${until}**.\n\nХотите пользоваться дальше? Пополните счёт Pocket Option до **${usd(base)}** в сумме: вы внесли ${usd(tot)}, осталось **${left}**. Доступ продлится автоматически, уже без срока.`,
            `⏳ Your Hunter AI promo access is valid until **${until}**.\n\nWant to keep using it? Bring your total Pocket Option deposits to **${usd(base)}**: you have deposited ${usd(tot)}, **${left}** to go. Access will be extended automatically, with no time limit.`, TOP_UP)) {
            out.warned++;
            await leadLog(d.tg_id, 'access', `Напомнили: доступ по акции до ${until}, до полной суммы осталось ${left}`);
          }
        }
      } catch (e) {
        console.error('Доступ по акции: сбой у лида', d.tg_id, e);
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  } finally { running = false; }
  return out;
}
