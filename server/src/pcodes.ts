import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { db } from './db.js';
import { COOKIE, type Role } from './auth.js';
import { verifyTotp } from './totp.js';

/**
 * «Коды Pocket»: коды 2FA аккаунтов Pocket Option прямо в Office.
 * Секрет аккаунта хранится зашифрованным (AES-256-GCM, ключ — CODES_KEY из .env сервера, в репозитории его нет),
 * в браузер не уходит: сервер сам считает текущий код. Смотреть коды — только после кода из аутентификатора Office
 * (открывается на 10 минут для этой сессии входа, админу — на 30; хранится в sessions.pcodes_until). Кто видит: админ — все; тимлид — свои и своей команды, отдельно — других команд;
 * стример — назначенные ему. Каждое открытие и копирование пишется в журнал.
 */
const UNLOCK_MS = 5 * 60_000;
const UNLOCK_ADMIN_MS = 10 * 60_000; // админ (и «как сотрудник») и тимлидер
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
// Кто на самом деле за клавиатурой: в режиме «как сотрудник» — админ (открывает своим кодом, в журнал пишется он)
const realId = (req: FastifyRequest) => req.staff!.actor?.id ?? req.staff!.id;
// «Открыто до» хранится в сессии входа (sessions.pcodes_until): перезапуск сервера при выкладке коды не закрывает
const tokenHash = (req: FastifyRequest) => sha(String(req.cookies[COOKIE] ?? ''));
async function openUntil(req: FastifyRequest): Promise<number> {
  const r = (await db.query('SELECT pcodes_until FROM sessions WHERE token_hash = $1', [tokenHash(req)])).rows[0];
  return r?.pcodes_until ? new Date(r.pcodes_until).getTime() : 0;
}
const setUntil = (req: FastifyRequest, t: Date | null) => db.query('UPDATE sessions SET pcodes_until = $2 WHERE token_hash = $1', [tokenHash(req), t]);

function encKey(): Buffer | null {
  const k = process.env.CODES_KEY ?? '';
  return k.length >= 16 ? createHash('sha256').update(k).digest() : null;
}
export function encrypt(plain: string): string {
  const k = encKey();
  if (!k) throw new Error('nokey');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}
export function decrypt(s: string): string {
  const k = encKey();
  if (!k) throw new Error('nokey');
  const [iv, tag, ct] = s.split('.').map((x) => Buffer.from(x, 'base64'));
  const d = createDecipheriv('aes-256-gcm', k, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function unbase32(s: string): Buffer {
  let bits = 0, val = 0;
  const out: number[] = [];
  for (const ch of s.replace(/[\s=-]+/g, '').toUpperCase()) {
    const i = ALPHA.indexOf(ch);
    if (i < 0) continue;
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
const cleanSecret = (s: string) => s.replace(/[\s=-]+/g, '').toUpperCase();
const validSecret = (s: string) => /^[A-Z2-7]{16,128}$/.test(cleanSecret(s));

interface Params { algo: string; digits: number; period: number }
function totp(secret: string, p: Params, now = Date.now()): { code: string; left: number } {
  const step = Math.floor(now / 1000 / p.period);
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(step));
  const h = createHmac(p.algo, unbase32(secret)).update(c).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return { code: String(n % 10 ** p.digits).padStart(p.digits, '0'), left: p.period - (Math.floor(now / 1000) % p.period) };
}
const normAlgo = (a: unknown) => { const v = String(a ?? 'SHA1').toUpperCase().replace('-', ''); return v === 'SHA256' ? 'sha256' : v === 'SHA512' ? 'sha512' : 'sha1'; };
const normDigits = (d: unknown) => (Number(d) === 8 ? 8 : 6);
const normPeriod = (p: unknown) => { const n = Number(p); return n >= 10 && n <= 120 ? Math.round(n) : 30; };

interface Parsed { label: string; secret: string; algo: string; digits: number; period: number }
/** Из текста: ссылки otpauth://totp/… (по одной на строку) или JSON резервной копии расширения Authenticator */
export function parseImport(text: string): Parsed[] {
  const out: Parsed[] = [];
  for (const m of text.matchAll(/otpauth:\/\/totp\/[^\s"'<>]+/gi)) {
    try {
      const u = new URL(m[0]);
      const secret = u.searchParams.get('secret') ?? '';
      if (!validSecret(secret)) continue;
      let label = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
      const issuer = u.searchParams.get('issuer');
      if (!label.includes(':') && issuer) label = issuer + ': ' + label;
      out.push({ label: label.replace(/:\s*/, ': ').slice(0, 120), secret: cleanSecret(secret), algo: normAlgo(u.searchParams.get('algorithm')), digits: normDigits(u.searchParams.get('digits')), period: normPeriod(u.searchParams.get('period')) });
    } catch { /* пропускаем битую строку */ }
  }
  if (out.length) return out;
  try {
    const j = JSON.parse(text);
    const list: unknown[] = Array.isArray(j) ? j : Object.values(j ?? {});
    for (const x of list as Record<string, unknown>[]) {
      if (!x || typeof x !== 'object' || typeof x.secret !== 'string' || !validSecret(x.secret)) continue;
      const label = [x.issuer, x.account].filter(Boolean).join(': ') || 'Аккаунт';
      out.push({ label: String(label).slice(0, 120), secret: cleanSecret(x.secret), algo: normAlgo(x.algorithm), digits: normDigits(x.digits), period: normPeriod(x.period) });
    }
  } catch { /* не JSON */ }
  return out;
}

type CheckCode = (st: { id: number; totp_secret: string; totp_last: unknown }, code: string) => Promise<{ ok: boolean; recovery: boolean }>;

export async function pcodesRoutes(app: FastifyInstance, need: (...roles: Role[]) => any, checkCode: CheckCode): Promise<void> {
  const logRaw = (codeId: number | null, staffId: number, action: string, label = '') =>
    db.query('INSERT INTO pocket_code_log (code_id, staff_id, action, label) VALUES ($1,$2,$3,$4)', [codeId, staffId, action, label.slice(0, 200)]).catch(() => {});
  /** В журнал — настоящий человек; в режиме «как сотрудник» с пометкой, чьими глазами смотрел */
  const log = (codeId: number | null, req: FastifyRequest, action: string, label = '') =>
    logRaw(codeId, realId(req), action, (label + (req.staff!.actor ? ' (как ' + req.staff!.name + ')' : '')).trim());
  const ROLES: Role[] = ['admin', 'teamlead', 'streamer', 'analyst'];
  const isOpen = async (req: FastifyRequest) => (await openUntil(req)) > Date.now();
  /** Общая проверка: не режим «как сотрудник», ключ шифрования есть, коды открыты кодом Office */
  const gate = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!encKey()) return reply.code(503).send({ error: 'На сервере не задан ключ шифрования (CODES_KEY)' });
    if (!(await isOpen(req))) return reply.code(403).send({ error: 'Коды закрыты: введите код из аутентификатора Office', code: 'locked' });
  };

  app.get('/pcodes/status', { preHandler: need(...ROLES) }, async (req) => {
    const me = req.staff!;
    const until = await openUntil(req);
    const totp = me.actor ? !!(await db.query('SELECT 1 FROM staff WHERE id = $1 AND totp_secret IS NOT NULL', [me.actor.id])).rowCount : me.totp;
    return { mins: (me.actor || me.role === 'admin' || me.role === 'teamlead' ? UNLOCK_ADMIN_MS : UNLOCK_MS) / 60_000, open: until > Date.now(), left: Math.max(0, Math.round((until - Date.now()) / 1000)), totp, actor: me.actor ? me.actor.name : null, key: !!encKey() };
  });

  app.post('/pcodes/unlock', { preHandler: need(...ROLES) }, async (req, reply) => {
    const st = (await db.query('SELECT id, totp_secret, totp_last FROM staff WHERE id = $1', [realId(req)])).rows[0];
    if (!st?.totp_secret) return reply.code(400).send({ error: 'Сначала включите двухфакторную защиту Office (Профиль → Двухфакторная защита)' });
    const code = String(((req.body ?? {}) as Record<string, unknown>).code ?? '').trim().slice(0, 20);
    const r = await checkCode(st, code);
    // Не 401: на 401 Office показывает страницу входа, как будто сессии нет
    if (!r.ok) {
      await log(null, req, 'fail');
      const used = verifyTotp(st.totp_secret, code) !== null;
      return reply.code(400).send({ error: used ? 'Этот код уже использован (например, при входе в Office). Дождитесь следующего кода — до 30 секунд — и введите его' : 'Неверный код. Возьмите новый код в аутентификаторе Office' });
    }
    // Админ (и в режиме «как сотрудник» — тоже админ за клавиатурой) — 30 минут, остальные — 10
    const ms = req.staff!.actor || req.staff!.role === 'admin' || req.staff!.role === 'teamlead' ? UNLOCK_ADMIN_MS : UNLOCK_MS;
    await setUntil(req, new Date(Date.now() + ms));
    await log(null, req, 'unlock');
    return { ok: true, left: ms / 1000 };
  });

  app.post('/pcodes/lock', { preHandler: need(...ROLES) }, async (req) => {
    await setUntil(req, null);
    return { ok: true };
  });

  /** Текущие коды тем, кому видно. group: mine (свои/своей команды), other (другие команды, только тимлид), none (без сотрудника, только админ) */
  app.get('/pcodes', { preHandler: [need(...ROLES), gate] }, async (req) => {
    const me = req.staff!;
    const rows = (await db.query(
      `SELECT c.id, c.label, c.secret_enc, c.algo, c.digits, c.period, c.staff_id, s.name AS staff_name, s.role AS staff_role,
              coalesce(CASE WHEN s.role = 'teamlead' THEN s.id END, s.parent_id) AS team_id,
              (SELECT name FROM staff t WHERE t.id = coalesce(CASE WHEN s.role = 'teamlead' THEN s.id END, s.parent_id)) AS team_name
         FROM pocket_codes c LEFT JOIN staff s ON s.id = c.staff_id
        ORDER BY c.sort, lower(c.label)`,
    )).rows;
    const out = [];
    for (const r of rows) {
      let group: string | null = null;
      if (me.role === 'admin') group = r.staff_id ? 'mine' : 'none';
      else if (me.role === 'teamlead') group = r.staff_id === me.id || r.team_id === me.id ? 'mine' : r.staff_id ? 'other' : null;
      else group = r.staff_id === me.id ? 'mine' : null;
      if (!group) continue;
      let code = '', left = 30;
      try { ({ code, left } = totp(decrypt(r.secret_enc), { algo: r.algo, digits: r.digits, period: r.period })); } catch { code = ''; }
      out.push({ id: r.id, label: r.label, staff_id: r.staff_id, staff_name: r.staff_name, team_name: r.team_name, group, code, left, period: r.period });
    }
    return { rows: out, left: Math.max(0, Math.round(((await openUntil(req)) - Date.now()) / 1000)) };
  });

  app.post<{ Params: { id: string } }>('/pcodes/:id/copied', { preHandler: [need(...ROLES), gate] }, async (req) => {
    const r = (await db.query('SELECT label FROM pocket_codes WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (r) await log(Number(req.params.id), req, 'copy', r.label);
    return { ok: true };
  });
  // Тимлид раскрыл «Другие команды» — в журнал
  app.post('/pcodes/others', { preHandler: [need('teamlead'), gate] }, async (req) => {
    await log(null, req, 'others');
    return { ok: true };
  });

  // ——— Управление: только админ ———
  const staffOk = async (id: unknown) => id == null || id === '' ? null : (await db.query('SELECT id FROM staff WHERE id = $1 AND deleted_at IS NULL', [Number(id)])).rows[0]?.id ?? undefined;
  app.post('/pcodes', { preHandler: [need('admin'), gate] }, async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const staffId = await staffOk(b.staff_id);
    if (staffId === undefined) return reply.code(400).send({ error: 'Сотрудник не найден' });
    let items: Parsed[];
    const raw = String(b.secret ?? '').trim();
    if (/otpauth:|^\s*[[{]/i.test(raw)) items = parseImport(raw);
    else items = validSecret(raw) ? [{ label: '', secret: cleanSecret(raw), algo: 'sha1', digits: 6, period: 30 }] : [];
    if (!items.length) return reply.code(400).send({ error: 'Не похоже на секретный ключ 2FA: нужен ключ из букв A–Z и цифр 2–7 или ссылка otpauth://' });
    const label = String(b.label ?? '').trim().slice(0, 120);
    const added: string[] = [];
    for (const it of items) {
      const l = (items.length === 1 && label) || it.label || 'Аккаунт';
      const r = await db.query(
        `INSERT INTO pocket_codes (label, secret_enc, algo, digits, period, staff_id, created_by, sort)
         VALUES ($1,$2,$3,$4,$5,$6,$7, coalesce((SELECT max(sort) + 1 FROM pocket_codes), 0)) RETURNING id`,
        [l, encrypt(it.secret), it.algo, it.digits, it.period, items.length === 1 ? staffId : null, req.staff!.id]);
      await log(r.rows[0].id, req, 'add', l);
      added.push(l);
    }
    return { ok: true, added };
  });

  app.patch<{ Params: { id: string } }>('/pcodes/:id', { preHandler: [need('admin'), gate] }, async (req, reply) => {
    const id = Number(req.params.id);
    const cur = (await db.query('SELECT label FROM pocket_codes WHERE id = $1', [id])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'Аккаунт не найден' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sets: string[] = [], vals: unknown[] = [id];
    if (b.label !== undefined) { const l = String(b.label).trim().slice(0, 120); if (!l) return reply.code(400).send({ error: 'Впишите название' }); vals.push(l); sets.push(`label = $${vals.length}`); }
    if (b.staff_id !== undefined) { const s = await staffOk(b.staff_id); if (s === undefined) return reply.code(400).send({ error: 'Сотрудник не найден' }); vals.push(s); sets.push(`staff_id = $${vals.length}`); }
    if (b.secret) {
      const raw = String(b.secret).trim();
      const it = /otpauth:/i.test(raw) ? parseImport(raw)[0] : validSecret(raw) ? { secret: cleanSecret(raw), algo: 'sha1', digits: 6, period: 30 } : null;
      if (!it) return reply.code(400).send({ error: 'Не похоже на секретный ключ 2FA' });
      vals.push(encrypt(it.secret), it.algo, it.digits, it.period);
      sets.push(`secret_enc = $${vals.length - 3}`, `algo = $${vals.length - 2}`, `digits = $${vals.length - 1}`, `period = $${vals.length}`);
    }
    if (b.move === 'up' || b.move === 'down') {
      const list = (await db.query('SELECT id FROM pocket_codes ORDER BY sort, lower(label)')).rows.map((r) => r.id as number);
      const i = list.indexOf(id), j = b.move === 'up' ? i - 1 : i + 1;
      if (i >= 0 && j >= 0 && j < list.length) { [list[i], list[j]] = [list[j], list[i]]; for (let k = 0; k < list.length; k++) await db.query('UPDATE pocket_codes SET sort = $2 WHERE id = $1', [list[k], k]); }
    }
    if (sets.length) await db.query(`UPDATE pocket_codes SET ${sets.join(', ')} WHERE id = $1`, vals);
    if (sets.length) await log(id, req, b.secret ? 'secret' : 'edit', String(b.label ?? cur.label));
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/pcodes/:id', { preHandler: [need('admin'), gate] }, async (req) => {
    const r = (await db.query('DELETE FROM pocket_codes WHERE id = $1 RETURNING label', [Number(req.params.id)])).rows[0];
    if (r) await log(null, req, 'delete', r.label);
    return { ok: true };
  });

  app.get('/pcodes/log', { preHandler: [need('admin'), gate] }, async () => {
    return (await db.query(
      `SELECT l.at, l.action, l.label, s.name AS staff_name FROM pocket_code_log l LEFT JOIN staff s ON s.id = l.staff_id ORDER BY l.at DESC LIMIT 300`,
    )).rows;
  });
}
