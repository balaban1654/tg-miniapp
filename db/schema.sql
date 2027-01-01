-- Люди из команды: админ, тимлидер, стример, медиабайер
CREATE TABLE IF NOT EXISTS staff (
  id          SERIAL PRIMARY KEY,
  login       TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('admin','teamlead','streamer','buyer','analyst')),
  parent_id   INT REFERENCES staff(id),       -- тимлидер для стримера
  rate_ftd    NUMERIC(12,2) DEFAULT 0,        -- ставка за FTD
  rate_percent NUMERIC(5,2) DEFAULT 0,        -- процент от депозитов
  active      BOOLEAN DEFAULT TRUE,
  created_at  TIMESTAMPTZ DEFAULT now()
);

-- Реферальные ссылки: /s/<slug> ведёт в бота с параметром s_<slug>
CREATE TABLE IF NOT EXISTS links (
  id        SERIAL PRIMARY KEY,
  slug      TEXT UNIQUE NOT NULL,
  owner_id  INT NOT NULL REFERENCES staff(id),
  source    TEXT,
  campaign  TEXT,
  clicks    INT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Случайные ссылки под основной: hunterai.space/liza/jhj725hc159n. У такой ссылки свой счётчик и своя статистика, владелец и источник общие
ALTER TABLE links ADD COLUMN IF NOT EXISTS parent_id INT REFERENCES links(id) ON DELETE CASCADE;
ALTER TABLE links ADD COLUMN IF NOT EXISTS token TEXT;
-- Обнуление статистики ссылки: старше этой даты лиды и деньги в «Ссылках» не считаются
ALTER TABLE links ADD COLUMN IF NOT EXISTS reset_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS links_token_uq ON links (token) WHERE token IS NOT NULL;

-- Лиды: первый закреплённый владелец не меняется сам
CREATE TABLE IF NOT EXISTS leads (
  tg_id      BIGINT PRIMARY KEY,
  username   TEXT,
  first_name TEXT,
  link_id    INT REFERENCES links(id),
  owner_id   INT REFERENCES staff(id),        -- стример или медиабайер
  status     TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','registered','ftd','active','churned')),
  access     BOOLEAN DEFAULT FALSE,           -- открыт ли анализ
  created_at TIMESTAMPTZ DEFAULT now()
);

-- События: старт, регистрация, депозит, вывод. external_id защищает от дублей постбека
CREATE TABLE IF NOT EXISTS events (
  id          BIGSERIAL PRIMARY KEY,
  tg_id       BIGINT NOT NULL REFERENCES leads(tg_id),
  type        TEXT NOT NULL CHECK (type IN ('start','reg','ftd','dep','wd')),
  amount      NUMERIC(12,2),
  external_id TEXT UNIQUE,
  raw         JSONB,
  created_at  TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_tg ON events(tg_id, created_at);

-- Сессии входа в Office. В базе хранится только хеш токена
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- «Запомнить меня»: доверенное устройство. После выхода на нём достаточно кода 2FA, без логина и пароля.
-- fp: отпечаток пароля и секрета 2FA на момент входа; сменили пароль или 2FA — устройство больше не подходит
CREATE TABLE IF NOT EXISTS trusted_devices (
  token_hash TEXT PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  fp         TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at    TIMESTAMPTZ
);

-- Журнал входящих постбеков для отладки. Секрет в журнал не попадает
CREATE TABLE IF NOT EXISTS postback_log (
  id         BIGSERIAL PRIMARY KEY,
  event      TEXT,
  query      JSONB,
  tg_id      BIGINT,
  result     TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- ID трейдера в Pocket Option: приходит с регистрацией, потом по нему находим лида
ALTER TABLE leads ADD COLUMN IF NOT EXISTS trader_id TEXT;
CREATE INDEX IF NOT EXISTS leads_trader ON leads(trader_id);

-- Добавляем тип события comm: комиссия, которую платит Pocket Option
ALTER TABLE events DROP CONSTRAINT IF EXISTS events_type_check;
ALTER TABLE events ADD CONSTRAINT events_type_check CHECK (type IN ('start','reg','ftd','dep','wd','comm'));

-- Своя кампания в Pocket Option у каждого стримера: код (ac), промокод и ссылки регистрации
ALTER TABLE staff ADD COLUMN IF NOT EXISTS po_campaign TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS po_promo    TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS po_link     TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS po_link_ru  TEXT;
-- Telegram-юзернейм менеджера: в профиле клиента это кликабельная ссылка
ALTER TABLE staff ADD COLUMN IF NOT EXISTS tg_username TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS staff_po_campaign ON staff (lower(po_campaign)) WHERE po_campaign IS NOT NULL;

-- Mini App: регион клиента, сделки, прогресс тренажёра, медиа
ALTER TABLE leads ADD COLUMN IF NOT EXISTS region TEXT;  -- 'ru' или 'ww'

CREATE TABLE IF NOT EXISTS deals (
  id         SERIAL PRIMARY KEY,
  tg_id      BIGINT NOT NULL REFERENCES leads(tg_id),
  pair       TEXT NOT NULL,
  direction  TEXT NOT NULL CHECK (direction IN ('up','down')),
  expiry_min INT NOT NULL DEFAULT 1,
  result     TEXT CHECK (result IN ('win','loss','skip')),
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deals_tg ON deals(tg_id, created_at);

CREATE TABLE IF NOT EXISTS lesson_progress (
  tg_id   BIGINT NOT NULL REFERENCES leads(tg_id),
  lesson  INT NOT NULL,
  done_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (tg_id, lesson)
);
-- Токены за урок: один раз за каждый урок (кто прошёл раньше — получит, когда пройдёт заново)
ALTER TABLE lesson_progress ADD COLUMN IF NOT EXISTS tokens INT NOT NULL DEFAULT 0;
ALTER TABLE lesson_progress ADD COLUMN IF NOT EXISTS tok_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS media_items (
  id       SERIAL PRIMARY KEY,
  kind     TEXT NOT NULL CHECK (kind IN ('trader','channel')),
  title    TEXT NOT NULL,
  subtitle TEXT,
  url      TEXT NOT NULL,
  sort     INT DEFAULT 0,
  active   BOOLEAN DEFAULT TRUE
);

ALTER TABLE media_items ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE media_items ADD COLUMN IF NOT EXISTS contact_url TEXT;
-- Стример, чей эфир показываем на аватарке трейдера (красное кольцо и переход на эфир, пока идёт его смена)
ALTER TABLE media_items ADD COLUMN IF NOT EXISTS staff_id INT REFERENCES staff(id) ON DELETE SET NULL;

-- Отзывы: пишет админ в Hunter Office или клиент в Mini App (клиентские выходят после проверки админом)
CREATE TABLE IF NOT EXISTS reviews (
  id         SERIAL PRIMARY KEY,
  tg_id      BIGINT REFERENCES leads(tg_id) ON DELETE SET NULL,
  author     TEXT NOT NULL,
  rating     INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body       TEXT NOT NULL,
  photo      BYTEA,
  photo_type TEXT,
  photo_key  TEXT,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','hidden')),
  by_admin   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reviews_status_idx ON reviews (status, created_at DESC);

-- Шаблоны сообщений, которые бот шлёт сам: новый сигнал и «стример в эфире». Куда и кому, текст, картинка и кнопки настраивает админ
CREATE TABLE IF NOT EXISTS push_templates (
  key        TEXT PRIMARY KEY,
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  text       TEXT NOT NULL DEFAULT '',
  buttons    JSONB NOT NULL DEFAULT '[]',
  segment    TEXT NOT NULL DEFAULT 'all',
  channels   JSONB NOT NULL DEFAULT '[]',
  photo      BYTEA,
  photo_type TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Канал самого стримера: пуш «стример в эфире» может уходить и в него. Основной канал команды задаётся в самом шаблоне
ALTER TABLE staff ADD COLUMN IF NOT EXISTS live_channel TEXT;
ALTER TABLE push_templates ADD COLUMN IF NOT EXISTS to_staff_channel BOOLEAN NOT NULL DEFAULT TRUE;
-- Клиента забрал другой стример, ответив в чате, пока владелец был не на смене: у кого забрали
ALTER TABLE leads ADD COLUMN IF NOT EXISTS taken_from INT REFERENCES staff(id) ON DELETE SET NULL;
-- Удалённый сотрудник: скрыт из списков и не может войти, но остаётся в истории (лиды, зарплата, сообщения)
ALTER TABLE staff ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
-- Код кампании удалённого сотрудника: при возврате ставится обратно, если его никто не занял
ALTER TABLE staff ADD COLUMN IF NOT EXISTS po_campaign_was TEXT;
-- Лидов уволенного передали другому: события до передачи остаются в зарплате и статистике прежнего владельца (credit_to), новые — у нового
ALTER TABLE events ADD COLUMN IF NOT EXISTS credit_to INT;
CREATE INDEX IF NOT EXISTS events_ftd_tg ON events (tg_id) WHERE type = 'ftd';
-- Когда лид передан: час на ответ в чате новому владельцу считается отсюда
ALTER TABLE leads ADD COLUMN IF NOT EXISTS owner_since TIMESTAMPTZ;
-- Блокировка лида админом (за поведение, второй аккаунт): без Mini App, пушей и воронки бота; в поддержку писать может
ALTER TABLE leads ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS ban_reason TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS banned_by INT REFERENCES staff(id) ON DELETE SET NULL;
-- Ответы бота на кнопки и /start (Пуши → Ответы бота)
CREATE TABLE IF NOT EXISTS bot_replies (
  key        TEXT PRIMARY KEY,
  text       TEXT NOT NULL DEFAULT '',
  buttons    JSONB NOT NULL DEFAULT '[]',
  photo      BYTEA,
  photo_type TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Чат поддержки через бота: сообщения клиентов и ответы команды
CREATE TABLE IF NOT EXISTS messages (
  id            BIGSERIAL PRIMARY KEY,
  tg_id         BIGINT NOT NULL REFERENCES leads(tg_id),
  direction     TEXT NOT NULL CHECK (direction IN ('in','out')),
  staff_id      INT REFERENCES staff(id),
  kind          TEXT NOT NULL DEFAULT 'text',
  text          TEXT,
  file_id       TEXT,
  tg_message_id BIGINT,
  created_at    TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_tg ON messages(tg_id, id);
-- Сообщение команды исправлено после отправки (у клиента в Telegram тоже)
ALTER TABLE messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS file_name TEXT;
-- Начало эфира, которое стример указал в отчёте (по Киеву, хранится как момент времени)
-- Админ закрыл чат: он скрыт из списка, пока клиент не напишет снова
ALTER TABLE leads ADD COLUMN IF NOT EXISTS chat_closed_at TIMESTAMPTZ;
-- Последнее закрытие чата сотрудником (не сбрасывается при повторном открытии) — для штрафа «не закрыл»;
-- момент, когда чат открыт заново (отсчёт штрафа «нет ответа» не раньше него); «Поддержка» в Mini App — следующее сообщение откроет чат без вопроса
ALTER TABLE leads ADD COLUMN IF NOT EXISTS chat_closed_last TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS chat_open_from TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS support_pass_at TIMESTAMPTZ;
UPDATE leads SET chat_closed_last = chat_closed_at WHERE chat_closed_last IS NULL AND chat_closed_at IS NOT NULL;
-- Сотрудник (админ) тоже стримит: смены, отчёты, часы и зарплата считаются как у стримера
ALTER TABLE staff ADD COLUMN IF NOT EXISTS streams BOOLEAN NOT NULL DEFAULT FALSE;
-- Свой порядок и папки бокового меню (у каждого сотрудника)
ALTER TABLE staff ADD COLUMN IF NOT EXISTS nav_layout JSONB;
CREATE TABLE IF NOT EXISTS nav_defaults (role TEXT PRIMARY KEY, layout JSONB NOT NULL);

-- Пуши: бот может писать только тем, кто нажал /start. last_seen_at нужен для «давно не заходил»
ALTER TABLE leads ADD COLUMN IF NOT EXISTS bot_started BOOLEAN DEFAULT FALSE;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS bot_blocked BOOLEAN DEFAULT FALSE;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

-- Автоматические пуши по событиям
CREATE TABLE IF NOT EXISTS push_rules (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  trigger      TEXT NOT NULL CHECK (trigger IN ('start','no_reg','no_deposit','ftd','inactive')),
  delay_min    INT NOT NULL DEFAULT 0,
  text         TEXT NOT NULL,
  buttons      JSONB NOT NULL DEFAULT '[]',
  daytime_only BOOLEAN NOT NULL DEFAULT FALSE,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  sort         INT NOT NULL DEFAULT 0,
  starts_at    TIMESTAMPTZ NOT NULL DEFAULT now(),  -- правило не трогает тех, у кого срок наступил раньше
  created_at   TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE push_rules DROP CONSTRAINT IF EXISTS push_rules_trigger_check;
ALTER TABLE push_rules ADD CONSTRAINT push_rules_trigger_check CHECK (trigger IN ('start','no_reg','no_deposit','ftd','inactive','withdrawal'));
-- Каждое правило отправляется человеку один раз
CREATE TABLE IF NOT EXISTS push_log (
  rule_id INT NOT NULL REFERENCES push_rules(id) ON DELETE CASCADE,
  tg_id   BIGINT NOT NULL,
  status  TEXT NOT NULL,
  error   TEXT,
  sent_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (rule_id, tg_id)
);
-- Ручные рассылки
CREATE TABLE IF NOT EXISTS broadcasts (
  id         SERIAL PRIMARY KEY,
  text       TEXT NOT NULL,
  buttons    JSONB NOT NULL DEFAULT '[]',
  segment    TEXT NOT NULL,
  owner_id   INT,
  created_by INT REFERENCES staff(id),
  total      INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS photo BYTEA;
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS photo_type TEXT;
CREATE TABLE IF NOT EXISTS broadcast_jobs (
  broadcast_id INT NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
  tg_id        BIGINT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  error        TEXT,
  PRIMARY KEY (broadcast_id, tg_id)
);
CREATE INDEX IF NOT EXISTS broadcast_jobs_pending ON broadcast_jobs(status) WHERE status = 'pending';

-- Сигналы: их публикует человек (аналитик или админ) либо, позже, подключённый движок котировок.
-- Тестовые сигналы видят только тестовые аккаунты
ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_tester BOOLEAN DEFAULT FALSE;
-- Роль аккаунта с выданным доступом: показывается как источник сигнала (lead, moder, admin, streamer, analyst, buyer)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_role TEXT NOT NULL DEFAULT 'lead';
CREATE TABLE IF NOT EXISTS signals (
  id         SERIAL PRIMARY KEY,
  pair       TEXT NOT NULL,
  direction  TEXT NOT NULL CHECK (direction IN ('up','down')),
  expiry_min INT NOT NULL,
  entry_at   TIMESTAMPTZ NOT NULL,
  note       TEXT,
  source     TEXT NOT NULL DEFAULT 'analyst' CHECK (source IN ('analyst','test','engine')),
  is_test    BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INT REFERENCES staff(id),
  created_at TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE deals ADD COLUMN IF NOT EXISTS signal_id INT REFERENCES signals(id);
CREATE UNIQUE INDEX IF NOT EXISTS deals_signal_once ON deals(tg_id, signal_id) WHERE signal_id IS NOT NULL;

-- Тестовая история для просмотра оформления: только для тестовых аккаунтов, итог хранится прямо в сигнале
ALTER TABLE signals ADD COLUMN IF NOT EXISTS demo_result TEXT CHECK (demo_result IN ('win','loss'));

-- Сигналы по запросу клиента: сигнал виден только тому, кто его запросил
ALTER TABLE signals ADD COLUMN IF NOT EXISTS requested_by BIGINT;
-- Пары для запроса сигнала. Направление ставит человек (аналитик) в Office и оно действует ограниченное время
CREATE TABLE IF NOT EXISTS signal_pairs (
  pair         TEXT PRIMARY KEY,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  sort         INT NOT NULL DEFAULT 0,
  payout       INT NOT NULL DEFAULT 92,
  direction    TEXT CHECK (direction IN ('up','down')),
  direction_at TIMESTAMPTZ,
  direction_by INT REFERENCES staff(id)
);
CREATE TABLE IF NOT EXISTS app_flags (key TEXT PRIMARY KEY, set_at TIMESTAMPTZ DEFAULT now());
-- Стартовый набор пар и экспираций кладём один раз, чтобы удалённые в Office не возвращались при каждом старте
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'signal_pairs_seeded') THEN
    INSERT INTO signal_pairs (pair, sort) VALUES
      ('EUR/USD OTC',1),('GBP/USD OTC',2),('AUD/CHF OTC',3),('AUD/USD OTC',4),('USD/JPY OTC',5),('EUR/JPY OTC',6)
      ON CONFLICT DO NOTHING;
    INSERT INTO app_flags (key) VALUES ('signal_pairs_seeded');
  END IF;
END $$;
-- Экспирации на выбор клиенту: от 3 секунд до 4 часов, список ведётся в Office
CREATE TABLE IF NOT EXISTS signal_expiries (sec INT PRIMARY KEY CHECK (sec BETWEEN 3 AND 14400));
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'signal_expiries_seeded') THEN
    INSERT INTO signal_expiries (sec) VALUES (5) ON CONFLICT DO NOTHING;
    INSERT INTO app_flags (key) VALUES ('signal_expiries_seeded');
  END IF;
  -- Пока доступна только экспирация 5 секунд. Остальные добавляются в Office
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'signal_expiries_only5') THEN
    DELETE FROM signal_expiries WHERE sec <> 5;
    INSERT INTO signal_expiries (sec) VALUES (5) ON CONFLICT DO NOTHING;
    INSERT INTO app_flags (key) VALUES ('signal_expiries_only5');
  END IF;
END $$;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS expiry_sec INT;
-- На каком шаге зашёл плюс: 0 = со входа, 1..3 = с перекрытия
ALTER TABLE deals ADD COLUMN IF NOT EXISTS step INT;
CREATE TABLE IF NOT EXISTS signal_settings (
  id                INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled           BOOLEAN NOT NULL DEFAULT FALSE,
  expiry_min        INT NOT NULL DEFAULT 1,
  enter_in_sec      INT NOT NULL DEFAULT 120,
  direction_ttl_min INT NOT NULL DEFAULT 10,
  cooldown_sec      INT NOT NULL DEFAULT 0
);
INSERT INTO signal_settings (id) VALUES (1) ON CONFLICT DO NOTHING;
-- Новый анализ можно просить сразу после оценки предыдущего: прежняя пауза 180 сек сбрасывается один раз
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'signal_cooldown_zero') THEN
    UPDATE signal_settings SET cooldown_sec = 0 WHERE cooldown_sec = 180;
    INSERT INTO app_flags (key) VALUES ('signal_cooldown_zero');
  END IF;
END $$;
-- Расписание по часам: вход на entry_second секунде минуты, перекрытия каждые overlap_gap_sec секунд, всего max_events событий
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS entry_second   INT NOT NULL DEFAULT 15;
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS overlap_gap_sec INT NOT NULL DEFAULT 30;
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS max_events     INT NOT NULL DEFAULT 4;
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS trade_sec      INT NOT NULL DEFAULT 5;
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS overlap_mult   INT NOT NULL DEFAULT 2;
-- Подписи в карточке сигнала, каждая настраивается отдельно
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS entry_label    TEXT NOT NULL DEFAULT 'M5 · 0:45';
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS trade_label    TEXT NOT NULL DEFAULT '5 SEC';
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS stake_label    TEXT NOT NULL DEFAULT '1–3% от депозита';
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS warning_text   TEXT NOT NULL DEFAULT 'Вход на 45 секунде, перекрытия на 15, 45, 15 секундах! Максимум 4 события, дальше не идём.';
ALTER TABLE signal_settings ADD COLUMN IF NOT EXISTS pocket_url     TEXT NOT NULL DEFAULT '';
-- Что клиент отметил по сигналу: вход и перекрытия (step 0..3)
CREATE TABLE IF NOT EXISTS signal_steps (
  signal_id  INT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  tg_id      BIGINT NOT NULL,
  step       INT NOT NULL,
  result     TEXT NOT NULL CHECK (result IN ('win','loss','skip')),
  created_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (signal_id, tg_id, step)
);

-- Режим «Авто» по паре: направление меняется каждую минуту, сигналы только для тестовых аккаунтов и с пометкой ТЕСТ
ALTER TABLE signal_pairs ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT FALSE;

-- Разовая пометка: все сигналы, созданные до запуска, считаются тестовыми (их можно вернуть кнопкой «Сделать обычным» в Office)
CREATE TABLE IF NOT EXISTS app_flags (key TEXT PRIMARY KEY, set_at TIMESTAMPTZ DEFAULT now());
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'pre_launch_signals_test') THEN
    UPDATE signals SET is_test = TRUE WHERE source <> 'engine';
    INSERT INTO app_flags (key) VALUES ('pre_launch_signals_test');
  END IF;
END $$;

-- Часовой пояс клиента (из Mini App). Пока он неизвестен, время в пушах показываем по Киеву
ALTER TABLE leads ADD COLUMN IF NOT EXISTS tz TEXT;

-- Pocket ID из старого бота: клиент вводит свой в мини-приложении, получает доступ, ID привязывается к его Telegram ID
CREATE TABLE IF NOT EXISTS legacy_ids (
  trader_id  TEXT PRIMARY KEY,
  claimed_by BIGINT,
  claimed_at TIMESTAMPTZ,
  added_at   TIMESTAMPTZ DEFAULT now()
);

-- Карточка сотрудника: личные данные и реквизиты для выплат
ALTER TABLE staff ADD COLUMN IF NOT EXISTS full_name      TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS birth_date     DATE;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS city           TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS payout_method  TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS payout_wallet  TEXT;
-- Способ выплаты Tippo ID убран у всех (решение владельца 12.12): у кого был выбран — «Не выбран»
UPDATE staff SET payout_method = NULL WHERE payout_method = 'Tippo ID';

-- Бухгалтерия стримеров: KPI, смены и отчёты, бонусы и штрафы, выплаты и авансы
CREATE TABLE IF NOT EXISTS kpi_settings (
  id   INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  data JSONB NOT NULL DEFAULT '{}'::jsonb
);
INSERT INTO kpi_settings (id, data) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING;

-- Поля формы отчёта о смене: настраивает админ
CREATE TABLE IF NOT EXISTS report_fields (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'number' CHECK (kind IN ('number','text','link')),
  required     BOOLEAN NOT NULL DEFAULT FALSE,
  on_dashboard BOOLEAN NOT NULL DEFAULT FALSE,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  sort         INT NOT NULL DEFAULT 0
);
INSERT INTO report_fields (name, kind, required, on_dashboard, sort)
  SELECT v.name, 'number', v.req, TRUE, v.sort FROM (VALUES ('Просмотры', TRUE, 1), ('Подписчики', TRUE, 2), ('Комментарии', FALSE, 3), ('Лайки', FALSE, 4)) AS v(name, req, sort)
   WHERE NOT EXISTS (SELECT 1 FROM report_fields);
-- Тип поля «мин:сек» (время удержания): значение хранится строкой «М:СС», в отчёте — колёсики минут и секунд
ALTER TABLE report_fields DROP CONSTRAINT IF EXISTS report_fields_kind_check;
ALTER TABLE report_fields ADD CONSTRAINT report_fields_kind_check CHECK (kind IN ('number','text','link','mmss'));
INSERT INTO report_fields (name, kind, required, on_dashboard, sort)
  SELECT 'Время удержания', 'mmss', TRUE, FALSE, coalesce((SELECT max(sort) FROM report_fields), 0) + 1
   WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'rf_retention_1') AND NOT EXISTS (SELECT 1 FROM report_fields WHERE kind = 'mmss');
INSERT INTO app_settings (key, value) VALUES ('rf_retention_1', '1') ON CONFLICT (key) DO NOTHING;

-- Смены: стример начинает со ссылкой на эфир, заканчивает отчётом; админ зачитывает
CREATE TABLE IF NOT EXISTS shift_reports (
  id              SERIAL PRIMARY KEY,
  staff_id        INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','pending','approved','rejected')),
  stream_url      TEXT,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ,
  day             DATE NOT NULL,                 -- день по Киеву, к которому относится смена
  declared_min    INT,                           -- время, которое указал стример
  approved_min    INT,                           -- время, которое зачёл админ
  fields          JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{name, kind, value}] на момент отправки
  comment         TEXT,
  screenshot      BYTEA,
  screenshot_type TEXT,
  reviewed_by     INT REFERENCES staff(id),
  reviewed_at     TIMESTAMPTZ,
  reject_reason   TEXT,
  created_at      TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE shift_reports ADD COLUMN IF NOT EXISTS declared_start TIMESTAMPTZ;
-- 'await': смену закрыл админ без отчёта, данные должен внести сам стример
ALTER TABLE shift_reports DROP CONSTRAINT IF EXISTS shift_reports_status_check;
ALTER TABLE shift_reports ADD CONSTRAINT shift_reports_status_check CHECK (status IN ('live','await','pending','approved','rejected'));
CREATE INDEX IF NOT EXISTS shift_reports_staff ON shift_reports(staff_id, day);
CREATE INDEX IF NOT EXISTS shift_reports_status ON shift_reports(status);

-- Бонусы и штрафы: комментарий видит только админ
CREATE TABLE IF NOT EXISTS staff_adjustments (
  id         SERIAL PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period     TEXT NOT NULL,                      -- 'YYYY-MM'
  kind       TEXT NOT NULL CHECK (kind IN ('bonus','penalty')),
  amount     NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  comment    TEXT,
  created_by INT REFERENCES staff(id),
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS staff_adjustments_period ON staff_adjustments(staff_id, period);

-- Выплаты и запросы аванса
CREATE TABLE IF NOT EXISTS staff_payouts (
  id         SERIAL PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period     TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('advance','final','extra')),
  amount     NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  note       TEXT,
  created_by INT REFERENCES staff(id),
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS staff_payouts_period ON staff_payouts(staff_id, period);
CREATE TABLE IF NOT EXISTS advance_requests (
  id         SERIAL PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period     TEXT NOT NULL,
  amount     NUMERIC(12,2) NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','rejected')),
  created_at TIMESTAMPTZ DEFAULT now(),
  decided_by INT REFERENCES staff(id),
  decided_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS advance_once ON advance_requests(staff_id, period) WHERE status <> 'rejected';

-- Невыполненный план за день: стример пишет причину, админ читает
CREATE TABLE IF NOT EXISTS shift_shortfalls (
  id         SERIAL PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  day        DATE NOT NULL,
  minutes    INT NOT NULL DEFAULT 0,
  reason     TEXT,
  reason_at  TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (staff_id, day)
);

-- Расходы компании: админ записывает вручную, сумма в долларах и комментарий. Идут в чистую прибыль на дашборде
CREATE TABLE IF NOT EXISTS expenses (
  id         SERIAL PRIMARY KEY,
  day        DATE NOT NULL,                      -- день расхода по Киеву
  amount     NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  comment    TEXT NOT NULL,
  created_by INT REFERENCES staff(id),
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS expenses_day ON expenses(day);

-- Журнал кликов по ссылкам: нужен, чтобы дашборд считал клики за период (links.clicks остаётся общим счётчиком)
CREATE TABLE IF NOT EXISTS link_clicks (
  id      BIGSERIAL PRIMARY KEY,
  link_id INT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Подробности клика для аналитики по ссылке (у старых кликов их нет)
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS country TEXT;
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS device TEXT;
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS os TEXT;
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS browser TEXT;
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS referrer TEXT;
CREATE INDEX IF NOT EXISTS link_clicks_at ON link_clicks(at);
CREATE INDEX IF NOT EXISTS link_clicks_link ON link_clicks(link_id, at);

-- Задачи сотрудникам: ставит админ, сотрудник отмечает выполненной, админ принимает или возвращает
CREATE TABLE IF NOT EXISTS staff_tasks (
  id          SERIAL PRIMARY KEY,
  staff_id    INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  details     TEXT,
  due         DATE,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','accepted')),
  created_by  INT REFERENCES staff(id),
  created_at  TIMESTAMPTZ DEFAULT now(),
  done_at     TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS staff_tasks_staff ON staff_tasks(staff_id, status);

-- Закрытие месяца: фиксируем начисления стримерам, чтобы смена ставок и планов не меняла прошлое
CREATE TABLE IF NOT EXISTS month_closes (
  period    TEXT PRIMARY KEY,                    -- 'YYYY-MM'
  closed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_by INT REFERENCES staff(id),            -- NULL: закрыт автоматически
  plan      JSONB NOT NULL                       -- KPI-план на момент закрытия
);
CREATE TABLE IF NOT EXISTS kpi_closed (
  period   TEXT NOT NULL REFERENCES month_closes(period) ON DELETE CASCADE,
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  data     JSONB NOT NULL,                       -- расчёт KPI на момент закрытия
  PRIMARY KEY (period, staff_id)
);
-- Месяц, который админ открыл заново: автоматически его больше не закрываем, только вручную
CREATE TABLE IF NOT EXISTS month_holds (period TEXT PRIMARY KEY);

-- 2FA (TOTP): подтверждённый секрет, ожидающий подтверждения, последний использованный шаг, хэши резервных кодов
ALTER TABLE staff ADD COLUMN IF NOT EXISTS totp_secret   TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS totp_pending  TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS totp_last     BIGINT NOT NULL DEFAULT 0;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS recovery_codes TEXT[] NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  tries      INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL
);

-- Лид снят с миниапп (доступ отозван), но события и постбеки остаются: по ним считаются зарплаты
ALTER TABLE leads ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;

-- Один раз: все лиды с депозитом получают доступ к миниапп (дальше его выдаёт постбек автоматически)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'ftd_access_backfill') THEN
    UPDATE leads SET access = TRUE WHERE status IN ('ftd','active') AND NOT coalesce(access, FALSE) AND removed_at IS NULL;
    INSERT INTO app_flags (key) VALUES ('ftd_access_backfill');
  END IF;
END $$;

-- Связь записи журнала с событием: чтобы можно было удалить постбек вместе с деньгами
ALTER TABLE postback_log ADD COLUMN IF NOT EXISTS event_id BIGINT;

-- Меню админов общее: берём уже настроенную раскладку первого админа, у которого она есть
INSERT INTO nav_defaults (role, layout)
  SELECT 'admin', nav_layout FROM staff WHERE role = 'admin' AND nav_layout IS NOT NULL ORDER BY id LIMIT 1
  ON CONFLICT (role) DO NOTHING;

-- Один раз: лиды из старого бота (есть додепы или комиссия, но нет FTD) становятся «активными» и получают доступ
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'legacy_leads_active') THEN
    UPDATE leads SET status = 'active', access = TRUE
     WHERE removed_at IS NULL AND status IN ('new','registered','ftd')
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tg_id = leads.tg_id AND e.type = 'ftd')
       AND EXISTS (SELECT 1 FROM events e WHERE e.tg_id = leads.tg_id AND (e.type = 'dep' OR (e.type = 'comm' AND e.amount > 0)));
    INSERT INTO app_flags (key) VALUES ('legacy_leads_active');
  END IF;
END $$;

-- Один раз: у лидов, заведённых вручную из постбеков, дата «Пришёл» берётся с их первого события
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'manual_leads_created_at') THEN
    UPDATE leads SET created_at = e.m
      FROM (SELECT tg_id, min(created_at) AS m FROM events GROUP BY tg_id) e
     WHERE e.tg_id = leads.tg_id AND leads.bot_started IS NOT TRUE AND leads.username IS NULL AND e.m < leads.created_at;
    INSERT INTO app_flags (key) VALUES ('manual_leads_created_at');
  END IF;
END $$;

-- Невыполненные дни: админ принимает причину или выписывает штраф (комментарий штрафа видит стример)
ALTER TABLE staff_adjustments ADD COLUMN IF NOT EXISTS visible BOOLEAN NOT NULL DEFAULT FALSE;
-- Смены команды (админы, тимлидеры, аналитики, медиабайеры): без обязательной ссылки на эфир, в отчёте комментарий «что сделал».
-- В KPI стримеров и в «эфире» на дашборде не участвуют
ALTER TABLE shift_reports ADD COLUMN IF NOT EXISTS team BOOLEAN NOT NULL DEFAULT FALSE;
-- Ставка члена команды: фикс за месяц или за каждую принятую смену
CREATE TABLE IF NOT EXISTS team_pay (
  staff_id   INT PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  mode       TEXT NOT NULL DEFAULT 'month' CHECK (mode IN ('month','shift')),
  amount     NUMERIC(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Бонус на день рождения начислен (раз в год): если админ удалит его из «Бонусов и штрафов», повторно он не появится
CREATE TABLE IF NOT EXISTS birthday_bonuses (
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period   TEXT NOT NULL,
  PRIMARY KEY (staff_id, period)
);
ALTER TABLE shift_shortfalls ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE shift_shortfalls ADD COLUMN IF NOT EXISTS penalty_id INT REFERENCES staff_adjustments(id) ON DELETE SET NULL;
ALTER TABLE shift_shortfalls ADD COLUMN IF NOT EXISTS accepted_by INT REFERENCES staff(id) ON DELETE SET NULL;
-- Удалённые админом дни: строка остаётся (чтобы ежедневная сверка не создала её снова), но нигде не показывается и не считается
ALTER TABLE shift_shortfalls ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;

-- Тестовые сигналы и демо-история больше не используются: убираем те, по которым нет сделок клиентов
DELETE FROM signals s WHERE s.requested_by IS NULL AND (s.is_test OR s.demo_result IS NOT NULL OR s.source = 'test') AND NOT EXISTS (SELECT 1 FROM deals x WHERE x.signal_id = s.id);

-- Админ всегда считается в общих показателях (признак «тоже стример» больше не настраивается)
UPDATE staff SET streams = TRUE WHERE role = 'admin' AND NOT streams;

-- Бонус стримеру за додепы лида: лид достигает градации по сумме депозитов, стример запрашивает бонус (сообщение и скрин), админ принимает
CREATE TABLE IF NOT EXISTS dep_bonus_requests (
  id              SERIAL PRIMARY KEY,
  tg_id           BIGINT NOT NULL REFERENCES leads(tg_id) ON DELETE CASCADE,
  staff_id        INT NOT NULL REFERENCES staff(id),
  tier            INT NOT NULL CHECK (tier BETWEEN 1 AND 4),
  amount          NUMERIC(12,2) NOT NULL,
  message         TEXT NOT NULL,
  screenshot      BYTEA,
  screenshot_type TEXT,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  period          TEXT,
  reject_reason   TEXT,
  decided_by      INT REFERENCES staff(id),
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dep_bonus_one ON dep_bonus_requests (tg_id, tier) WHERE status <> 'rejected';
CREATE INDEX IF NOT EXISTS dep_bonus_status ON dep_bonus_requests (status, created_at);

-- Второй (и следующие) Pocket ID одного человека: у лида в leads.trader_id основной, остальные здесь
CREATE TABLE IF NOT EXISTS lead_pockets (
  trader_id  TEXT PRIMARY KEY,
  tg_id      BIGINT NOT NULL REFERENCES leads(tg_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_pockets_tg ON lead_pockets(tg_id);

-- Починка статусов: лид с додепом не может оставаться в статусе FTD (раньше поздний FTD мог понизить «Активного»)
UPDATE leads SET status = 'active' WHERE status = 'ftd' AND EXISTS (SELECT 1 FROM events e WHERE e.tg_id = leads.tg_id AND e.type = 'dep');

-- Подключение: порог депозита для доступа и акции со скидкой для тех, кто ещё не подключился
CREATE TABLE IF NOT EXISTS connect_settings (
  id          INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  min_deposit NUMERIC(10,2) NOT NULL DEFAULT 50
);
INSERT INTO connect_settings (id, min_deposit) VALUES (1, 50) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS connect_offers (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  discount_pct INT NOT NULL CHECK (discount_pct BETWEEN 1 AND 95),
  days         INT NOT NULL CHECK (days BETWEEN 1 AND 60),
  text         TEXT NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ DEFAULT now()
);
INSERT INTO connect_offers (name, discount_pct, days, text)
  SELECT 'Скидка 50%', 50, 3, E'🔥 Для вас скидка {скидка}%: подключитесь всего от **{сумма}**! Предложение действует до {дата}.'
  WHERE NOT EXISTS (SELECT 1 FROM connect_offers);

CREATE TABLE IF NOT EXISTS connect_sends (
  id               SERIAL PRIMARY KEY,
  offer_id         INT REFERENCES connect_offers(id) ON DELETE SET NULL,
  offer_name       TEXT NOT NULL,
  tg_id            BIGINT NOT NULL REFERENCES leads(tg_id) ON DELETE CASCADE,
  discount_pct     INT NOT NULL,
  required         NUMERIC(10,2) NOT NULL,
  sent_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at       TIMESTAMPTZ NOT NULL,
  sent_by          INT REFERENCES staff(id) ON DELETE SET NULL,
  delivery         TEXT NOT NULL DEFAULT 'queued',
  error            TEXT,
  connected_at     TIMESTAMPTZ,
  connected_amount NUMERIC(12,2)
);
CREATE INDEX IF NOT EXISTS connect_sends_tg ON connect_sends(tg_id, sent_at DESC);

-- Один раз: убрать одинаковые копии акций (кнопка «Отправить тест» раньше создавала новую копию при каждом нажатии). Акции с отправками не трогаем
ALTER TABLE connect_settings ADD COLUMN IF NOT EXISTS offers_dedup_done BOOLEAN NOT NULL DEFAULT FALSE;
DO $$
BEGIN
  IF NOT (SELECT offers_dedup_done FROM connect_settings WHERE id = 1) THEN
    DELETE FROM connect_offers a USING connect_offers b
     WHERE a.id > b.id AND a.name = b.name AND a.discount_pct = b.discount_pct AND a.days = b.days AND a.text = b.text
       AND NOT EXISTS (SELECT 1 FROM connect_sends s WHERE s.offer_id = a.id);
    UPDATE connect_settings SET offers_dedup_done = TRUE WHERE id = 1;
  END IF;
END $$;

-- Аватарки пользователей из Telegram (для отзывов): ключ случайный, картинка отдаётся без авторизации по нему
CREATE TABLE IF NOT EXISTS tg_avatars (
  tg_id      BIGINT PRIMARY KEY,
  photo      BYTEA,
  photo_type TEXT,
  key        TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Стример увидел отказ по бонусу за градацию: после этого уведомление пропадает
ALTER TABLE dep_bonus_requests ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;

-- Уведомления стримеру о событиях его клиентов (регистрация, FTD, додеп, вывод): без сумм, пропадают после просмотра карточки клиента
CREATE TABLE IF NOT EXISTS lead_notices (
  id         BIGSERIAL PRIMARY KEY,
  staff_id   INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  tg_id      BIGINT NOT NULL REFERENCES leads(tg_id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('reg','ftd','dep','wd')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seen_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS lead_notices_open ON lead_notices (staff_id, created_at DESC) WHERE seen_at IS NULL;

-- Когда админ последний раз открывал «Постбеки»: новые после этого считаются в меню
ALTER TABLE staff ADD COLUMN IF NOT EXISTS pb_seen_at TIMESTAMPTZ;

-- Итог сигнала, который даёт человек (кнопка «Дать результат» на странице «Новый сигнал»): плюс со входа или с перекрытия №, либо минус
ALTER TABLE signals ADD COLUMN IF NOT EXISTS result TEXT CHECK (result IN ('win','loss'));
ALTER TABLE signals ADD COLUMN IF NOT EXISTS result_step INT;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS result_at TIMESTAMPTZ;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS result_by INT REFERENCES staff(id) ON DELETE SET NULL;

-- Гифки «плюс» и «минус»: уходят в каналы по кнопке в таблице последних сигналов
CREATE TABLE IF NOT EXISTS signal_gifs (
  kind       TEXT PRIMARY KEY CHECK (kind IN ('win','loss')),
  data       BYTEA NOT NULL,
  mime       TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE signals ADD COLUMN IF NOT EXISTS gif_kind TEXT CHECK (gif_kind IN ('win','loss'));
ALTER TABLE signals ADD COLUMN IF NOT EXISTS gif_sent_at TIMESTAMPTZ;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS result_shot BYTEA;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS result_shot_type TEXT;

-- Подключение отменено: депозит лида удалили совсем, акцию можно предложить снова
ALTER TABLE connect_sends ADD COLUMN IF NOT EXISTS reverted_at TIMESTAMPTZ;
-- Один раз чиним тех, у кого депозит уже удалён, а отметка «подключился» осталась
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_flags WHERE key = 'connect_revert_repair') THEN
    UPDATE connect_sends s SET connected_at = NULL, connected_amount = NULL, reverted_at = now(), expires_at = LEAST(s.expires_at, now())
     WHERE s.connected_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM leads d WHERE d.tg_id = s.tg_id AND d.status IN ('new','registered') AND NOT d.access)
       AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tg_id = s.tg_id AND e.type IN ('ftd','dep'));
    INSERT INTO app_flags (key) VALUES ('connect_revert_repair');
  END IF;
END $$;

-- Новости команды: публикуются в Office (Медиа → Новости) и показываются в мини-аппе, вкладка «Медиа»
CREATE TABLE IF NOT EXISTS news (
  id         SERIAL PRIMARY KEY,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_by INT REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS news_created ON news (created_at DESC);

-- Лайки новостей убрали: таблица больше не нужна
DROP TABLE IF EXISTS news_likes;

-- Фрод: клиент подряд поставил минус более трёх сигналам. Одна запись на клиента; seen_at пусто, пока админ не открыл вкладку «Фрод»
CREATE TABLE IF NOT EXISTS fraud_alerts (
  tg_id      BIGINT PRIMARY KEY REFERENCES leads(tg_id) ON DELETE CASCADE,
  streak     INT NOT NULL,
  ongoing    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  seen_at    TIMESTAMPTZ
);

-- Фрод: у каждого сотрудника своя отметка «просмотрено» (у стримера свой кружок, у админа свой)
ALTER TABLE staff ADD COLUMN IF NOT EXISTS fraud_seen_at TIMESTAMPTZ;

-- План команды тимлида на месяц (дашборд тимлида). Пустое поле: считается автоматически из плана компании
CREATE TABLE IF NOT EXISTS team_goals (
  staff_id   INT PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  ftd        NUMERIC,
  ftd_sum    NUMERIC,
  deposits   NUMERIC,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Настройки Mini App, которые админ меняет в кабинете (например, ссылка кнопки «Попробовать демо» в Тренажёре)
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- monobank API (раздел «МоноБанк API», только админ): токен, счета и банки, операции из выписки
CREATE TABLE IF NOT EXISTS mono_settings (
  id            INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  token         TEXT,
  client_id     TEXT,
  client_name   TEXT,
  history_days  INT NOT NULL DEFAULT 90,
  use_webhook   BOOLEAN NOT NULL DEFAULT TRUE,
  hook_secret   TEXT,
  webhook_url   TEXT,
  webhook_ok    BOOLEAN NOT NULL DEFAULT FALSE,
  last_info_at  TIMESTAMPTZ,
  last_error    TEXT,
  error_at      TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ DEFAULT now(),
  updated_by    INT REFERENCES staff(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS mono_accounts (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,              -- account | jar
  title         TEXT,
  type          TEXT,
  currency_code INT,
  balance       BIGINT NOT NULL DEFAULT 0,  -- в копейках/центах
  credit_limit  BIGINT NOT NULL DEFAULT 0,
  goal          BIGINT,
  masked_pan    TEXT,
  iban          TEXT,
  bf_since      BIGINT,                     -- загрузка истории: от (unix-секунды)
  bf_cursor     BIGINT,                     -- загрузка истории: дошли до (идём от новых к старым)
  synced_to     BIGINT,                     -- последняя дозагрузка новых операций (unix-секунды)
  synced_at     TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mono_tx (
  id               TEXT PRIMARY KEY,
  account_id       TEXT NOT NULL,
  time             TIMESTAMPTZ NOT NULL,
  description      TEXT,
  comment          TEXT,
  counter_name     TEXT,
  amount           BIGINT NOT NULL,         -- в валюте счёта, копейки; плюс = пополнение
  operation_amount BIGINT,
  currency_code    INT,
  balance          BIGINT,
  hold             BOOLEAN,
  mcc              INT,
  created_at       TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mono_tx_time ON mono_tx (time DESC);
CREATE INDEX IF NOT EXISTS mono_tx_acc ON mono_tx (account_id, time DESC);
-- monobank: скрытые в списке счета и счёт, за которым следим в плитке «Общий баланс»
ALTER TABLE mono_accounts ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE mono_settings ADD COLUMN IF NOT EXISTS watch_account TEXT;
-- monobank: несколько подключений (вкладки в разделе «МоноБанк API»: мой счёт, жены, мамы...). Прежнее подключение становится вкладкой 1
ALTER TABLE mono_settings DROP CONSTRAINT IF EXISTS mono_settings_id_check;
ALTER TABLE mono_settings ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE mono_settings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
CREATE SEQUENCE IF NOT EXISTS mono_settings_id_seq OWNED BY mono_settings.id;
SELECT setval('mono_settings_id_seq', (SELECT coalesce(max(id), 1) FROM mono_settings), (SELECT count(*) > 0 FROM mono_settings));
ALTER TABLE mono_settings ALTER COLUMN id SET DEFAULT nextval('mono_settings_id_seq');
ALTER TABLE mono_accounts ADD COLUMN IF NOT EXISTS profile_id INT NOT NULL DEFAULT 1;
ALTER TABLE mono_tx ADD COLUMN IF NOT EXISTS profile_id INT NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS mono_accounts_profile ON mono_accounts (profile_id);
CREATE INDEX IF NOT EXISTS mono_tx_profile ON mono_tx (profile_id, time DESC);
CREATE UNIQUE INDEX IF NOT EXISTS mono_settings_hook ON mono_settings (hook_secret) WHERE hook_secret IS NOT NULL;

-- Медиа по командам: у каждой команды (тимлидера) свои трейдеры и каналы, новости и отзывы.
-- Основная команда: органика, клиенты по ссылкам админов и клиенты стримеров без тимлидера. Прежнее медиа переходит в Основную
CREATE TABLE IF NOT EXISTS media_teams (
  id          SERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  teamlead_id INT REFERENCES staff(id) ON DELETE SET NULL,
  is_main     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS media_teams_main ON media_teams (is_main) WHERE is_main;
CREATE UNIQUE INDEX IF NOT EXISTS media_teams_lead ON media_teams (teamlead_id) WHERE teamlead_id IS NOT NULL;
INSERT INTO media_teams (title, is_main) SELECT 'Основная', TRUE WHERE NOT EXISTS (SELECT 1 FROM media_teams WHERE is_main);
ALTER TABLE media_items ADD COLUMN IF NOT EXISTS team_id INT REFERENCES media_teams(id) ON DELETE CASCADE;
ALTER TABLE news ADD COLUMN IF NOT EXISTS team_id INT REFERENCES media_teams(id) ON DELETE CASCADE;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS team_id INT REFERENCES media_teams(id) ON DELETE CASCADE;
UPDATE media_items SET team_id = (SELECT id FROM media_teams WHERE is_main) WHERE team_id IS NULL;
UPDATE news SET team_id = (SELECT id FROM media_teams WHERE is_main) WHERE team_id IS NULL;
UPDATE reviews SET team_id = (SELECT id FROM media_teams WHERE is_main) WHERE team_id IS NULL;
CREATE INDEX IF NOT EXISTS media_items_team ON media_items (team_id);
CREATE INDEX IF NOT EXISTS news_team ON news (team_id, id DESC);
CREATE INDEX IF NOT EXISTS reviews_team ON reviews (team_id, status, created_at DESC);

-- Розыгрыши (Mini App, только админ): среди кого, призы по местам, кто выпал и забрал ли бонус за 15 секунд
CREATE TABLE IF NOT EXISTS giveaways (
  id         SERIAL PRIMARY KEY,
  created_by BIGINT,
  groups     TEXT[] NOT NULL,             -- newbie (новые и зарегистрированные) | ftd | active
  prizes     NUMERIC[] NOT NULL,          -- приз за каждое место, $
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS giveaway_draws (
  id          SERIAL PRIMARY KEY,
  giveaway_id INT NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE,
  place       INT NOT NULL,
  tg_id       BIGINT NOT NULL,
  prize       NUMERIC NOT NULL,
  drawn_at    TIMESTAMPTZ DEFAULT now(),
  sent_at     TIMESTAMPTZ,
  deadline    TIMESTAMPTZ,
  claimed_at  TIMESTAMPTZ,
  msg_id      BIGINT
);
CREATE INDEX IF NOT EXISTS giveaway_draws_gw ON giveaway_draws (giveaway_id);

-- Лид заблокировал бота: статус становится «Отвал», а прежний запоминается и возвращается, когда лид снова нажмёт /start
ALTER TABLE leads ADD COLUMN IF NOT EXISTS status_before_block TEXT;

-- Третья гифка «Пропуск» (упал процент, сигнал пропускаем)
ALTER TABLE signal_gifs DROP CONSTRAINT IF EXISTS signal_gifs_kind_check;
ALTER TABLE signal_gifs ADD CONSTRAINT signal_gifs_kind_check CHECK (kind IN ('win','loss','skip'));
ALTER TABLE signals DROP CONSTRAINT IF EXISTS signals_gif_kind_check;
ALTER TABLE signals ADD CONSTRAINT signals_gif_kind_check CHECK (gif_kind IN ('win','loss','skip'));

-- Откуда пришёл лид без ссылки стримера: 'site' — кнопка «Открыть бота» на сайте (иначе органика miniapp-org)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS origin TEXT;

-- Медиа команды: показывать ли блок «Наши трейдеры» и уведомления об эфирах (плашка «Сейчас в эфире», LIVE на аватарках)
ALTER TABLE media_teams ADD COLUMN IF NOT EXISTS show_traders BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE media_teams ADD COLUMN IF NOT EXISTS show_live BOOLEAN NOT NULL DEFAULT TRUE;

-- Ссылка на менеджера в Telegram, как её вписали в «Сотрудниках» (например https://t.me/ник). Ник для показа берётся из неё
ALTER TABLE staff ADD COLUMN IF NOT EXISTS tg_link TEXT;

-- Новость может вести на полный пост (ссылка необязательная): в Mini App под текстом «…читать продолжение»
ALTER TABLE news ADD COLUMN IF NOT EXISTS url TEXT;

-- Чат просмотрен: когда и кто из команды (стример, тимлид или владелец лида) последним открыл переписку
ALTER TABLE leads ADD COLUMN IF NOT EXISTS chat_seen_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS chat_seen_by INT REFERENCES staff(id) ON DELETE SET NULL;

-- Ссылка с владельцем «Случайно»: новые лиды раздаются по очереди сотрудникам из списка (link_pool).
-- За день (по Киеву) каждый получает по одному, начиная с лучшего (больше часов в эфире за месяц, потом больше FTD), затем круг повторяется
ALTER TABLE links ADD COLUMN IF NOT EXISTS rotate BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS link_pool (
  link_id  INT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  PRIMARY KEY (link_id, staff_id)
);
CREATE TABLE IF NOT EXISTS link_assign (
  id       SERIAL PRIMARY KEY,
  link_id  INT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  tg_id    BIGINT,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS link_assign_day ON link_assign (link_id, at);

-- Органика (лиды без ссылки стримера): кому их отдавать. kind: 'org' — нашёл бота сам (miniapp-org), 'site' — кнопка на сайте.
-- mode: none — не закреплять (забирает первый ответивший), owner — одному сотруднику, random — по очереди из списка (как у ссылок «Случайно»)
CREATE TABLE IF NOT EXISTS organic_settings (
  kind     TEXT PRIMARY KEY CHECK (kind IN ('org','site')),
  mode     TEXT NOT NULL DEFAULT 'none' CHECK (mode IN ('none','owner','random')),
  owner_id INT REFERENCES staff(id) ON DELETE SET NULL,
  pool     INT[] NOT NULL DEFAULT '{}'
);
INSERT INTO organic_settings (kind) VALUES ('org'), ('site') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS organic_assign (
  id       SERIAL PRIMARY KEY,
  kind     TEXT NOT NULL,
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  tg_id    BIGINT,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS organic_assign_day ON organic_assign (kind, at);

-- Реферальная программа: лид приглашает друзей по своей ссылке (t.me/<бот>?start=ref_<код>).
-- Друг закрепляется за тем же трейдером. После первого депозита друга (открылся доступ) пригласившему $5 на баланс, трейдеру $3 бонусом в зарплату
ALTER TABLE leads ADD COLUMN IF NOT EXISTS referrer_id BIGINT;
CREATE INDEX IF NOT EXISTS leads_referrer ON leads (referrer_id) WHERE referrer_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS referral_rewards (
  tg_id         BIGINT PRIMARY KEY REFERENCES leads(tg_id) ON DELETE CASCADE, -- приглашённый друг
  referrer_id   BIGINT NOT NULL,                                             -- кто пригласил
  owner_id      INT REFERENCES staff(id) ON DELETE SET NULL,                 -- трейдер, которому бонус
  lead_amount   NUMERIC(12,2) NOT NULL,
  staff_amount  NUMERIC(12,2) NOT NULL DEFAULT 0,
  adjustment_id INT REFERENCES staff_adjustments(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_rewards_ref ON referral_rewards (referrer_id);
CREATE TABLE IF NOT EXISTS referral_payouts (
  id            SERIAL PRIMARY KEY,
  tg_id         BIGINT NOT NULL REFERENCES leads(tg_id) ON DELETE CASCADE,
  amount        NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method        TEXT NOT NULL CHECK (method IN ('pocket','usdt')),           -- торговый счёт Pocket Option или USDT BEP20
  wallet        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','rejected')),
  reject_reason TEXT,
  decided_by    INT REFERENCES staff(id) ON DELETE SET NULL,
  decided_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referral_payouts_lead ON referral_payouts (tg_id);
-- Обмен реферального баланса на Hunter Points: запись выплаты method = 'points' (сразу paid), в выплаты клиентам деньгами не входит
ALTER TABLE referral_payouts DROP CONSTRAINT IF EXISTS referral_payouts_method_check;
ALTER TABLE referral_payouts ADD CONSTRAINT referral_payouts_method_check CHECK (method IN ('pocket','usdt','points'));
-- Hunter Points (points.ts): продукты магазина, заказы клиентов, ручные начисления и обмен реферальных $
CREATE TABLE IF NOT EXISTS points_items (
  id SERIAL PRIMARY KEY, icon TEXT NOT NULL DEFAULT '🎁', name TEXT NOT NULL, descr TEXT NOT NULL DEFAULT '',
  price INT NOT NULL, rank INT NOT NULL DEFAULT 0,      -- rank: с какого ранга (индекс в настройках) можно купить
  auto BOOLEAN NOT NULL DEFAULT false,                  -- true — выполняется сразу, без подтверждения команды
  active BOOLEAN NOT NULL DEFAULT true, sort INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS points_orders (
  id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, item_key TEXT NOT NULL, title TEXT NOT NULL, price INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), done_at TIMESTAMPTZ, done_by INT);
ALTER TABLE points_orders ADD COLUMN IF NOT EXISTS item_id INT;
ALTER TABLE points_orders ADD COLUMN IF NOT EXISTS answer TEXT;
CREATE INDEX IF NOT EXISTS points_orders_tg ON points_orders (tg_id);
CREATE TABLE IF NOT EXISTS points_adj (
  id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, hp INT NOT NULL, kind TEXT NOT NULL DEFAULT 'manual', -- manual | ref
  comment TEXT, usd NUMERIC(12,2), payout_id INT, created_by INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS points_adj_tg ON points_adj (tg_id);
-- Схема токенов (23.12): unit — tok (токены) | pts (поинты); NULL — прежние HP, не учитываются (кроме обмена рефералки — пересчитывается)
ALTER TABLE points_adj ADD COLUMN IF NOT EXISTS unit TEXT;
ALTER TABLE points_orders ADD COLUMN IF NOT EXISTS unit TEXT;
-- Несколько цен у продукта (24.12): [{label, price, rank}]; пусто — одна цена price/rank. price/rank продукта = наименьшие из вариантов
ALTER TABLE points_items ADD COLUMN IF NOT EXISTS opts JSONB NOT NULL DEFAULT '[]';
-- Колесо фортуны: продукт kind = 'wheel', подарки с вероятностями — prizes; каждый прокрут — строка в points_spins
ALTER TABLE points_items ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'item';
ALTER TABLE points_items ADD COLUMN IF NOT EXISTS prizes JSONB NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS points_spins (
  id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, item_id INT NOT NULL, price INT NOT NULL, title TEXT NOT NULL,
  prize_type TEXT NOT NULL, prize_name TEXT NOT NULL, prize_icon TEXT NOT NULL DEFAULT '', tokens INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS points_spins_tg ON points_spins (tg_id);
ALTER TABLE points_orders ADD COLUMN IF NOT EXISTS spin_id INT;
-- Ставки реферальной программы (Подключение → Рефералы): сколько пригласившему и сколько трейдеру за друга с первым депозитом
ALTER TABLE connect_settings ADD COLUMN IF NOT EXISTS ref_lead NUMERIC(12,2) NOT NULL DEFAULT 5;
ALTER TABLE connect_settings ADD COLUMN IF NOT EXISTS ref_staff NUMERIC(12,2) NOT NULL DEFAULT 3;
ALTER TABLE connect_settings ADD COLUMN IF NOT EXISTS ref_min_payout NUMERIC(12,2) NOT NULL DEFAULT 50; -- минимальная сумма реферальной выплаты
-- Уведомление о новом сообщении в поддержку (группа команды, ветка): одно на лида, следующее только после «Закрыть чат»
ALTER TABLE leads ADD COLUMN IF NOT EXISTS chat_notified_at TIMESTAMPTZ;

-- Когда клиент открыл «Попробовать демо» в тренажёре: для пометки «демо» у лида, если в демо-ссылке нет своего кода кампании
ALTER TABLE leads ADD COLUMN IF NOT EXISTS demo_clicked_at TIMESTAMPTZ;

-- Язык клиента: выбирается при /start (или в Mini App). Пуши уходят на его языке, если у пуша есть английский текст
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lang TEXT;
-- Английские версии новостей и отзывов (пишет админ в Office). Пусто: клиентам с English показываем оригинал без перевода
ALTER TABLE news ADD COLUMN IF NOT EXISTS title_en TEXT NOT NULL DEFAULT '';
ALTER TABLE news ADD COLUMN IF NOT EXISTS body_en TEXT NOT NULL DEFAULT '';
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS body_en TEXT NOT NULL DEFAULT '';
-- Ответ команды на отзыв (виден в Mini App под отзывом)
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reply TEXT;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reply_en TEXT;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reply_at TIMESTAMPTZ;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS reply_by INT REFERENCES staff(id) ON DELETE SET NULL;
-- Виджет HUNTER TEAM для Pocket Option: личный ключ загрузчика, последняя загрузка, отключение из Office
ALTER TABLE leads ADD COLUMN IF NOT EXISTS widget_key TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS widget_used_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS widget_blocked BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS leads_widget_key ON leads (widget_key) WHERE widget_key IS NOT NULL;
-- Тема Mini App (light/dark), выбранная клиентом в профиле: одна на всех его устройствах
ALTER TABLE leads ADD COLUMN IF NOT EXISTS theme TEXT;
ALTER TABLE push_rules ADD COLUMN IF NOT EXISTS text_en TEXT NOT NULL DEFAULT '';
ALTER TABLE bot_replies ADD COLUMN IF NOT EXISTS text_en TEXT NOT NULL DEFAULT '';
ALTER TABLE push_templates ADD COLUMN IF NOT EXISTS text_en TEXT NOT NULL DEFAULT '';
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS text_en TEXT NOT NULL DEFAULT '';
ALTER TABLE connect_offers ADD COLUMN IF NOT EXISTS text_en TEXT NOT NULL DEFAULT '';

-- Админ смотрит Office глазами сотрудника: сессия админа работает от имени выбранного сотрудника
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS as_staff_id INT REFERENCES staff(id) ON DELETE SET NULL;

-- План команды тимлида: цель по регистрациям
ALTER TABLE team_goals ADD COLUMN IF NOT EXISTS regs NUMERIC;

-- «Разрешить новую регистрацию»: лид забыл доступ к аккаунту Pocket Option. Старый Pocket ID уходит в lead_pockets,
-- лид снова видит шаг 1; следующая регистрация становится основной и вторую регистрацию в статистику не добавляет
ALTER TABLE leads ADD COLUMN IF NOT EXISTS rereg_at TIMESTAMPTZ;

-- Все Pocket ID лида в карточку: из журнала постбеков (дубли регистраций с другим Pocket ID раньше терялись)
INSERT INTO lead_pockets (trader_id, tg_id)
SELECT DISTINCT ON (p.query->>'trader_id') p.query->>'trader_id', p.tg_id FROM postback_log p JOIN leads d ON d.tg_id = p.tg_id
 WHERE coalesce(p.query->>'trader_id', '') <> '' AND (p.result LIKE 'ok%' OR p.result LIKE 'дубль%')
   AND NOT EXISTS (SELECT 1 FROM leads x WHERE x.trader_id = p.query->>'trader_id')
 ORDER BY p.query->>'trader_id', p.created_at
ON CONFLICT DO NOTHING;

-- Повторная регистрация, пришедшая до того, как её стали считать: событие на её время (в статистику того дня)
INSERT INTO events (tg_id, type, amount, external_id, raw, created_at)
SELECT p.tg_id, 'reg', NULL, 'reg:' || p.tg_id || ':' || coalesce(p.query->>'trader_id', p.id::text), p.query, p.created_at
  FROM postback_log p
 WHERE p.result LIKE 'ok: новая регистрация (повторная, в статистику не добавлена)' AND p.tg_id IS NOT NULL
ON CONFLICT (external_id) DO NOTHING;

-- Журнал постбеков: повторная регистрация теперь в статистике; дубль регистрации с другим Pocket ID - это ещё один Pocket ID лида
-- (в том числе ставший основным: до него была регистрация с другим Pocket ID)
UPDATE postback_log SET result = 'ok: новая регистрация (повторная)' WHERE result = 'ok: новая регистрация (повторная, в статистику не добавлена)';
UPDATE postback_log p SET result = 'ok: ещё один Pocket ID лида, добавлен в карточку'
 WHERE p.result = 'дубль, пропущен' AND p.event = 'reg' AND coalesce(p.query->>'trader_id', '') <> ''
   AND (EXISTS (SELECT 1 FROM lead_pockets lp WHERE lp.trader_id = p.query->>'trader_id' AND lp.tg_id = p.tg_id)
        OR EXISTS (SELECT 1 FROM leads d WHERE d.tg_id = p.tg_id AND d.trader_id = p.query->>'trader_id'))
   AND NOT EXISTS (SELECT 1 FROM postback_log o WHERE o.id < p.id AND o.tg_id = p.tg_id AND o.query->>'trader_id' = p.query->>'trader_id')
   AND EXISTS (SELECT 1 FROM postback_log o WHERE o.id < p.id AND o.tg_id = p.tg_id AND o.event = 'reg' AND coalesce(o.query->>'trader_id', '') NOT IN ('', p.query->>'trader_id'));

-- Шаблоны ответов в «Чатах поддержки» (как быстрые ответы в Telegram для бизнеса): /команда -> текст.
-- Создают админ и тимлиды, пользуются все, кто отвечает в чатах
CREATE TABLE IF NOT EXISTS chat_templates (
  id         SERIAL PRIMARY KEY,
  shortcut   TEXT NOT NULL UNIQUE,
  body       TEXT NOT NULL,
  created_by INT REFERENCES staff(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Шаблон /аккаунт: добавляется один раз (если его потом удалят или изменят, не возвращается)
INSERT INTO chat_templates (shortcut, body)
SELECT 'аккаунт', 'У вас уже есть аккаунт Pocket Option? Тогда сделайте так:

1. Зайдите в «Профиль» на платформе, в самом низу нажмите «Удалить аккаунт», причина — «Хочу сменить партнёра».
2. Зарегистрируйте новый аккаунт по ссылке из нашего бота, на новую почту.
3. Пополните счёт, и бот подключит вас автоматически.

Мы официально сотрудничаем с платформой. Поэтому вы получите промокод на бонус к первому депозиту и бесплатный доступ к сигналам: сможете торговать вместе со мной, когда я в эфире 🙌'
 WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'tpl_seed_akkaunt')
ON CONFLICT (shortcut) DO NOTHING;
INSERT INTO app_settings (key, value) VALUES ('tpl_seed_akkaunt', '1') ON CONFLICT (key) DO NOTHING;

-- Шаблон /закрытие: добавляется один раз; {менеджер} при вставке заменяется на ник отвечающего
INSERT INTO chat_templates (shortcut, body)
SELECT 'закрытие', 'Спасибо за обращение! 🙌
Если появятся вопросы, пишите сюда в чат или мне напрямую: {менеджер}

Удачной торговли!'
 WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'tpl_seed_zakrytie')
ON CONFLICT (shortcut) DO NOTHING;
INSERT INTO app_settings (key, value) VALUES ('tpl_seed_zakrytie', '1') ON CONFLICT (key) DO NOTHING;

-- Закрытый чат: когда лид снова пишет, бот спрашивает «Нужна поддержка?» (не чаще раза в 10 минут)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS support_ask_at TIMESTAMPTZ;

-- Вопрос в закрытом чате без слова «поддержки» (если текст не меняли в Office)
UPDATE bot_replies SET text = 'Вам нужна помощь?' WHERE key = 'support_ask' AND text = 'Вам нужна помощь поддержки?';

-- Вопрос в закрытом чате: «Вам нужна помощь менеджера?» и кнопки «Да, нужна / Нет, спасибо» (если в Office не меняли)
UPDATE bot_replies SET text = 'Вам нужна помощь менеджера?', buttons = '[{"label": "Да, нужна", "label_en": "Yes, please", "type": "callback", "data": "support_yes", "style": "success", "inline": true}, {"label": "Нет, спасибо", "label_en": "No, thanks", "type": "callback", "data": "support_no"}]'::jsonb
 WHERE key = 'support_ask' AND text IN ('Вам нужна помощь?', 'Вам нужна помощь поддержки?');

-- Журнал лида: как пришёл (ссылка, кому и почему достался), кто взял, забрал или сменил владельца, блокировки, Pocket ID, доступ.
-- Показывается админу в карточке лида (значок «i»). Для старых лидов история дополняется из событий, раздач и сообщений
CREATE TABLE IF NOT EXISTS lead_log (
  id         BIGSERIAL PRIMARY KEY,
  tg_id      BIGINT NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  staff_id   INT REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_log_tg ON lead_log (tg_id, created_at);
-- Последнее закрытие чата из журнала лида (раньше «Поддержка» в Mini App сбрасывала chat_closed_at)
UPDATE leads d SET chat_closed_last = x.at
  FROM (SELECT tg_id, max(created_at) AS at FROM lead_log WHERE kind = 'chat' AND text LIKE '%закрыл чат' GROUP BY tg_id) x
 WHERE x.tg_id = d.tg_id AND (d.chat_closed_last IS NULL OR d.chat_closed_last < x.at);

-- Хеш IP клика по ссылке: если лид открыл Mini App кнопкой «Открыть» без «Старта», по нему находим ссылку, с которой он пришёл
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS ip_hash TEXT;
CREATE INDEX IF NOT EXISTS link_clicks_ip ON link_clicks (ip_hash, at) WHERE ip_hash IS NOT NULL;

-- Один раз: ноябрь 2026 — стримерам за друзей по реферальной системе $5 вместо $3 (и в зарплате, и в начислениях).
-- Ставка на будущее тоже $5. Закрытые месяцы не трогаются
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'ref_staff5_2026_11') THEN
    UPDATE connect_settings SET ref_staff = 5 WHERE id = 1 AND ref_staff = 3;
    IF NOT EXISTS (SELECT 1 FROM month_closes WHERE period = '2026-11') THEN
      UPDATE staff_adjustments a SET amount = 5
        FROM referral_rewards w
       WHERE a.id = w.adjustment_id AND w.staff_amount = 3
         AND to_char(w.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM') = '2026-11';
      UPDATE referral_rewards w SET staff_amount = 5
       WHERE w.staff_amount = 3 AND to_char(w.created_at AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM') = '2026-11';
    END IF;
    INSERT INTO app_settings (key, value) VALUES ('ref_staff5_2026_11', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Вторая ссылка на эфир (по желанию: ещё TikTok или YouTube). В уведомлении «в эфире» тогда две кнопки: LIVE 1 | LIVE 2
ALTER TABLE shift_reports ADD COLUMN IF NOT EXISTS stream_url2 TEXT;
-- Второй отчёт стримера (эфир параллельно с другого устройства): своя статистика; declared_min = 0, чтобы время не задваивало часы,
-- заявленная длительность — в extra_min; проверяющий при «Зачесть» может засчитать время (по умолчанию 0)
ALTER TABLE shift_reports ADD COLUMN IF NOT EXISTS extra BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shift_reports ADD COLUMN IF NOT EXISTS extra_min INT;

-- Клик из встроенного браузера TikTok (показали подсказку «Откройте в браузере»): по нему не считаем повторный клик из Safari / Chrome
ALTER TABLE link_clicks ADD COLUMN IF NOT EXISTS inapp TEXT;

-- Полная блокировка: лид не может даже написать в поддержку — бот молчит, сообщения не попадают в Office, Mini App закрыт без кнопки поддержки
ALTER TABLE leads ADD COLUMN IF NOT EXISTS ban_full BOOLEAN NOT NULL DEFAULT FALSE;

-- Подсказки в профиле Mini App показаны (нажал «Далее» или «Пропустить») — больше не показываем
ALTER TABLE leads ADD COLUMN IF NOT EXISTS profile_tour_at TIMESTAMPTZ;

-- Админ один раз пересмотрел подсказки профиля (кнопка «Показать подсказки ещё раз» исчезает)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS tour_replay_at TIMESTAMPTZ;

-- Подсказка «Это ваш профиль» на главной показана (нажал ✕, «Открыть» или аватарку) — больше не показываем
ALTER TABLE leads ADD COLUMN IF NOT EXISTS profile_hint_at TIMESTAMPTZ;

-- Подсказка «Это ваш профиль» показывалась поверх заставки загрузки — один раз сбрасываем, чтобы все увидели её уже после загрузки
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'profile_hint_reset_1') THEN
    UPDATE leads SET profile_hint_at = NULL WHERE profile_hint_at IS NOT NULL;
    INSERT INTO app_settings (key, value) VALUES ('profile_hint_reset_1', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Демонстрация новой воронки (анализ → регистрация → 3 учебных анализа на демо → пополнение) для админа и стримеров, один раз.
-- Регистрация и пополнение «приходят» сами через 5 секунд, настоящих постбеков и денег нет
ALTER TABLE leads ADD COLUMN IF NOT EXISTS funnel_demo JSONB;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS funnel_demo_done_at TIMESTAMPTZ;

-- Демонстрация воронки: добавили «Оценить сигнал» / «Пропустить» и ускорили анализ — один раз даём пройти заново
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'funnel_demo_reset_1') THEN
    UPDATE leads SET funnel_demo = NULL, funnel_demo_done_at = NULL WHERE lead_role IN ('admin', 'streamer');
    INSERT INTO app_settings (key, value) VALUES ('funnel_demo_reset_1', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Владелец просил пройти демонстрацию воронки ещё раз (с новой загрузкой и карточкой сигнала) — сброс админам
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'funnel_demo_reset_2') THEN
    UPDATE leads SET funnel_demo = NULL, funnel_demo_done_at = NULL WHERE lead_role = 'admin';
    INSERT INTO app_settings (key, value) VALUES ('funnel_demo_reset_2', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Тест новой воронки: админы и стримеры проходят демонстрацию заново (последняя версия: загрузка анализа, карточка сигнала под замком)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'funnel_demo_reset_3') THEN
    UPDATE leads SET funnel_demo = NULL, funnel_demo_done_at = NULL WHERE lead_role IN ('admin', 'streamer');
    INSERT INTO app_settings (key, value) VALUES ('funnel_demo_reset_3', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Новая воронка для всех клиентов: «Получить анализ» → регистрация → 3 учебных анализа (до пополнения) → пополнение.
-- funnel_reg_at — клиент выбрал регион и ушёл регистрироваться (экран «Ожидаем регистрацию»); signals.trial — учебный анализ до пополнения
ALTER TABLE leads ADD COLUMN IF NOT EXISTS funnel_reg_at TIMESTAMPTZ;
ALTER TABLE signals ADD COLUMN IF NOT EXISTS trial BOOLEAN NOT NULL DEFAULT false;

-- Проверка готовой воронки: админы и стримеры ещё раз проходят демонстрацию (один раз)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'funnel_demo_reset_4') THEN
    UPDATE leads SET funnel_demo = NULL, funnel_demo_done_at = NULL WHERE lead_role IN ('admin', 'streamer');
    INSERT INTO app_settings (key, value) VALUES ('funnel_demo_reset_4', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- «Вы в команде Hunter Team!» — праздничное окно один раз после пополнения (закрыл «Получить первый сигнал» — больше не показываем).
-- Кто уже с доступом на момент запуска — окно не увидит (разовая отметка)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS welcome_at TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'welcome_init_1') THEN
    UPDATE leads SET welcome_at = now() WHERE access AND welcome_at IS NULL;
    INSERT INTO app_settings (key, value) VALUES ('welcome_init_1', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Ещё одна проверка воронки (с окном «Вы в команде»): админы и стримеры проходят демонстрацию заново, один раз
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'funnel_demo_reset_5') THEN
    UPDATE leads SET funnel_demo = NULL, funnel_demo_done_at = NULL WHERE lead_role IN ('admin', 'streamer');
    INSERT INTO app_settings (key, value) VALUES ('funnel_demo_reset_5', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Каждое событие (рег, FTD, додеп, вывод, комиссия) знает свой Pocket ID: карточка лида и доступ считаются по основному Pocket ID,
-- у старого аккаунта своя история. Разово заполняем из постбека, а где Pocket ID не пришёл — основным/первым Pocket ID лида
ALTER TABLE events ADD COLUMN IF NOT EXISTS pocket TEXT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'events_pocket_1') THEN
    UPDATE events SET pocket = nullif(raw->>'trader_id', '') WHERE pocket IS NULL AND type <> 'start';
    UPDATE events e SET pocket = coalesce(d.trader_id, (SELECT lp.trader_id FROM lead_pockets lp WHERE lp.tg_id = e.tg_id ORDER BY lp.created_at LIMIT 1))
      FROM leads d WHERE d.tg_id = e.tg_id AND e.pocket IS NULL AND e.type <> 'start';
    INSERT INTO app_settings (key, value) VALUES ('events_pocket_1', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS events_tg_pocket ON events (tg_id, pocket);

-- Ещё раз проверка воронки: только админы проходят демонстрацию заново, один раз
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'funnel_demo_reset_6') THEN
    UPDATE leads SET funnel_demo = NULL, funnel_demo_done_at = NULL WHERE lead_role = 'admin';
    INSERT INTO app_settings (key, value) VALUES ('funnel_demo_reset_6', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Аналитики эфиры не ведут: убрать из списка «Стримеры» (флаг streams мог остаться от роли «Админ»)
UPDATE staff SET streams = FALSE WHERE role IN ('analyst','buyer') AND streams;

-- Разовая правка по просьбе владельца: лид 5486051598 (Александр) пришёл по ссылке Дарьи, а записан на ссылку kemran
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'fix_link_5486051598') THEN
    IF EXISTS (SELECT 1 FROM links WHERE slug = 'daria') THEN
      UPDATE leads SET link_id = (SELECT id FROM links WHERE slug = 'daria') WHERE tg_id = 5486051598;
      INSERT INTO lead_log (tg_id, kind, text) SELECT 5486051598, 'owner', 'Ссылка исправлена вручную (по просьбе владельца): kemran → daria' WHERE EXISTS (SELECT 1 FROM leads WHERE tg_id = 5486051598);
    END IF;
    INSERT INTO app_settings (key, value) VALUES ('fix_link_5486051598', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Ускорение списка «Лиды» и дашборда: даты этапов ищутся по лиду, типу события и времени
CREATE INDEX IF NOT EXISTS events_tg_type ON events (tg_id, type, created_at);

-- Разовая правка по просьбе владельца: лид 1524772374 (Алина) у Лизы, а записан на ссылку kemran — ставим ссылку его владельца (Лизы).
-- Ссылка Лизы: со слагом liza, иначе первая ссылка владельца лида
DO $$
DECLARE nl int; ol text; nn text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'fix_link_1524772374') THEN
    SELECT l.id, l.slug INTO nl, nn FROM leads d JOIN links l ON l.owner_id = d.owner_id
     WHERE d.tg_id = 1524772374 ORDER BY (l.slug = 'liza') DESC, l.parent_id IS NOT NULL, l.id LIMIT 1;
    SELECT l.slug INTO ol FROM leads d LEFT JOIN links l ON l.id = d.link_id WHERE d.tg_id = 1524772374;
    IF nl IS NOT NULL AND ol IS DISTINCT FROM nn THEN
      UPDATE leads SET link_id = nl WHERE tg_id = 1524772374;
      INSERT INTO lead_log (tg_id, kind, text) VALUES (1524772374, 'owner', 'Ссылка исправлена вручную (по просьбе владельца): ' || coalesce(ol, '—') || ' → ' || nn);
    END IF;
    INSERT INTO app_settings (key, value) VALUES ('fix_link_1524772374', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;
-- Разово (24.12, по просьбе владельца): тестовый аккаунт владельца 7505464895 — оставить только Pocket ID 140374209.
-- Удаляются прочие Pocket ID и их события; тестовые события без Pocket ID переносятся на 140374209
DO $$
DECLARE n int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'fix_pockets_7505464895') THEN
    IF EXISTS (SELECT 1 FROM leads WHERE tg_id = 7505464895 AND trader_id = '140374209') THEN
      DELETE FROM events WHERE tg_id = 7505464895 AND type <> 'start' AND pocket IS NOT NULL AND pocket <> '140374209';
      GET DIAGNOSTICS n = ROW_COUNT;
      DELETE FROM lead_pockets WHERE tg_id = 7505464895 AND trader_id <> '140374209';
      UPDATE events SET pocket = '140374209' WHERE tg_id = 7505464895 AND type <> 'start' AND pocket IS NULL;
      INSERT INTO lead_log (tg_id, kind, text) VALUES (7505464895, 'pocket', 'Удалены лишние Pocket ID (по просьбе владельца), событий удалено: ' || n || '; основной — 140374209');
    END IF;
    INSERT INTO app_settings (key, value) VALUES ('fix_pockets_7505464895', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Бонус по промокоду менеджера (текст для Mini App, например «+60% к депозиту от $50»)
ALTER TABLE staff ADD COLUMN IF NOT EXISTS po_promo_note TEXT;

-- Разово: бонус по промокоду всем сотрудникам (у кого ещё не заполнен)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'promo_note_all_1') THEN
    UPDATE staff SET po_promo_note = '+60% к депозиту от $50' WHERE po_promo_note IS NULL OR po_promo_note = '';
    INSERT INTO app_settings (key, value) VALUES ('promo_note_all_1', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Шаблон «Новый сигнал»: вторая картинка для сигнала «вниз» (photo — «вверх»; если второй нет, photo для обоих)
ALTER TABLE push_templates ADD COLUMN IF NOT EXISTS photo_down BYTEA;
ALTER TABLE push_templates ADD COLUMN IF NOT EXISTS photo_down_type TEXT;

-- Штрафы по чатам поддержки (chatfines.ts): один штраф на случай; noreply после ответа команды ещё нет — чат открыт всем стримерам
CREATE TABLE IF NOT EXISTS chat_fines (
  id SERIAL PRIMARY KEY, kind TEXT NOT NULL, msg_id BIGINT NOT NULL, tg_id BIGINT NOT NULL, staff_id INT NOT NULL,
  adjustment_id INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (kind, msg_id));

-- ERP: реферальная программа для сотрудников (erp.ts). Один новичок — одна пара; метки начислений и id бонусов
CREATE TABLE IF NOT EXISTS erp_pairs (
  id SERIAL PRIMARY KEY,
  referrer_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  newbie_id INT NOT NULL UNIQUE REFERENCES staff(id) ON DELETE CASCADE,
  start_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by INT REFERENCES staff(id) ON DELETE SET NULL,
  adapt_done_at TIMESTAMPTZ, ad_hours_adj INT, ad_ftd_adj INT,
  ref_paid_at TIMESTAMPTZ, ref_adj INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());

-- Второй отчёт: время идёт в общие часы (решение владельца 10.12). Отчёты, поданные раньше с 0 минут, исправляются разово
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'extra_min_fix_1') THEN
    UPDATE shift_reports SET declared_min = extra_min WHERE extra AND declared_min = 0 AND extra_min IS NOT NULL;
    UPDATE shift_reports s SET approved_min = s.extra_min WHERE s.extra AND s.status = 'approved' AND s.approved_min = 0 AND s.extra_min IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM month_closes c WHERE c.period = to_char(s.day, 'YYYY-MM'));
    INSERT INTO app_settings (key, value) VALUES ('extra_min_fix_1', '1') ON CONFLICT (key) DO NOTHING;
  END IF;
END $$;

-- Коды Pocket: секреты 2FA аккаунтов Pocket Option (зашифрованы ключом CODES_KEY сервера), кто кому назначен, журнал просмотров
CREATE TABLE IF NOT EXISTS pocket_codes (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  algo TEXT NOT NULL DEFAULT 'sha1',
  digits INT NOT NULL DEFAULT 6,
  period INT NOT NULL DEFAULT 30,
  staff_id INT REFERENCES staff(id) ON DELETE SET NULL,
  sort INT NOT NULL DEFAULT 0,
  created_by INT REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pocket_code_log (
  id BIGSERIAL PRIMARY KEY,
  code_id INT REFERENCES pocket_codes(id) ON DELETE SET NULL,
  staff_id INT REFERENCES staff(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  label TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pocket_code_log_at ON pocket_code_log (at DESC);

-- Коды Pocket: до какого времени открыты в этой сессии входа (переживает перезапуск сервера)
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pcodes_until TIMESTAMPTZ;

-- Индивидуальный план стримера на месяц (только для зарплаты тимлида: выполнил ли стример план часов / FTD). Пусто — общий план
CREATE TABLE IF NOT EXISTS streamer_goals (
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  hours NUMERIC(8,2),
  ftd INT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, period)
);

-- «Аккаунты ТТ» (24.12, только владелец): аккаунты TikTok; пароли и ref token зашифрованы (CODES_KEY), код входа — из почты Outlook
CREATE TABLE IF NOT EXISTS tt_accounts (
  id          SERIAL PRIMARY KEY,
  email       TEXT NOT NULL,
  email_pass  TEXT,
  login       TEXT,
  pass        TEXT,
  refresh     TEXT,
  client_id   TEXT,
  sort        INT NOT NULL DEFAULT 0,
  last_code   TEXT,
  last_code_at TIMESTAMPTZ,
  created_by  INT,
  created_at  TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE tt_accounts ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'new';
-- Статус «В работе» убран; аккаунты в работе считаем выданными стримеру
UPDATE tt_accounts SET status = 'assigned' WHERE status = 'working';
ALTER TABLE tt_accounts ADD COLUMN IF NOT EXISTS followers INT;
ALTER TABLE tt_accounts ADD COLUMN IF NOT EXISTS avatar TEXT;
ALTER TABLE tt_accounts ADD COLUMN IF NOT EXISTS profile_at TIMESTAMPTZ;
ALTER TABLE tt_accounts ADD COLUMN IF NOT EXISTS assigned_to INT;
CREATE TABLE IF NOT EXISTS tt_status_log (
  id         SERIAL PRIMARY KEY,
  account_id INT NOT NULL,
  status     TEXT NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  by_staff   INT
);
CREATE INDEX IF NOT EXISTS tt_status_log_acc ON tt_status_log(account_id);

CREATE TABLE IF NOT EXISTS tt_proxies (
  id          SERIAL PRIMARY KEY,
  type        TEXT,
  scheme      TEXT,
  login       TEXT,
  pass        TEXT,
  ip          TEXT,
  port        INT,
  country     TEXT,
  assigned_to INT,
  expires_at  TIMESTAMPTZ,
  notified    SMALLINT NOT NULL DEFAULT 0,
  sort        INT NOT NULL DEFAULT 0,
  created_by  INT,
  created_at  TIMESTAMPTZ DEFAULT now()
);

-- Баланс клиента в $ (24.12): рефералы + денежные призы колеса (points_spins.usd) − выводы и обмены (referral_payouts)
ALTER TABLE points_spins ADD COLUMN IF NOT EXISTS usd NUMERIC(12,2) NOT NULL DEFAULT 0;
-- Бесплатный прокрут раз в 24 часа: free у прокрута — был бесплатным, free у колеса — включён ли
ALTER TABLE points_spins ADD COLUMN IF NOT EXISTS free BOOLEAN NOT NULL DEFAULT false;
-- Подарок «Прокруты» (25.12): spins — сколько бесплатных прокрутов выиграно, bonus — этот прокрут сделан за выигранный
ALTER TABLE points_spins ADD COLUMN IF NOT EXISTS spins INT NOT NULL DEFAULT 0;
ALTER TABLE points_spins ADD COLUMN IF NOT EXISTS bonus BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE points_items ADD COLUMN IF NOT EXISTS free BOOLEAN NOT NULL DEFAULT true;
-- Токены за друга с первым депозитом (вместе с $): ставка и сколько начислено; за прежних друзей не начисляются
ALTER TABLE connect_settings ADD COLUMN IF NOT EXISTS ref_tok INT NOT NULL DEFAULT 30;
ALTER TABLE referral_rewards ADD COLUMN IF NOT EXISTS tokens INT NOT NULL DEFAULT 0;
-- Промокоды магазина: клиент вводит код в Mini App и получает токены, каждый код — один раз на клиента
CREATE TABLE IF NOT EXISTS promo_codes (
  id SERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, tokens INT NOT NULL CHECK (tokens > 0),
  max_uses INT, expires_at TIMESTAMPTZ, active BOOLEAN NOT NULL DEFAULT true, note TEXT NOT NULL DEFAULT '',
  created_by INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS promo_uses (
  code_id INT NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE, tg_id BIGINT NOT NULL, tokens INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (code_id, tg_id));
CREATE INDEX IF NOT EXISTS promo_uses_tg ON promo_uses (tg_id);
-- Удалённые промокоды и запросы магазина только скрываются из Office: на них держатся балансы токенов клиентов. sold_from — с какого момента считать «Куплено»
ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE points_orders ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE points_orders ADD COLUMN IF NOT EXISTS hidden_by INT;
ALTER TABLE points_items ADD COLUMN IF NOT EXISTS sold_from TIMESTAMPTZ;
-- Обработанная выплата, убранная из списка «Запросы» (баланс и бухгалтерия её считают)
ALTER TABLE referral_payouts ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE referral_payouts ADD COLUMN IF NOT EXISTS hidden_by INT;
-- Разово: минимальный вывод $25 (решение владельца 24.12); дальше меняется в Подключение → Рефералы
UPDATE connect_settings SET ref_min_payout = 25 WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'min_payout_25');
INSERT INTO app_settings (key, value) VALUES ('min_payout_25', '1') ON CONFLICT (key) DO NOTHING;

-- Токены за первый отзыв клиента: одна строка на клиента, остаётся и после удаления отзыва. Кто уже публиковался до запуска — tokens 0 (повторные не оплачиваются)
CREATE TABLE IF NOT EXISTS review_rewards (
  tg_id      BIGINT PRIMARY KEY REFERENCES leads(tg_id) ON DELETE CASCADE,
  tokens     INT NOT NULL,
  photo      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO review_rewards (tg_id, tokens)
  SELECT DISTINCT tg_id, 0 FROM reviews WHERE tg_id IS NOT NULL AND NOT by_admin AND status = 'published'
     AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'review_rewards_1') ON CONFLICT DO NOTHING;
INSERT INTO app_settings (key, value) VALUES ('review_rewards_1', '1') ON CONFLICT (key) DO NOTHING;

-- Доступ по акции — на 1 месяц: до какого числа открыт (NULL — без срока), когда напомнили, когда закрыт по сроку
ALTER TABLE leads ADD COLUMN IF NOT EXISTS access_until TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS access_warned_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS access_ended_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS leads_access_until ON leads (access_until) WHERE access_until IS NOT NULL;

-- Подарок за каждый день (29.12): забрали подарок дня. n — день серии 1–7, tokens — токены дней 1–6, spin_id — что выпало в мистическом боксе (строка points_spins с box)
CREATE TABLE IF NOT EXISTS daily_claims (
  tg_id BIGINT NOT NULL, day DATE NOT NULL, n INT NOT NULL, tokens INT NOT NULL DEFAULT 0, spin_id INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tg_id, day)
);
ALTER TABLE points_spins ADD COLUMN IF NOT EXISTS box BOOLEAN NOT NULL DEFAULT false;
