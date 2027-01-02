import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { connect as tlsConnect } from 'node:tls';
import { db } from './db.js';
import type { Role } from './auth.js';
import { encrypt, decrypt } from './pcodes.js';

/**
 * «Аккаунты ТТ» (24.12, пока только у владельца): аккаунты TikTok, выданные строкой
 * «email | emailpass | login | pass | ref token | client ID». Пароли и ref token хранятся зашифрованными (CODES_KEY, как «Коды Pocket»).
 * Код входа TikTok сервер достаёт из почты Outlook/Hotmail по ref token и client ID: сначала Microsoft Graph,
 * если токен не даёт Graph — IMAP (XOAUTH2). Microsoft может выдать новый ref token — он сохраняется.
 */

/** Владелец: сотрудник с ником r1654, а если такого нет — первый админ */
export async function ownerId(): Promise<number | null> {
  const o = (await db.query(
    `SELECT id FROM staff WHERE lower(coalesce(tg_username,'')) IN ('r1654','@r1654')
      UNION ALL (SELECT id FROM staff WHERE role = 'admin' ORDER BY id LIMIT 1) LIMIT 1`,
  )).rows[0];
  return o ? Number(o.id) : null;
}

type Parsed = { email: string; emailPass: string; login: string; pass: string; refresh: string; clientId: string };
export function parseTt(text: string): { ok: Parsed[]; bad: number } {
  const ok: Parsed[] = [];
  let bad = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const p = line.split('|').map((x) => x.trim());
    if (p.length < 6 || !/@/.test(p[0])) { bad++; continue; }
    // Если в пароле ТТ есть «|», лишние части склеиваем обратно в пароль
    const clientId = p[p.length - 1], refresh = p[p.length - 2];
    ok.push({ email: p[0], emailPass: p[1], login: p[2], pass: p.slice(3, p.length - 2).join('|'), refresh, clientId });
  }
  return { ok, bad };
}

// ---------- Прокси ----------
type ParsedProxy = { type: string; scheme: string; login: string; pass: string; ip: string; port: number; country: string };
/** Прокси строками: строка «# <тип>» задаёт тип для идущих ниже, строка «scheme://login:pass@ip:port CC» — сам прокси */
export function parseProxy(text: string): { ok: ParsedProxy[]; bad: number } {
  const ok: ParsedProxy[] = [];
  let bad = 0, label = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) { label = line.replace(/^#+\s*/, '').trim(); continue; }
    const m = line.match(/^(socks5|socks4|https?):\/\/([^:@\s]+):([^@\s]+)@([^:\s]+):(\d+)(?:\s+(\S+))?$/i);
    if (!m) { bad++; continue; }
    const country = (m[6] || '').trim() || (label.match(/\b([A-Z]{2})\b\s*$/)?.[1] ?? '');
    ok.push({ type: label || 'Proxy', scheme: m[1].toLowerCase(), login: m[2], pass: m[3], ip: m[4], port: Number(m[5]), country });
  }
  return { ok, bad };
}

// ---------- Почта ----------
type Mail = { at: Date; subject: string; text: string; from: string };
/** Понятный текст ошибки Microsoft без служебных Trace ID / Timestamp */
function msErr(d: string): string {
  if (/AADSTS70000|AADSTS700082|AADSTS70008|invalid_grant/i.test(d)) return 'ref token недействителен или устарел (нужна новая строка аккаунта)';
  if (/AADSTS700016|AADSTS7000215|client/i.test(d) && /AADSTS7000/i.test(d)) return 'неверный client ID';
  if (/AADSTS65001|consent|scope/i.test(d)) return 'у токена нет нужного доступа к почте';
  return d.replace(/\s*Trace ID:[\s\S]*$/, '');
}
const tokCache = new Map<string, { t: string; exp: number }>();

async function accessToken(id: number, scope: string): Promise<string> {
  const key = id + ' ' + scope;
  const c = tokCache.get(key);
  if (c && c.exp > Date.now() + 60_000) return c.t;
  const r = (await db.query('SELECT refresh, client_id FROM tt_accounts WHERE id = $1', [id])).rows[0];
  if (!r?.refresh) throw new Error('Нет ref token');
  const body = new URLSearchParams({ client_id: r.client_id, grant_type: 'refresh_token', refresh_token: decrypt(r.refresh), scope });
  // Личные ящики Outlook/Hotmail — адрес /consumers; если не подошёл — /common
  type Tok = { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
  let res!: Response, j: Tok = {};
  for (const tenant of ['consumers', 'common']) {
    res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(20_000),
    });
    j = (await res.json().catch(() => ({}))) as Tok;
    if (j.access_token) break;
  }
  if (!j.access_token) throw new Error('Microsoft не дал доступ к почте: ' + msErr(j.error_description?.split('\n')[0] || j.error || String(res.status)));
  if (j.refresh_token) await db.query('UPDATE tt_accounts SET refresh = $2 WHERE id = $1', [id, encrypt(j.refresh_token)]);
  tokCache.set(key, { t: j.access_token, exp: Date.now() + (j.expires_in ?? 3000) * 1000 });
  return j.access_token;
}

const strip = (h: string) => h.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#?\w+;/g, ' ').replace(/\s+/g, ' ');

async function graphMails(id: number): Promise<Mail[]> {
  const t = await accessToken(id, 'https://graph.microsoft.com/Mail.Read offline_access');
  const res = await fetch('https://graph.microsoft.com/v1.0/me/messages?$top=25&$orderby=receivedDateTime desc&$select=subject,from,receivedDateTime,bodyPreview,body', {
    headers: { authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as { value?: { subject?: string; receivedDateTime: string; bodyPreview?: string; body?: { content?: string }; from?: { emailAddress?: { address?: string; name?: string } } }[]; error?: { message?: string } };
  if (!j.value) throw new Error('Graph: ' + (j.error?.message || res.status));
  return j.value.map((m) => ({
    at: new Date(m.receivedDateTime), subject: m.subject ?? '',
    from: (m.from?.emailAddress?.address ?? '') + ' ' + (m.from?.emailAddress?.name ?? ''),
    text: (m.bodyPreview ?? '') + ' ' + strip(m.body?.content ?? ''),
  }));
}

function decodeQP(s: string): string {
  return s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/** IMAP через XOAUTH2: письма от TikTok во «Входящих» и «Нежелательной почте» */
async function imapMails(id: number, email: string): Promise<Mail[]> {
  const t = await accessToken(id, 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access');
  const sock = tlsConnect({ host: 'outlook.office365.com', port: 993, servername: 'outlook.office365.com' });
  sock.setTimeout(25_000);
  let buf = '';
  let wait: { tag: string; res: (s: string) => void; rej: (e: Error) => void } | null = null;
  const check = () => {
    if (!wait) return;
    const m = buf.match(new RegExp('(^|\\r\\n)' + wait.tag + ' (OK|NO|BAD)[^\\r\\n]*\\r\\n'));
    if (m) { const out = buf; buf = ''; const w = wait; wait = null; m[2] === 'OK' ? w.res(out) : w.rej(new Error('IMAP: ' + m[0].trim())); }
  };
  sock.on('data', (d) => { buf += d.toString('latin1'); if (wait?.tag === '*') { if (/\r\n/.test(buf)) { const w = wait; wait = null; const o = buf; buf = ''; w.res(o); } } else check(); });
  const fail = (e: Error) => { if (wait) { const w = wait; wait = null; w.rej(e); } };
  sock.on('error', fail);
  sock.on('timeout', () => { fail(new Error('IMAP: нет ответа')); sock.destroy(); });
  let n = 0;
  const cmd = (c: string) => new Promise<string>((res, rej) => { const tag = 'a' + ++n; wait = { tag, res, rej }; sock.write(tag + ' ' + c + '\r\n'); });
  try {
    await new Promise<string>((res, rej) => { wait = { tag: '*', res, rej }; });
    await cmd('AUTHENTICATE XOAUTH2 ' + Buffer.from(`user=${email}\x01auth=Bearer ${t}\x01\x01`).toString('base64'));
    const out: Mail[] = [];
    for (const box of ['INBOX', 'Junk']) {
      try { await cmd('SELECT ' + box); } catch { continue; }
      const s = await cmd('SEARCH FROM "tiktok"');
      const ids = (s.match(/\* SEARCH([\d ]*)/)?.[1] ?? '').trim().split(/\s+/).filter(Boolean).slice(-5);
      for (const i of ids) {
        const f = await cmd(`FETCH ${i} (BODY.PEEK[HEADER.FIELDS (DATE SUBJECT FROM)] BODY.PEEK[TEXT])`);
        const date = f.match(/\r\nDate:\s*([^\r\n]+)/i)?.[1] ?? '';
        const subject = f.match(/\r\nSubject:\s*([^\r\n]+)/i)?.[1] ?? '';
        const from = f.match(/\r\nFrom:\s*([^\r\n]+)/i)?.[1] ?? '';
        // Тело: quoted-printable и base64-части раскодируем, HTML убираем
        let body = decodeQP(f);
        body += ' ' + (body.match(/[A-Za-z0-9+/=\r\n]{200,}/g) ?? []).map((b) => { try { return Buffer.from(b.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { return ''; } }).join(' ');
        out.push({ at: new Date(date), subject, from, text: strip(body) });
      }
    }
    await cmd('LOGOUT').catch(() => '');
    return out.filter((m) => !isNaN(m.at.getTime()));
  } finally { sock.destroy(); }
}

const isTikTok = (m: Mail) => /tiktok/i.test(m.from + ' ' + m.subject);
export function codeOf(m: Mail): string | null {
  for (const s of [m.subject, m.text]) {
    const near = s.match(/(?:code|код|kod|código|codice)[^0-9]{0,60}(\d{6})(?!\d)/i) ?? s.match(/(?<!\d)(\d{6})(?!\d)[^0-9]{0,40}(?:code|код|verification|подтвержд)/i);
    if (near) return near[1];
  }
  return m.subject.match(/(?<![\d#])(\d{6})(?!\d)/)?.[1] ?? m.text.match(/(?<![\d#])(\d{6})(?!\d)/)?.[1] ?? null;
}

async function latestCode(id: number, email: string): Promise<{ code: string; at: Date; via: string } | null> {
  let mails: Mail[] = [], via = 'Graph', err: Error | null = null;
  try { mails = await graphMails(id); } catch (e) { err = e as Error; }
  if (err || !mails.some(isTikTok)) {
    try { const im = await imapMails(id, email); if (im.length || err) { mails = im; via = 'IMAP'; err = null; } } catch (e) { if (err) throw new Error(err.message === (e as Error).message.replace(/^IMAP: /, '') ? err.message : err.message + ' · ' + (e as Error).message); }
  }
  if (err) throw err;
  const m = mails.filter(isTikTok).map((x) => ({ x, c: codeOf(x) })).filter((y) => y.c).sort((a, b) => b.x.at.getTime() - a.x.at.getTime())[0];
  return m ? { code: m.c!, at: m.x.at, via } : null;
}

// ---------- Профиль TikTok: аватарка и подписчики ----------
export const TT_STATUSES = ['new', 'warming', 'free', 'assigned', 'banned'] as const;
type TtStatus = (typeof TT_STATUSES)[number];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/** Публичная страница TikTok @login: достаём число подписчиков и ссылку на аватарку из встроенного JSON */
async function fetchProfile(login: string): Promise<{ followers: number | null; avatar: string | null }> {
  const handle = login.replace(/^@/, '').trim();
  if (!handle) throw new Error('У аккаунта не указан логин TikTok');
  const res = await fetch('https://www.tiktok.com/@' + encodeURIComponent(handle), {
    headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) throw new Error('TikTok не нашёл профиль @' + handle);
  const html = await res.text();
  let user: any = null;
  const uni = html.match(/id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (uni) { try { user = JSON.parse(uni[1])?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo; } catch { /* ignore */ } }
  if (!user) {
    const sigi = html.match(/id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/);
    if (sigi) { try { const d = JSON.parse(sigi[1]); const u = d?.UserModule?.users?.[handle]; const s = d?.UserModule?.stats?.[handle]; if (u) user = { user: u, stats: s }; } catch { /* ignore */ } }
  }
  if (!user?.user) throw new Error('TikTok не отдал данные профиля (возможно, он блокирует сервер или профиль закрыт)');
  const followers = typeof user.stats?.followerCount === 'number' ? user.stats.followerCount : null;
  let avatar: string | null = null;
  const url = user.user.avatarLarger || user.user.avatarMedium || user.user.avatarThumb;
  if (url) {
    try {
      const a = await fetch(url, { headers: { 'user-agent': UA, referer: 'https://www.tiktok.com/' }, signal: AbortSignal.timeout(15_000) });
      if (a.ok) {
        const buf = Buffer.from(await a.arrayBuffer());
        if (buf.length && buf.length < 2_000_000) avatar = 'data:' + (a.headers.get('content-type') || 'image/jpeg') + ';base64,' + buf.toString('base64');
      }
    } catch { /* аватарку могли не отдать — не страшно */ }
  }
  return { followers, avatar };
}

async function refreshProfile(id: number, login: string): Promise<{ followers: number | null; avatar: string | null }> {
  const p = await fetchProfile(login);
  await db.query('UPDATE tt_accounts SET followers = coalesce($2, followers), avatar = coalesce($3, avatar), profile_at = now() WHERE id = $1', [id, p.followers, p.avatar]);
  return p;
}

// ---------- Маршруты ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Уровень доступа к разделу: владелец — всё; тимлид и админ — всё кроме удаления; остальные — только присвоенное, менять лишь статус */
type Lvl = 'owner' | 'lead' | 'member';
export async function ttLevelOf(staff: { id: number; role: Role; actor?: unknown }): Promise<Lvl> {
  if (!staff.actor && staff.role === 'admin' && staff.id === (await ownerId())) return 'owner';
  if (staff.role === 'teamlead' || staff.role === 'admin') return 'lead';
  return 'member';
}

export async function ttaccRoutes(app: FastifyInstance, need: (...roles: Role[]) => any): Promise<void> {
  const levelOf = (req: FastifyRequest) => ttLevelOf(req.staff!);
  const needManage = async (req: FastifyRequest, reply: FastifyReply) => {
    if ((await levelOf(req)) === 'member') return reply.code(403).send({ error: 'Можно только менять статус присвоенного аккаунта' });
  };
  const needOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    if ((await levelOf(req)) !== 'owner') return reply.code(403).send({ error: 'Удалять может только владелец' });
  };
  const ownsAcc = async (req: FastifyRequest, id: number) => {
    const r = await db.query('SELECT assigned_to FROM tt_accounts WHERE id = $1', [id]);
    return !!r.rows[0] && r.rows[0].assigned_to === req.staff!.id;
  };
  const ownsProxy = async (req: FastifyRequest, id: number) => {
    const r = await db.query('SELECT assigned_to FROM tt_proxies WHERE id = $1', [id]);
    return !!r.rows[0] && r.rows[0].assigned_to === req.staff!.id;
  };
  const anyStaff = { preHandler: [need('admin', 'teamlead', 'streamer', 'buyer', 'analyst')] };
  const preManage = { preHandler: [need('admin', 'teamlead', 'streamer', 'buyer', 'analyst'), needManage] };
  const preOwner = { preHandler: [need('admin', 'teamlead', 'streamer', 'buyer', 'analyst'), needOwner] };

  app.get('/tt/accounts', anyStaff, async (req) => {
    const level = await levelOf(req);
    const mine = level === 'member';
    const r = await db.query(`SELECT t.id, t.email, t.login, t.created_at, t.last_code, t.last_code_at, t.status, t.followers, t.avatar, t.profile_at, t.assigned_to, s.name AS assigned_name, (t.refresh IS NOT NULL) AS has_token
      FROM tt_accounts t LEFT JOIN staff s ON s.id = t.assigned_to ${mine ? 'WHERE t.assigned_to = $1' : ''} ORDER BY t.sort, t.id DESC`, mine ? [req.staff!.id] : []);
    return { items: r.rows, key: !!process.env.CODES_KEY, level };
  });

  app.post('/tt/accounts', preManage, async (req, reply) => {
    const text = String((req.body as { text?: unknown })?.text ?? '').slice(0, 200_000);
    const { ok, bad } = parseTt(text);
    if (!ok.length) return reply.code(400).send({ error: 'Не нашёл ни одной строки вида email | emailpass | login | pass | ref token | client ID' });
    if (!process.env.CODES_KEY) return reply.code(400).send({ error: 'На сервере нет ключа шифрования CODES_KEY' });
    let added = 0, dup = 0;
    for (const a of ok) {
      if ((await db.query('SELECT 1 FROM tt_accounts WHERE lower(email) = lower($1)', [a.email])).rowCount) { dup++; continue; }
      const ins = await db.query(
        `INSERT INTO tt_accounts (email, email_pass, login, pass, refresh, client_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [a.email, a.emailPass ? encrypt(a.emailPass) : null, a.login, a.pass ? encrypt(a.pass) : null, a.refresh ? encrypt(a.refresh) : null, a.clientId, req.staff!.id],
      );
      added++;
      // Аватарку и подписчиков подтягиваем в фоне — добавление их не ждёт и не падает из-за них
      if (a.login) void refreshProfile(Number(ins.rows[0].id), a.login).catch(() => {});
    }
    return { added, dup, bad };
  });

  app.patch<{ Params: { id: string } }>('/tt/accounts/:id', anyStaff, async (req, reply) => {
    const b = (req.body ?? {}) as { status?: unknown; assigned?: unknown; field?: unknown; value?: unknown };
    const id = Number(req.params.id);
    const level = await levelOf(req);
    // Правка полей аккаунта (почта, пароль почты, логин, пароль ТТ) — владелец и тимлид
    if ('field' in b) {
      if (level === 'member') return reply.code(403).send({ error: 'Менять данные аккаунта может только владелец или тимлид' });
      const field = String(b.field);
      const value = String(b.value ?? '').trim();
      if (!['email', 'login', 'email_pass', 'pass'].includes(field)) return reply.code(400).send({ error: 'Неизвестное поле' });
      if (field === 'email' && !/@/.test(value)) return reply.code(400).send({ error: 'Почта должна содержать @' });
      if ((field === 'email' || field === 'login') && !value) return reply.code(400).send({ error: 'Пустое значение' });
      if (field === 'email' && (await db.query('SELECT 1 FROM tt_accounts WHERE lower(email) = lower($1) AND id <> $2', [value, id])).rowCount)
        return reply.code(400).send({ error: 'Аккаунт с такой почтой уже есть' });
      if ((field === 'email_pass' || field === 'pass') && value && !process.env.CODES_KEY) return reply.code(400).send({ error: 'На сервере нет ключа шифрования CODES_KEY' });
      const stored = field === 'email_pass' || field === 'pass' ? (value ? encrypt(value) : null) : value;
      const col = field === 'email' ? 'email' : field === 'login' ? 'login' : field === 'email_pass' ? 'email_pass' : 'pass';
      const r = await db.query(`UPDATE tt_accounts SET ${col} = $2 WHERE id = $1`, [id, stored]);
      if (!r.rowCount) return reply.code(404).send({ error: 'Аккаунт не найден' });
      return { ok: true };
    }
    if ('assigned' in b) {
      if (level === 'member') return reply.code(403).send({ error: 'Выдавать аккаунты может только владелец или тимлид' });
      const assigned = b.assigned === null || b.assigned === '' ? null : Number(b.assigned);
      if (assigned !== null && (!Number.isInteger(assigned) || !(await db.query('SELECT 1 FROM staff WHERE id = $1', [assigned])).rowCount))
        return reply.code(400).send({ error: 'Сотрудник не найден' });
      // Выдача меняет статус: присвоили → «У стримера», сняли → «Свободен» (историю статуса пишем, если поменялся)
      const cur = (await db.query('SELECT status FROM tt_accounts WHERE id = $1', [id])).rows[0];
      if (!cur) return reply.code(404).send({ error: 'Аккаунт не найден' });
      const newStatus = assigned ? 'assigned' : 'free';
      const r = await db.query('UPDATE tt_accounts SET assigned_to = $2, status = $3 WHERE id = $1 RETURNING (SELECT name FROM staff WHERE id = $2) AS assigned_name', [id, assigned, newStatus]);
      if (cur.status !== newStatus) await db.query('INSERT INTO tt_status_log (account_id, status, by_staff) VALUES ($1,$2,$3)', [id, newStatus, req.staff!.id]);
      return { ok: true, assigned_to: assigned, assigned_name: r.rows[0].assigned_name ?? null, status: newStatus };
    }
    const status = String(b.status ?? '');
    if (!(TT_STATUSES as readonly string[]).includes(status)) return reply.code(400).send({ error: 'Неизвестный статус' });
    if (level === 'member' && !(await ownsAcc(req, id))) return reply.code(403).send({ error: 'Этот аккаунт вам не присвоен' });
    const cur = (await db.query('SELECT status FROM tt_accounts WHERE id = $1', [id])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Аккаунт не найден' });
    if (cur.status !== status) {
      await db.query('UPDATE tt_accounts SET status = $2 WHERE id = $1', [id, status as TtStatus]);
      await db.query('INSERT INTO tt_status_log (account_id, status, by_staff) VALUES ($1,$2,$3)', [id, status, req.staff!.id]);
    }
    return { ok: true };
  });

  // История статусов аккаунта (кто и когда менял)
  app.get<{ Params: { id: string } }>('/tt/accounts/:id/status-log', anyStaff, async (req, reply) => {
    const id = Number(req.params.id);
    if ((await levelOf(req)) === 'member' && !(await ownsAcc(req, id))) return reply.code(403).send({ error: 'Этот аккаунт вам не присвоен' });
    const r = await db.query('SELECT l.status, l.at, s.name AS by_name FROM tt_status_log l LEFT JOIN staff s ON s.id = l.by_staff WHERE l.account_id = $1 ORDER BY l.at DESC, l.id DESC', [id]);
    return { items: r.rows };
  });

  // Очистить историю статусов — только владелец
  app.delete<{ Params: { id: string } }>('/tt/accounts/:id/status-log', preOwner, async (req) => {
    await db.query('DELETE FROM tt_status_log WHERE account_id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // Обновить аватарку и число подписчиков со страницы TikTok
  app.post<{ Params: { id: string } }>('/tt/accounts/:id/profile', anyStaff, async (req, reply) => {
    const id = Number(req.params.id);
    if ((await levelOf(req)) === 'member' && !(await ownsAcc(req, id))) return reply.code(403).send({ error: 'Этот аккаунт вам не присвоен' });
    const a = (await db.query('SELECT login FROM tt_accounts WHERE id = $1', [id])).rows[0];
    if (!a) return reply.code(404).send({ error: 'Аккаунт не найден' });
    try {
      const p = await refreshProfile(Number(req.params.id), a.login);
      return { followers: p.followers, avatar: p.avatar };
    } catch (e) { return reply.code(422).send({ error: (e as Error).message }); }
  });

  app.get<{ Params: { id: string }; Querystring: { f?: string } }>('/tt/accounts/:id/secret', anyStaff, async (req, reply) => {
    const col = req.query.f === 'pass' ? 'pass' : req.query.f === 'email_pass' ? 'email_pass' : null;
    if (!col) return reply.code(400).send({ error: 'Что скопировать?' });
    const id = Number(req.params.id);
    if ((await levelOf(req)) === 'member' && !(await ownsAcc(req, id))) return reply.code(403).send({ error: 'Этот аккаунт вам не присвоен' });
    const r = (await db.query(`SELECT ${col} AS v FROM tt_accounts WHERE id = $1`, [id])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Аккаунт не найден' });
    return { v: r.v ? decrypt(r.v) : '' };
  });

  // Код TikTok из почты: по умолчанию одна быстрая проверка (код показывается сразу). С ?wait=1 ждём новое письмо
  // до ~30 сек, если последнее старше 2 минут — для случая «запросил код в TikTok и жду, пока письмо придёт».
  app.post<{ Params: { id: string }; Querystring: { wait?: string } }>('/tt/accounts/:id/code', anyStaff, async (req, reply) => {
    const id = Number(req.params.id);
    if ((await levelOf(req)) === 'member' && !(await ownsAcc(req, id))) return reply.code(403).send({ error: 'Этот аккаунт вам не присвоен' });
    const a = (await db.query('SELECT email FROM tt_accounts WHERE id = $1', [id])).rows[0];
    if (!a) return reply.code(404).send({ error: 'Аккаунт не найден' });
    const from = Date.now() - 120_000, until = Date.now() + 30_000;
    const wait = req.query.wait === '1';
    let last: Awaited<ReturnType<typeof latestCode>> = null;
    try {
      for (;;) {
        last = await latestCode(id, a.email);
        if (!wait || (last && last.at.getTime() >= from) || Date.now() > until) break;
        await sleep(5000);
      }
    } catch (e) { return reply.code(422).send({ error: (e as Error).message }); }
    if (!last) return reply.code(404).send({ error: 'Писем с кодом от TikTok в почте нет. Запросите код в TikTok и нажмите ещё раз' });
    await db.query('UPDATE tt_accounts SET last_code = $2, last_code_at = $3 WHERE id = $1', [id, last.code, last.at]);
    return { code: last.code, at: last.at, via: last.via, fresh: last.at.getTime() >= from };
  });

  app.delete<{ Params: { id: string } }>('/tt/accounts/:id', preOwner, async (req) => {
    await db.query('DELETE FROM tt_accounts WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });

  // ---------- Прокси ----------
  app.get('/tt/proxies', anyStaff, async (req) => {
    const level = await levelOf(req);
    const mine = level === 'member';
    const r = await db.query(`SELECT p.id, p.type, p.scheme, p.login, p.pass, p.ip, p.port, p.country, p.assigned_to, p.expires_at, s.name AS assigned_name, p.created_at
      FROM tt_proxies p LEFT JOIN staff s ON s.id = p.assigned_to ${mine ? 'WHERE p.assigned_to = $1' : ''} ORDER BY p.sort, p.id DESC`, mine ? [req.staff!.id] : []);
    // Пароль прокси виден в карточке (решение владельца); сотруднику приходят только его прокси
    const open = (v: string | null) => { try { return v ? decrypt(v) : ''; } catch { return ''; } };
    return { items: r.rows.map((x) => ({ ...x, pass: open(x.pass) })), key: !!process.env.CODES_KEY, level };
  });

  app.post('/tt/proxies', preManage, async (req, reply) => {
    const text = String((req.body as { text?: unknown })?.text ?? '').slice(0, 200_000);
    const { ok, bad } = parseProxy(text);
    if (!ok.length) return reply.code(400).send({ error: 'Не нашёл ни одного прокси вида scheme://login:pass@ip:port' });
    if (!process.env.CODES_KEY) return reply.code(400).send({ error: 'На сервере нет ключа шифрования CODES_KEY' });
    let added = 0, dup = 0;
    for (const a of ok) {
      if ((await db.query('SELECT 1 FROM tt_proxies WHERE ip = $1 AND port = $2 AND login = $3', [a.ip, a.port, a.login])).rowCount) { dup++; continue; }
      await db.query(
        `INSERT INTO tt_proxies (type, scheme, login, pass, ip, port, country, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '30 days', $8)`,
        [a.type, a.scheme, a.login, a.pass ? encrypt(a.pass) : null, a.ip, a.port, a.country || null, req.staff!.id],
      );
      added++;
    }
    return { added, dup, bad };
  });

  app.patch<{ Params: { id: string } }>('/tt/proxies/:id', preManage, async (req, reply) => {
    const b = (req.body ?? {}) as { assigned?: unknown; minutes?: unknown };
    const id = Number(req.params.id);
    if ('assigned' in b) {
      const assigned = b.assigned === null || b.assigned === '' ? null : Number(b.assigned);
      if (assigned !== null && (!Number.isInteger(assigned) || !(await db.query('SELECT 1 FROM staff WHERE id = $1', [assigned])).rowCount))
        return reply.code(400).send({ error: 'Сотрудник не найден' });
      const r = await db.query('UPDATE tt_proxies SET assigned_to = $2 WHERE id = $1 RETURNING (SELECT name FROM staff WHERE id = $2) AS assigned_name', [id, assigned]);
      if (!r.rowCount) return reply.code(404).send({ error: 'Прокси не найден' });
      return { ok: true, assigned_to: assigned, assigned_name: r.rows[0].assigned_name ?? null };
    }
    if ('minutes' in b) {
      const minutes = Math.round(Number(b.minutes));
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 60 * 24 * 3650) return reply.code(400).send({ error: 'Неверный срок' });
      // Новый срок от сейчас; сбрасываем метку напоминания, чтобы напомнило заново
      const r = await db.query(`UPDATE tt_proxies SET expires_at = now() + ($2 || ' minutes')::interval, notified = 0 WHERE id = $1 RETURNING expires_at`, [id, String(minutes)]);
      if (!r.rowCount) return reply.code(404).send({ error: 'Прокси не найден' });
      return { ok: true, expires_at: r.rows[0].expires_at };
    }
    return reply.code(400).send({ error: 'Нечего менять' });
  });

  app.get<{ Params: { id: string }; Querystring: { f?: string } }>('/tt/proxies/:id/secret', anyStaff, async (req, reply) => {
    if (req.query.f !== 'pass') return reply.code(400).send({ error: 'Что скопировать?' });
    const id = Number(req.params.id);
    if ((await levelOf(req)) === 'member' && !(await ownsProxy(req, id))) return reply.code(403).send({ error: 'Этот прокси вам не присвоен' });
    const r = (await db.query('SELECT pass FROM tt_proxies WHERE id = $1', [id])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Прокси не найден' });
    return { v: r.pass ? decrypt(r.pass) : '' };
  });

  app.delete<{ Params: { id: string } }>('/tt/proxies/:id', preOwner, async (req) => {
    await db.query('DELETE FROM tt_proxies WHERE id = $1', [Number(req.params.id)]);
    return { ok: true };
  });
}

/**
 * Напоминание об истечении прокси: когда остаётся ≤ 2 дней — один раз, и когда прокси закончился — ещё раз.
 * Шлётся в ту же группу/ветку, что уведомления поддержки (/notify). Метка `notified`: 0 — не напоминали, 1 — предупредили, 2 — истёк.
 */
export async function proxyExpiryTick(): Promise<number> {
  const { bot } = await import('./bot.js');
  const { config } = await import('./config.js');
  if (config.disableBot) return 0;
  const st = Object.fromEntries((await db.query(`SELECT key, value FROM app_settings WHERE key IN ('support_notify_chat','support_notify_thread')`)).rows.map((r) => [r.key, r.value]));
  const chat = st.support_notify_chat || config.supportNotifyChat;
  const thread = st.support_notify_chat ? Number(st.support_notify_thread) || undefined : config.supportNotifyThread;
  if (!chat) return 0;
  const rows = (await db.query(
    `SELECT p.id, p.type, p.ip, p.port, p.expires_at, p.notified, s.name AS who
       FROM tt_proxies p LEFT JOIN staff s ON s.id = p.assigned_to
      WHERE p.expires_at IS NOT NULL AND (
        (p.notified < 2 AND p.expires_at <= now()) OR
        (p.notified < 1 AND p.expires_at <= now() + interval '2 days'))
      ORDER BY p.expires_at`,
  )).rows;
  let sent = 0;
  const esc = (x: string) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const site = /^https:\/\//.test(config.publicUrl) ? config.publicUrl.replace(/\/$/, '') : 'https://hunterai.space';
  for (const p of rows) {
    const expired = new Date(p.expires_at).getTime() <= Date.now();
    const stage = expired ? 2 : 1;
    const who = p.who ? ` (у ${esc(p.who)})` : '';
    const left = expired ? 'закончился' : 'заканчивается менее чем через 2 дня';
    const text = `🧦 <b>Прокси ${left}</b>${who}\n${esc(p.type)} · <code>${esc(p.ip)}:${p.port}</code>\n\n<a href="${site}/crm#/ttacc">Открыть ТТ + Proxy</a>`;
    try {
      await bot.api.sendMessage(chat, text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(thread ? { message_thread_id: thread } : {}) });
      await db.query('UPDATE tt_proxies SET notified = $2 WHERE id = $1', [p.id, stage]);
      sent++;
    } catch { /* в следующий тик */ }
  }
  return sent;
}
