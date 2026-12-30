import { sendErpPostOnce, sendAdaptPostOnce, sendWeekMonthPostOnce, sendLizaBdayOnce } from './bot.js';
import { erpTick } from './erp.js';
import { proxyExpiryTick } from './ttacc.js';
import { promoTermTick } from './promoaccess.js';
import { sendChatRulesOnce } from './chat.js';
import { chatFinesTick, chatFinesAudit } from './chatfines.js';
import { moveContestBonusesToNov, shortTol90, logActionFtd, logIndPlans } from './accounting.js';
import { setPlanReportApp, startPlanReport } from './planReport.js';
import { startBlockCheck } from './leadblock.js';
import { monoHookRoutes, startMonoWorker } from './mono.js';
import { fraudBackfill } from './fraud.js';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { db, ipHash } from './db.js';
import { bot, setupBotProfile } from './bot.js';
import cookie from '@fastify/cookie';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { migrate } from './migrate.js';
import { ensureAdmin } from './auth.js';
import { officeRoutes } from './office.js';
import { autoCloseMonth, autoPurgeShots } from './accounting.js';
import { postbackRoutes } from './postback.js';
import { appRoutes } from './app.js';
import { purgeBroadcastPhotos, seedDefaultRules, startScheduler } from './push.js';
import { seedTemplates } from './templates.js';
import { seedReplies } from './replies.js';
import { applyFill } from './i18nFill.js';
import { syncRefRewardsAll } from './referral.js';
import { fixLeadStatusesOnce } from './postback.js';
import { parseClick } from './clicks.js';
import { widgetRoutes } from './widget.js';
import { RESERVED_SLUGS, SITE_URL } from './reserved.js';

const app = Fastify({ logger: true, trustProxy: true });
// Случайная необработанная ошибка в фоне не должна ронять весь сервер (иначе nginx отдаёт 502, пока контейнер перезапускается)
process.on('unhandledRejection', (e) => app.log.error(e, 'Необработанная ошибка (promise)'));
process.on('uncaughtException', (e) => app.log.error(e, 'Необработанная ошибка'));
await app.register(cookie);

await migrate();
await moveContestBonusesToNov().catch((e) => console.error('Перенос бонусов конкурса:', e));
await shortTol90().catch((e) => console.error('Норма дня 1 ч 30 мин:', e));
await ensureAdmin();
await seedDefaultRules();
await seedTemplates();
await seedReplies();
await applyFill().catch((e) => console.warn('i18n-fill:', e));
await syncRefRewardsAll().catch((e) => console.warn('ref sync:', e));
// Разовое исправление статусов лидов (доступ за комиссию без нужной суммы, «Активный» без додепа с суммой)
await fixLeadStatusesOnce().then(async (r) => {
  if (!r || (!r.downgraded.length && !r.toFtd.length)) return;
  console.log('Исправлены статусы лидов:', JSON.stringify(r));
  const chat = process.env.ALERT_TG_CHAT_ID || process.env.BACKUP_TG_CHAT_ID;
  if (!chat || !process.env.BOT_TOKEN) return;
  const text = '🛠 Hunter: исправлены статусы лидов после ошибки в правилах.\n' +
    (r.downgraded.length ? `\nДоступ закрыт, статус «Регистрация» (внесли меньше нужной суммы): ${r.downgraded.length}\n` + r.downgraded.slice(0, 40).join('\n') + '\n' : '') +
    (r.toFtd.length ? `\n«Активный» → «FTD» (додепа с суммой не было): ${r.toFtd.length}\n` + r.toFtd.slice(0, 40).join('\n') : '');
  await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000) }) }).catch(() => {});
}).catch((e) => console.warn('fix statuses:', e));
await fraudBackfill().catch((e) => console.error('Проверка фрода при запуске не удалась', e));

// Интерфейс Hunter Office и его API
const officeHtml = readFileSync(resolve(process.cwd(), 'public/office.html'), 'utf8');
app.get('/crm', async (_req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(officeHtml));
// Облегчённый Office для старых устройств (iPad на iOS 9): прибыль, комиссия, зарплаты, расходы и показатели, только просмотр
const liteHtml = readFileSync(resolve(process.cwd(), 'public/lite.html'), 'utf8');
// Виджет для Pocket Option. Шаг 1: проверочный файл. Скрипт на странице платформы загружает его разными способами,
// по результату решаем, хватит ли расширения «User JavaScript and CSS» или нужен Tampermonkey
await widgetRoutes(app);
app.get('/widget/ping.js', async (_req, reply) =>
  reply.type('application/javascript; charset=utf-8').header('Access-Control-Allow-Origin', '*').header('Cache-Control', 'no-store')
    .send("window.__hunterPing = (window.__hunterPing || 0) + 1;"));
app.get('/lite', async (_req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(liteHtml));
// Установка Office как приложения (PWA): манифест и сервис-воркер
const manifest = JSON.stringify({
  name: 'Hunter Office',
  short_name: 'Office',
  description: 'Кабинет команды Hunter AI',
  lang: 'ru',
  id: '/crm',
  start_url: '/crm',
  scope: '/crm',
  display: 'standalone',
  orientation: 'any',
  background_color: '#0b0614',
  theme_color: '#0d0817',
  icons: [
    { src: '/img/office-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/img/office-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
  ],
});
app.get('/office.webmanifest', async (_req, reply) => reply.type('application/manifest+json; charset=utf-8').header('Cache-Control', 'public, max-age=3600').send(manifest));
const swJs = readFileSync(resolve(process.cwd(), 'public/office-sw.js'), 'utf8');
app.get('/office-sw.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').header('Cache-Control', 'no-cache').send(swJs));
await app.register(officeRoutes, { prefix: '/api/office' });
await app.register(postbackRoutes);
await app.register(monoHookRoutes);

// Шрифт Montserrat отдаём со своего сервера, чтобы он не зависел от Google
const fontsDir = resolve(process.cwd(), 'public/fonts');
const fonts = new Map(readdirSync(fontsDir).filter((f) => f.endsWith('.woff2')).map((f) => [f, readFileSync(resolve(fontsDir, f))]));
app.get<{ Params: { name: string } }>('/fonts/:name', async (req, reply) => {
  const f = fonts.get(req.params.name);
  if (!f) return reply.code(404).send('Не найдено');
  return reply.type('font/woff2').header('Cache-Control', 'public, max-age=31536000, immutable').send(f);
});

// Картинки сайта (логотип), только из белого списка
const imgDir = resolve(process.cwd(), 'public/img');
const imgs = new Map(readdirSync(imgDir).map((f) => [f, readFileSync(resolve(imgDir, f))]));
app.get<{ Params: { name: string } }>('/img/:name', async (req, reply) => {
  const f = imgs.get(req.params.name);
  if (!f) return reply.code(404).send('Не найдено');
  return reply.type(req.params.name.endsWith('.png') ? 'image/png' : 'image/webp').header('Cache-Control', 'public, max-age=86400').send(f);
});

// iOS при «На экран Домой» сам ищет иконку в корне сайта, если не нашёл ссылку на странице
for (const n of ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png']) {
  app.get(n, async (_req, reply) => reply.type('image/png').header('Cache-Control', 'public, max-age=86400').send(imgs.get('office-180.png')));
}

// Браузеры сами просят /favicon.ico на любой странице и на любом поддомене: отдаём ту же круглую иконку
app.get('/favicon.ico', async (_req, reply) => reply.type('image/png').header('Cache-Control', 'public, max-age=86400').send(imgs.get('favicon.png')));

// Заглушка для корня домена, пока основного сайта нет
const siteHtml = readFileSync(resolve(process.cwd(), 'public/site.html'), 'utf8').replaceAll('{{BOT}}', config.botUsername);
app.get('/site', async (_req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'public, max-age=60').send(siteHtml));
const termsHtml = readFileSync(resolve(process.cwd(), 'public/terms.html'), 'utf8');
app.get('/terms', async (_req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'public, max-age=300').send(termsHtml));

// Клиентский Mini App
// Словарь английского перевода встраивается прямо в страницу (без отдельного запроса)
const appHtml = readFileSync(resolve(process.cwd(), 'public/app.html'), 'utf8').replace('/*I18N_EN*/', () => readFileSync(resolve(process.cwd(), 'public/i18n-en.js'), 'utf8'));
app.get('/app', async (_req, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(appHtml));
await app.register(appRoutes, { prefix: '/api/app' });

app.get('/health', async () => {
  await db.query('SELECT 1');
  return { ok: true };
});

// Ссылки: hunterai.space/liza и hunterai.space/liza/<код>. Считаем клик и отправляем в бота с параметром.
// Прежние формы (/s/liza, /b/liza, go.hunterai.space) больше не работают. Неизвестный адрес ведёт на заглушку сайта
const ttOpenHtml = readFileSync(resolve(process.cwd(), 'public/tt-open.html'), 'utf8');
async function goLink(req: FastifyRequest, reply: FastifyReply, slug: string, token?: string) {
  if (/^(go|api|crm|app)\./i.test(req.hostname)) return reply.redirect(302, SITE_URL + '/');
  const key = token ? `${slug}/${token}` : slug;
  const link = (await db.query(`SELECT l.id, l.token, o.role AS owner_role FROM links l JOIN staff o ON o.id = l.owner_id WHERE l.slug = $1`, [key])).rows[0];
  if (!link) return reply.redirect(302, SITE_URL + '/');
  // Встроенный браузер TikTok: бот оттуда часто не открывается. Показываем подсказку «Откройте в браузере» (закрыть нельзя),
  // а в Safari / Chrome та же ссылка сразу ведёт в бота
  const ua = String(req.headers['user-agent'] ?? '');
  const inTikTok = /musical_ly|bytedancewebview|trill_|tiktok/i.test(ua);
  const ci = parseClick(req.headers);
  const ih = ci.device === 'Бот' ? null : ipHash(req.ip);
  // Клик считаем один раз: если этот же человек (тот же IP) только что видел подсказку в TikTok и открыл ссылку в браузере — второй раз не считаем
  const again = !inTikTok && ih
    ? ((await db.query(`SELECT 1 FROM link_clicks WHERE link_id = $1 AND ip_hash = $2 AND inapp = 'tiktok' AND at > now() - interval '30 minutes'`, [link.id, ih])).rowCount ?? 0) > 0
    : false;
  if (!again) {
    await db.query('UPDATE links SET clicks = clicks + 1 WHERE id = $1', [link.id]);
    // Журнал кликов для дашборда по периодам. Ошибка журнала не должна ломать переход
    void db.query('INSERT INTO link_clicks (link_id, country, city, device, os, browser, referrer, ip_hash, inapp) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [link.id, ci.country, ci.city, ci.device, ci.os, ci.browser, ci.referrer, ih, inTikTok ? 'tiktok' : null]).catch(() => {});
  }
  if (inTikTok) return reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(ttOpenHtml);
  const kind = link.owner_role === 'buyer' ? 'b' : 's';
  // Пробный режим ?app=1: ссылка сразу открывает Mini App (основное приложение бота), метка ссылки приходит в приложение
  const toApp = String((req.query as Record<string, unknown>)?.app ?? '') === '1';
  // В параметре старта у случайной ссылки её код: слэш Telegram не допускает
  return reply.redirect(302, `https://t.me/${config.botUsername}?${toApp ? 'startapp' : 'start'}=${kind}_${encodeURIComponent(link.token ?? slug)}`);
}

const SEG = '^[a-z0-9][a-z0-9_-]{1,39}$';
const TOK = '^[a-z0-9_-]{2,40}$';
app.get<{ Params: { a: string } }>(`/:a(${SEG})`, async (req, reply) => {
  if (RESERVED_SLUGS.has(req.params.a)) return reply.redirect(302, SITE_URL + '/');
  return goLink(req, reply, req.params.a);
});
app.get<{ Params: { a: string; b: string } }>(`/:a(${SEG})/:b(${TOK})`, async (req, reply) => {
  const { a, b } = req.params;
  if (RESERVED_SLUGS.has(a)) return reply.code(404).send({ error: 'Не найдено' });
  return goLink(req, reply, a, b);
});

await app.listen({ port: config.port, host: '0.0.0.0' });
// Автозакрытие прошлого месяца: проверяем каждые 10 минут, закрывает после 03:00 первого числа
const closeTick = () => void autoCloseMonth().then((p) => p && app.log.info(`Месяц ${p} закрыт автоматически`)).catch((e) => app.log.error(e, 'Ошибка автозакрытия месяца'));
setInterval(closeTick, 10 * 60_000);
// Каждый понедельник после 03:00 по Киеву: скриншоты проверенных отчётов о сменах за прошлые дни удаляются (см. autoPurgeShots)
const purgeTick = () => void autoPurgeShots().then((r) => r && r.n && app.log.info(`Удалены скриншоты отчётов за ${r.period}: ${r.n} шт., ${r.mb} МБ`)).catch((e) => app.log.error(e, 'Ошибка очистки скриншотов'));
setInterval(purgeTick, 30 * 60_000);
// Картинки разосланных рассылок удаляются из базы (см. purgeBroadcastPhotos)
const bcPhotoTick = () => void purgeBroadcastPhotos().then((r) => r.n && app.log.info(`Удалены картинки рассылок: ${r.n} шт., ${r.mb} МБ`)).catch((e) => app.log.error(e, 'Ошибка очистки картинок рассылок'));
setInterval(bcPhotoTick, 60 * 60_000);
setTimeout(bcPhotoTick, 30_000);
// Автоштрафы по чатам поддержки: нет ответа час — $10, не закрыл чат 30 минут после ответа — $5 (chatfines.ts)
const chatFineTick = () => void chatFinesTick().then((n) => n && app.log.info(`Штрафы по чатам: ${n}`)).catch((e) => app.log.error(e, 'Ошибка штрафов по чатам'));
setInterval(chatFineTick, 2 * 60_000);
setTimeout(chatFineTick, 45_000);
// ERP: конец адаптации новичка и бонус пригласившему (erp.ts)
const erpT = () => void erpTick().then((n) => n && app.log.info(`ERP: начислений ${n}`)).catch((e) => app.log.error(e, 'Ошибка ERP'));
setInterval(erpT, 5 * 60_000);
setTimeout(erpT, 60_000);
// Прокси: напоминание в ветку уведомлений, когда прокси заканчивается / закончился (ttacc.ts)
const proxyT = () => void proxyExpiryTick().then((n) => n && app.log.info(`Прокси-напоминания: ${n}`)).catch((e) => app.log.error(e, 'Ошибка проверки прокси'));
setInterval(proxyT, 30 * 60_000);
// Доступ по акции на месяц: напоминание за 3 дня и закрытие в срок
const promoT = () => void promoTermTick().then((r) => (r.warned || r.closed) && app.log.info(`Доступ по акции: напомнили ${r.warned}, закрыли ${r.closed}`)).catch((e) => app.log.error(e, 'Ошибка доступа по акции'));
setInterval(promoT, 10 * 60_000);
setTimeout(promoT, 60_000);
setTimeout(proxyT, 70_000);
setTimeout(() => void sendAdaptPostOnce().then(() => console.log('Пост ERP (адаптация): проверено/отправлено в «Важное»')).catch((e) => console.log('Пост ERP (адаптация) в «Важное»: не отправлено —', (e as { description?: string }).description ?? String(e))), 30_000);
setTimeout(() => void sendLizaBdayOnce().then((r) => console.log('Поздравление:', r)).catch((e) => console.error('Поздравление: не ушло —', e?.description ?? e?.message ?? e)), 15000);
setTimeout(() => void sendWeekMonthPostOnce().then(() => console.log('Пост «неделя и месяц»: проверено/отправлено в «Важное»')).catch((e) => console.log('Пост «неделя и месяц» в «Важное»: не отправлено —', (e as { description?: string }).description ?? String(e))), 35_000);
setTimeout(() => void logActionFtd().catch((e) => console.log('Бонус FTD по акции: ошибка —', String(e))), 20_000);
setTimeout(() => void logIndPlans().catch((e) => console.log('Бонус личный план: ошибка —', String(e))), 21_000);
setTimeout(() => void chatFinesAudit().then((r) => {
  console.log(`Штраф чат: похожих на ошибочные в открытых месяцах — ${r.length}`);
  for (const x of r) console.log(`Штраф чат: #${x.id} · ${x.staff} · $${x.amount} · ${x.comment}`);
}).catch((e) => console.log('Штраф чат: проверка не удалась —', String(e))), 22_000);
setTimeout(() => void sendErpPostOnce().then(() => console.log('Пост ERP: проверено/отправлено в «Важное»')).catch((e) => console.log('Пост ERP в «Важное»: не отправлено —', (e as { description?: string }).description ?? String(e))), 25_000);
setTimeout(() => void sendChatRulesOnce().then(() => console.log('Правила чатов: проверено/отправлено в ветку')).catch((e) => console.log('Правила чатов в ветку: не отправлено —', (e as { description?: string }).description ?? String(e))), 20_000);
setTimeout(purgeTick, 60_000);
setTimeout(closeTick, 30_000);
// monobank: фоновая загрузка счетов и операций (если админ сохранил токен)
startMonoWorker(app.log);
// Каждый день в 12:00 по Киеву: «План / факт» в общую группу (группа задаётся /plan_here)
setPlanReportApp(app);
startPlanReport(app.log);
// Раз в сутки проверяем всех лидов на блокировку бота (первая проверка через минуту после запуска, если её ещё не было)
if (process.env.DISABLE_BOT !== '1') startBlockCheck(app.log);
if (process.env.DISABLE_BOT !== '1') {
  startScheduler();
  void setupBotProfile();
  bot
    .start({ onStart: (me) => app.log.info(`Бот @${me.username} запущен`) })
    .catch((e) => app.log.error(e, 'Бот не запустился. Проверьте BOT_TOKEN'));
}


// Остановка при деплое: быстро закрываемся сами, а не ждём, пока Docker убьёт процесс через 10 секунд
let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  app.log.info(`${sig}: останавливаемся`);
  setTimeout(() => process.exit(0), 5000).unref();
  await Promise.allSettled([bot.isRunning() ? bot.stop() : Promise.resolve(), app.close()]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
