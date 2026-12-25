import { sendPlanReport, setPlanChat } from './planReport.js';
import { InlineKeyboard, InputFile } from 'grammy';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';
import { attachLead, db } from './db.js';
import { parseRefPayload } from './referral.js';
import { processLead } from './push.js';
import { recordIncoming, notifySupport } from './chat.js';
import { sendReply } from './replies.js';

import { bot } from './tg.js';
import { markLeadAlive, markLeadBlocked } from './leadblock.js';
export { bot };

const BANNED_TEXT = 'Ваш доступ к Hunter AI заблокирован. Если это ошибка, напишите сюда сообщение — поддержка ответит.';
const BANNED_TEXT_EN = 'Your access to Hunter AI is blocked. If this is a mistake, write a message here and support will reply.';
/** Язык клиента: null, пока он не выбрал */
async function leadLang(tgId: number): Promise<string | null> {
  return (await db.query('SELECT lang FROM leads WHERE tg_id = $1', [tgId])).rows[0]?.lang ?? null;
}
const banned = async (tgId: number) => ((await leadLang(tgId)) === 'en' ? BANNED_TEXT_EN : BANNED_TEXT);
// Выбор языка при первом /start. Дальше воронка, пуши и Mini App на выбранном языке
const LANG_ASK = '🌐 Выберите язык / Choose your language';
const langKeyboard = () => new InlineKeyboard().text('🇷🇺 Русский', 'lang:ru').text('🇬🇧 English', 'lang:en');
// Полная блокировка: бот не отвечает ни на что и не сохраняет сообщения (стоит первым, до всех обработчиков)
bot.use(async (ctx, next) => {
  const id = ctx.from?.id;
  if (id && ctx.chat?.type === 'private' && (await db.query('SELECT 1 FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL AND ban_full', [id])).rowCount) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
    return;
  }
  await next();
});
async function isBanned(tgId: number): Promise<boolean> {
  return ((await db.query('SELECT 1 FROM leads WHERE tg_id = $1 AND banned_at IS NOT NULL', [tgId])).rowCount ?? 0) > 0;
}

/** Из параметра /start вида "s_ivan" берём slug "ivan". */
export function parseStartPayload(payload: string): string | null {
  const m = /^[sb]_([a-zA-Z0-9_-]{1,64})$/.exec(payload.trim());
  return m ? m[1] : null;
}

/** /notify в ветке группы команды: уведомления о новых сообщениях в поддержку будут приходить сюда.
 *  Бот сам запоминает группу и ветку (номер ветки из ссылки легко перепутать с номером сообщения). Только админ группы */
bot.command('notify', async (ctx) => {
  if (ctx.chat.type === 'private') return ctx.reply('Отправьте /notify в нужной ветке группы команды.');
  const m = await ctx.getChatMember(ctx.from!.id).catch(() => null);
  if (!m || !['creator', 'administrator'].includes(m.status)) return ctx.reply('Назначить ветку для уведомлений может только админ группы.');
  const thread = ctx.msg.is_topic_message ? ctx.msg.message_thread_id ?? null : null;
  const save = (k: string, v: string) => db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, v]);
  await save('support_notify_chat', String(ctx.chat.id));
  await save('support_notify_thread', thread ? String(thread) : '');
  await save('support_notify_error', '');
  await ctx.reply('✅ Готово: уведомления о новых сообщениях в поддержку будут приходить сюда.');
});

/** /plan_here в общей группе: сюда каждый день в 12:00 по Киеву приходит «План / факт». Сразу шлём первый отчёт. Только админ группы */
bot.command('plan_here', async (ctx) => {
  if (ctx.chat.type === 'private') return ctx.reply('Отправьте /plan_here в общей группе: туда будет приходить «План / факт».');
  const m = await ctx.getChatMember(ctx.from!.id).catch(() => null);
  if (!m || !['creator', 'administrator'].includes(m.status)) return ctx.reply('Назначить группу для «План / факт» может только админ группы.');
  await setPlanChat(ctx.chat.id, ctx.msg.is_topic_message ? ctx.msg.message_thread_id ?? null : null);
  await ctx.reply('✅ Готово: «План / факт» будет приходить сюда каждый день в 12:00 по Киеву. Первый отчёт ниже.');
  const err = await sendPlanReport();
  if (err) await ctx.reply('Не удалось собрать отчёт: ' + err);
});

/** Узнать id чата: нужно один раз, чтобы указать группу для копий базы (BACKUP_TG_CHAT_ID). Работает и в группе. */
export const ERP_POST =
  '🤝 <b>ERP — реферальная программа для сотрудников</b>\n\n' +
    'Приводите в команду новых людей и получайте за это бонус 💜\n\n' +
    '<b>💰 Сколько получает тот, кто пригласил</b>\n' +
    '<b>$100</b>, когда новичок наберёт <b>30 часов в эфире</b> и сделает <b>10 FTD</b>.\n\n' +
    '<b>🎓 Адаптация новичка</b>\n' +
    'Первые <b>30 часов в эфире</b> новичок проходит адаптацию:\n' +
    '• отработал 30 часов → <b>$100</b>\n' +
    '• сделал за это время <b>5 FTD</b> → ещё <b>$100</b>\n' +
    '• FTD меньше 5 → только $100 за часы\n\n' +
    'Пока идёт адаптация, у новичка в Office вместо зарплаты показан <b>план адаптации</b>: часы и FTD. После 30 часов открывается обычный кабинет с зарплатой, дальше работа идёт по общим правилам.\n\n' +
    'Все бонусы начисляются <b>автоматически</b> в «Бонусы и штрафы» с подписью, за кого и за что.\n\n' +
    '———\n\n' +
    '👤 <b>Тимлидерам: как поставить новичка на адаптацию</b>\n' +
    '1. Office → <b>«Моя команда»</b> → вкладка <b>«ERP»</b>\n' +
    '2. Под условиями выберите <b>«Пригласил»</b> — кто привёл новичка\n' +
    '3. <b>«Новый сотрудник»</b> — сам новичок (он должен быть в вашей команде)\n' +
    '4. <b>«Считать с даты»</b> — его первый рабочий день (по умолчанию сегодня)\n' +
    '5. Нажмите <b>«+ Добавить»</b>\n\n' +
    'В списке видно, сколько часов и FTD уже набрал новичок, прошёл ли он адаптацию и начислен ли бонус пригласившему.';

/** Разово (просьба владельца): пост про ERP в ветку «Важное» — первая ветка группы команды (t.me/c/3388644445/1 → без номера ветки). Метка erp_post_1 — только если дошло */
export async function sendErpPostOnce(): Promise<void> {
  if (config.disableBot) return;
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = 'erp_post_1'`)).rowCount) return;
  await bot.api.sendMessage('-1003388644445', ERP_POST, { parse_mode: 'HTML' });
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('erp_post_1', now()::text) ON CONFLICT (key) DO NOTHING`);
}

export const ADAPT_POST =
  '🎓 <b>Адаптация новичка и оплата после неё</b>\n\n' +
  '<b>Адаптация — первые 30 ч в эфире:</b> 30 ч → <b>$100</b>, 5 FTD за это время → ещё <b>$100</b>. Ставка и лиды за это время не платятся.\n\n' +
  '<b>После адаптации — по общим правилам.</b> Часы и FTD адаптации засчитываются в план месяца:\n' +
  '• ставка <b>$500</b> — 66 ч и от <b>15 FTD</b>, <b>$300</b> — от <b>5 FTD</b>, меньше 5 — часы не оплачиваются;\n' +
  '• лид <b>$10</b> — от <b>20 FTD</b> (план), иначе <b>$5</b>;\n' +
  '• ставка платится за часы после адаптации, переработка сверх 66 ч не оплачивается.\n\n' +
  '<b>Пример:</b> адаптация 30 ч и 5 FTD → $200. Потом 40 ч и 12 FTD. За месяц 70 ч и 17 FTD → ставка $500 × 36/66 = $273, лиды 12 × $5 = $60. Итого <b>$533</b> + бонусы за FTD.';

/** Разово (просьба владельца): пост «Адаптация новичка и оплата после неё» в «Важное». Метка adapt_post_1 — только если дошло */
export async function sendAdaptPostOnce(): Promise<void> {
  if (config.disableBot) return;
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = 'adapt_post_1'`)).rowCount) return;
  await bot.api.sendMessage('-1003388644445', ADAPT_POST, { parse_mode: 'HTML' });
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('adapt_post_1', now()::text) ON CONFLICT (key) DO NOTHING`);
}

export const WEEK_MONTH_POST =
  '🏆 <b>Новые бонусы за FTD — неделя и месяц</b>\n\n' +
  'К дневному бонусу (4 FTD за день → <b>$50</b>) добавились ещё два:\n\n' +
  '📅 <b>Неделя:</b> 10 FTD с понедельника по воскресенье → <b>+$100</b>. Можно забирать каждую неделю.\n' +
  '🗓 <b>Месяц:</b> 30 FTD с 1-го по последнее число → <b>+$200</b>.\n\n' +
  'Как считается:\n' +
  '• засчитываются FTD от <b>$50</b>, как в дневном бонусе;\n' +
  '• сутки закрываются в <b>03:00 по Киеву</b>, поэтому ночной эфир после воскресенья идёт в эту неделю, а после последнего числа — в этот месяц;\n' +
  '• все бонусы складываются: за хорошую неделю можно получить и дневные, и недельный.\n\n' +
  'Работает с этой недели (с 21.12) и уже за декабрь. Всё видно в «Моей зарплате» в Hunter Office.';

/** Разово (владелец одобрил 23.12): пост про недельный и месячный бонус с картинкой KPI в «Важное». Метка week_month_post_1 — только если дошло */
export async function sendWeekMonthPostOnce(): Promise<void> {
  if (config.disableBot) return;
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = 'week_month_post_1'`)).rowCount) return;
  const img = readFileSync(resolve(process.cwd(), 'public/img/kpi-bonus-week-month.jpg'));
  await bot.api.sendPhoto('-1003388644445', new InputFile(img, 'kpi.jpg'), { caption: WEEK_MONTH_POST, parse_mode: 'HTML' });
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('week_month_post_1', now()::text) ON CONFLICT (key) DO NOTHING`);
}

const LIZA_BDAY_POST =
  '🎉 <b>Лиза @liz_trade, с днём рождения!</b> 🎂\n\n' +
  'Сегодня вся наша команда поздравляет тебя!\n\n' +
  'Четыре месяца назад ты пришла к нам, а кажется, что была с нами всегда. За это время ты прошла путь от первых шагов до человека, на которого можно положиться. Ты училась, пробовала, не сдавалась в сложные дни и с каждым месяцем становилась сильнее. Мы это видим и очень ценим 💜\n\n' +
  'Спасибо тебе, Лиза, за труд, за характер и за настроение, которое ты приносишь в команду. С тобой мы становимся лучше.\n\n' +
  'Желаем тебе крепкого здоровья, любви, вдохновения и людей рядом, с которыми тепло. Пусть эфиры будут живыми, результаты растут, а мечты сбываются быстрее, чем ты успеваешь их загадать ✨\n\n' +
  'А от компании подарок: <b>бонус $100 к зарплате</b> 🎁 Потрать его на то, что порадует именно тебя!\n\n' +
  'С днём рождения! Мы тобой гордимся 🥳\n<i>Твоя команда Hunter Team</i>';

/** Разово (владелец одобрил 25.12): поздравление Лизы в общий чат, ветка t.me/c/3388644445/9289. Метка liza_bday_1 — только если дошло */
export async function sendLizaBdayOnce(): Promise<string> {
  if (config.disableBot) return 'бот выключен';
  if ((await db.query(`SELECT 1 FROM app_settings WHERE key = 'liza_bday_1'`)).rowCount) return 'уже отправлено';
  const m = await bot.api.sendMessage('-1003388644445', LIZA_BDAY_POST, { parse_mode: 'HTML', message_thread_id: 9289 });
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('liza_bday_1', now()::text) ON CONFLICT (key) DO NOTHING`);
  return `отправлено, сообщение ${m.message_id}, ветка ${m.message_thread_id ?? 'без ветки'}`;
}

/** /erp_post в нужной ветке группы (например, «Важное»): бот публикует туда пост про ERP и убирает саму команду. Только админ группы */
bot.command('erp_post', async (ctx) => {
  if (ctx.chat.type === 'private') return ctx.reply('Отправьте /erp_post в нужной ветке группы команды.');
  const m = await ctx.getChatMember(ctx.from!.id).catch(() => null);
  if (!m || !['creator', 'administrator'].includes(m.status)) return ctx.reply('Опубликовать пост может только админ группы.');
  const thread = ctx.msg.is_topic_message ? ctx.msg.message_thread_id : undefined;
  const text = ERP_POST;
  await ctx.api.sendMessage(ctx.chat.id, text, { parse_mode: 'HTML', ...(thread ? { message_thread_id: thread } : {}) });
  await ctx.deleteMessage().catch(() => {});
});
bot.command('chatid', async (ctx) => {
  await ctx.reply(`ID этого чата: ${ctx.chat.id}`);
});

bot.command('start', async (ctx) => {
  const from = ctx.from;
  if (!from) return;
  const payload = (ctx.match ?? '').trim();
  const slug = parseStartPayload(payload);
  // Новый лид с кнопки «Открыть бота» на сайте (?start=site): метка «site» вместо органики и свои настройки владельца
  const { lead } = await attachLead(from.id, from.username, from.first_name, slug, payload === 'site' ? 'site' : null, parseRefPayload(payload));

  // Заблокированный лид: воронки нет, только сообщение (написать в поддержку он может)
  if (await isBanned(from.id) && payload !== 'support') {
    await ctx.reply(await banned(from.id));
    return;
  }
  // Нажал «Старт»: теперь у него есть кнопка меню с Mini App
  void giveMenu(from.id);
  // Кнопка «Поддержка» в Mini App ведёт сюда
  if (payload === 'support') {
    // Клиент сам нажал «Поддержка»: чат откроется его следующим сообщением (без вопроса «нужна поддержка?»).
    // Сам по себе чат не открываем: иначе закрытый чат с последним ответом стримера снова всплывал в Office и шёл штраф «не закрыл»
    await db.query('UPDATE leads SET support_pass_at = now(), support_ask_at = NULL WHERE tg_id = $1', [from.id]);
    await sendReply(from.id, 'support');
    return;
  }

  await markLeadAlive(from.id);
  // Язык ещё не выбран: сначала спрашиваем, воронка продолжится после выбора
  if (!lead.lang) {
    await ctx.reply(LANG_ASK, { reply_markup: langKeyboard() });
    return;
  }
  await continueStart(from.id);
});

/** Воронка после /start (или после выбора языка): приветствие из «Автоматических пушей» либо «доступ открыт» */
async function continueStart(tgId: number): Promise<void> {
  const lead = (await db.query('SELECT access, lang FROM leads WHERE tg_id = $1', [tgId])).rows[0];
  if (!lead) return;
  if (lead.access) {
    await sendReply(tgId, 'access_open');
    return;
  }
  // Приветствие берётся из настроек пушей в Office. Если его там нет, шлём короткое
  if (!(await processLead(tgId))) {
    const en = lead.lang === 'en';
    const cabinet = config.miniAppUrl ? new InlineKeyboard().webApp(en ? 'Open the app' : 'Открыть кабинет', config.miniAppUrl) : undefined;
    await bot.api.sendMessage(tgId, en ? 'Welcome to Hunter AI. Open the app to get started.' : 'Добро пожаловать в Hunter AI. Откройте кабинет, чтобы начать.', cabinet ? { reply_markup: cabinet } : undefined);
  }
}

// Клиент выбрал язык: запоминаем и продолжаем воронку на этом языке
bot.callbackQuery(/^lang:(ru|en)$/, async (ctx) => {
  const lang = ctx.match[1];
  // Воронку продолжаем только при первом выборе: повторное нажатие старой кнопки просто меняет язык
  const first = (await leadLang(ctx.from.id)) === null;
  await db.query('UPDATE leads SET lang = $2 WHERE tg_id = $1', [ctx.from.id, lang]);
  await ctx.answerCallbackQuery({ text: lang === 'en' ? 'English selected' : 'Выбран русский' });
  await ctx.editMessageText(lang === 'en' ? '🇬🇧 Language: English' : '🇷🇺 Язык: русский').catch(() => {});
  if (!first) return;
  if (await isBanned(ctx.from.id)) {
    await ctx.reply(await banned(ctx.from.id));
    return;
  }
  await continueStart(ctx.from.id);
});

// Закрытый чат, лид снова написал: «Да, нужна поддержка» - чат открывается в Office (с тем, что он уже написал) и бот просит описать ситуацию;
// «Нет, спасибо» - чат остаётся закрытым
bot.callbackQuery(/^support_(yes|no)$/, async (ctx) => {
  const yes = ctx.match[1] === 'yes';
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  const id = ctx.from.id;
  if (!yes) {
    await db.query('UPDATE leads SET support_ask_at = NULL WHERE tg_id = $1', [id]);
    await sendReply(id, 'support_no');
    return;
  }
  // Чат открыт заново: отметку «группу уже уведомили» сбрасываем, иначе уведомление с его сообщением не уйдёт
  // Отсчёт штрафа «нет ответа» — с этого момента, а не с того, когда клиент писал в закрытый чат
  await db.query('UPDATE leads SET chat_closed_at = NULL, chat_open_from = now(), support_ask_at = NULL, support_pass_at = NULL, chat_notified_at = NULL WHERE tg_id = $1', [id]);
  await sendReply(id, 'support_wait');
  const last = (await db.query(`SELECT kind, text FROM messages WHERE tg_id = $1 AND direction = 'in' ORDER BY id DESC LIMIT 1`, [id])).rows[0];
  await notifySupport({ tgId: id, kind: last?.kind ?? 'text', text: last?.text ?? null, fileId: null, tgMessageId: null }).catch(() => {});
});

// Ответы на кнопки воронки: тексты и кнопки настраиваются в Office (Пуши → Ответы бота)
for (const key of ['acc_ready', 'acc_no', 'acc_yes'] as const) {
  bot.callbackQuery(key, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (await isBanned(ctx.from.id)) {
      await ctx.reply(await banned(ctx.from.id));
      return;
    }
    await sendReply(ctx.from.id, key);
  });
}

/** Описание бота (видно до /start) и кнопка меню слева от поля ввода */
export async function setupBotProfile(): Promise<void> {
  try {
    await bot.api.setMyDescription(
      // Заголовок «Что умеет этот бот?» Telegram добавляет сам
      'Ассистент выдаёт готовые торговые сигналы: пара, направление, точки входа. Тебе остаётся только повторить.\n\nНажми «Старт» — за 1 минуту покажу, как это работает.',
    );
    // Для Telegram на английском языке
    await bot.api.setMyDescription(
      'The assistant gives ready-made trading signals: pair, direction, entry points. All you need to do is follow them.\n\nTap “Start” and in 1 minute I will show you how it works.',
      { language_code: 'en' },
    );
    await setupMenuButton();
  } catch (e) {
    console.error('Не удалось обновить описание бота:', e);
  }
}

/** Кнопка меню «Hunter AI» (Mini App) появляется у человека только после «Старта»: так он не откроет приложение,
 *  минуя «Старт», и ссылка стримера, по которой он пришёл, не потеряется */
export async function giveMenu(chatId: number): Promise<void> {
  if (!config.miniAppUrl) return;
  const set = () => bot.api.setChatMenuButton({ chat_id: chatId, menu_button: { type: 'web_app', text: 'Hunter AI', web_app: { url: config.miniAppUrl } } });
  try {
    await set();
  } catch (e) {
    // Слишком часто: Telegram говорит, сколько подождать
    const wait = Number((e as { parameters?: { retry_after?: number } })?.parameters?.retry_after);
    if (wait > 0) {
      await new Promise((res) => setTimeout(res, (wait + 1) * 1000));
      await set().catch(() => {});
    }
  }
}

/** Общая кнопка меню для всех — обычная (без Mini App). Один раз при переходе на эту схему сначала выдаём кнопку
 *  каждому, кто уже нажимал «Старт», чтобы у старых лидов она не пропала */
async function setupMenuButton(): Promise<void> {
  if (!config.miniAppUrl) return;
  const done = (await db.query(`SELECT 1 FROM app_settings WHERE key = 'menu_after_start'`)).rowCount;
  if (done) {
    await bot.api.setChatMenuButton({ menu_button: { type: 'default' } });
    return;
  }
  void (async () => {
    const ids = (await db.query(`SELECT tg_id FROM leads WHERE bot_started AND NOT coalesce(bot_blocked, FALSE) ORDER BY last_seen_at DESC NULLS LAST`)).rows.map((x) => Number(x.tg_id));
    for (const id of ids) {
      await giveMenu(id);
      await new Promise((res) => setTimeout(res, 40));
    }
    await bot.api.setChatMenuButton({ menu_button: { type: 'default' } });
    await db.query(`INSERT INTO app_settings (key, value) VALUES ('menu_after_start', $1) ON CONFLICT (key) DO NOTHING`, [String(ids.length)]);
    console.log('Кнопка меню после «Старта»: выдана', ids.length, 'лидам, общая кнопка теперь обычная');
  })().catch((e) => console.error('Кнопка меню:', e));
}

// Клиент заблокировал бота или разблокировал его: Telegram сообщает об этом сразу
bot.on('my_chat_member', async (ctx) => {
  if (ctx.chat.type !== 'private') return;
  const st = ctx.myChatMember.new_chat_member.status;
  if (st === 'kicked') await markLeadBlocked(ctx.chat.id);
  else if (st === 'member') await markLeadAlive(ctx.chat.id);
});

bot.catch((err) => console.error('Ошибка бота:', err.error));

/** Любое обычное сообщение клиента это обращение в поддержку: сохраняем и показываем команде в Office. */
bot.on('message', async (ctx) => {
  const from = ctx.from;
  if (!from || ctx.chat.type !== 'private') return;
  const m = ctx.message;
  if (m.text?.startsWith('/')) return;
  await attachLead(from.id, from.username, from.first_name, null, null, null, 'msg');
  await markLeadAlive(from.id);

  let kind = 'other';
  let fileId: string | null = null;
  if (m.text) kind = 'text';
  else if (m.photo) [kind, fileId] = ['photo', m.photo[m.photo.length - 1].file_id];
  else if (m.animation) [kind, fileId] = ['animation', m.animation.file_id];
  else if (m.document) [kind, fileId] = ['document', m.document.file_id];
  else if (m.voice) [kind, fileId] = ['voice', m.voice.file_id];
  else if (m.audio) [kind, fileId] = ['audio', m.audio.file_id];
  else if (m.video) [kind, fileId] = ['video', m.video.file_id];
  else if (m.video_note) [kind, fileId] = ['video_note', m.video_note.file_id];
  else if (m.sticker) kind = 'sticker';

  // Чат закрыт в Office (после закрытия от клиента ничего не было): сообщение сохраняем, но чат не открываем,
  // а спрашиваем, нужна ли поддержка (не чаще раза в 10 минут). Откроет чат кнопка «Да, нужна поддержка»
  const st = (await db.query(
    `SELECT d.chat_closed_at IS NOT NULL AND coalesce((SELECT max(created_at) FROM messages WHERE tg_id = d.tg_id), '-infinity') <= d.chat_closed_at AS closed,
            (d.support_ask_at IS NULL OR d.support_ask_at < now() - interval '10 minutes') AS can_ask,
            (d.support_pass_at IS NOT NULL AND d.support_pass_at > coalesce(d.chat_closed_last, '-infinity')) AS pass
       FROM leads d WHERE d.tg_id = $1`, [from.id])).rows[0];
  // Клиент перед этим нажал «Поддержка» в Mini App: закрытый чат открывается этим сообщением, отсчёт ответа — с него
  if (st?.closed && st.pass) {
    await db.query('UPDATE leads SET chat_closed_at = NULL, chat_open_from = now(), support_pass_at = NULL, chat_notified_at = NULL WHERE tg_id = $1', [from.id]);
    st.closed = false;
  }
  const inc = { tgId: from.id, kind, text: m.text ?? m.caption ?? null, fileId, fileName: m.document?.file_name ?? m.audio?.file_name ?? null, tgMessageId: m.message_id };
  if (st?.closed) {
    await recordIncoming(inc, true);
    await db.query('UPDATE leads SET chat_closed_at = now() WHERE tg_id = $1', [from.id]);
    if (st.can_ask) {
      await db.query('UPDATE leads SET support_ask_at = now() WHERE tg_id = $1', [from.id]);
      await sendReply(from.id, 'support_ask');
    }
    return;
  }
  const first = await recordIncoming(inc);
  // Первое сообщение за 10 минут: «Ожидайте, менеджер ответит…» (текст в Office: Пуши → Ответы бота)
  if (first) await sendReply(from.id, 'support_wait');
});
