// Worklog — self-hosted work time tracker. Zero dependencies (Node 22.13+ built-in SQLite).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { writeZip, readZip } = require('./lib/zip');
const dns = require('node:dns').promises;
const { parseFeed, isPrivateAddress, redditSubreddit, parseRedditListing } = require('./lib/feeds');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PASSWORD = process.env.APP_PASSWORD || '';          // password for the first admin, used once
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');
const COOKIE = 'worklog_session';
const PENDING = 'worklog_2fa';
const SESSION_DAYS = 30;
const MIN_PASSWORD = 8;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');          // win proof files, one folder per user
const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_RESTORE = 200 * 1024 * 1024;                       // a whole backup zip
const PROOF_NAME = /^[a-f0-9]{32}\.(png|jpg|gif|webp|pdf)$/;
const WIN_FILE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf' };

fs.mkdirSync(DATA_DIR, { recursive: true });

// Session secret: env, else generated once and kept in the data folder.
const secretFile = path.join(DATA_DIR, '.secret');
const SECRET = process.env.SESSION_SECRET || (() => {
  if (fs.existsSync(secretFile)) return fs.readFileSync(secretFile, 'utf8').trim();
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, s, { mode: 0o600 });
  return s;
})();

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'worklog.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  color TEXT,
  rate REAL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','done')),
  due_date TEXT,
  notes TEXT,
  position REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_entries_start ON entries(start_ts);
CREATE INDEX IF NOT EXISTS idx_entries_task ON entries(task_id);
CREATE TABLE IF NOT EXISTS wins (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  what TEXT NOT NULL,
  result TEXT,
  proof_url TEXT,
  proof_file TEXT,
  proof_name TEXT,
  proof_type TEXT,
  stakeholders TEXT,
  company_goal TEXT,
  feedback TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wins_user ON wins(user_id, date);
`);

// Upgrade databases made before multi-user: add user_id to clients and tasks.
for (const t of ['clients', 'tasks']) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols.includes('user_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
}
// Projects: each sub-client carries a status for the Home page.
const clientCols = db.prepare('PRAGMA table_info(clients)').all().map((c) => c.name);
if (!clientCols.includes('status')) db.exec("ALTER TABLE clients ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','idea','done'))");
db.exec(`
CREATE INDEX IF NOT EXISTS idx_clients_user ON clients(user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE TABLE IF NOT EXISTS feeds (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  topic TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feeds_user ON feeds(user_id);
`);
// Session generation: bumping this signs the user out everywhere (password reset).
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('session_gen')) db.exec('ALTER TABLE users ADD COLUMN session_gen INTEGER NOT NULL DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id);
`);

// ---------- Passwords and 2FA ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  if (!stored) return false;
  const [alg, saltHex, hashHex] = stored.split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, 'hex');
  const got = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), want.length);
  return crypto.timingSafeEqual(got, want);
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = ((value << 8) | b) & 0xffffff;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  let bits = 0, value = 0;
  const out = [];
  for (const c of String(s).toUpperCase().replace(/=+$/, '')) {
    const i = B32.indexOf(c);
    if (i < 0) continue;
    value = ((value << 5) | i) & 0xffffff;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(key, counter) {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(c).digest();
  const o = h[h.length - 1] & 15;
  const code = (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6;
  return String(code).padStart(6, '0');
}
function totpCheck(secretB32, code) {
  if (!secretB32) return false;
  const key = b32decode(secretB32);
  const step = Math.floor(Date.now() / 30000);
  const c = String(code || '').replace(/\s/g, '');
  return [-1, 0, 1].some((d) => hotp(key, step + d) === c);
}
const newTotpSecret = () => b32encode(crypto.randomBytes(20));

const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normalizeRecoveryCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashRecoveryCode = (c) => crypto.createHash('sha256').update(normalizeRecoveryCode(c)).digest('hex');
function newRecoveryCode() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (const b of bytes) raw += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}
function remainingRecoveryCodes(uid) {
  return db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(uid).n;
}
function replaceRecoveryCodes(uid) {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(uid);
    const ins = db.prepare('INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)');
    const t = now();
    for (const code of codes) ins.run(uid, hashRecoveryCode(code), t);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return codes;
}
function consumeRecoveryCode(uid, code) {
  const want = Buffer.from(hashRecoveryCode(code), 'hex');
  const rows = uid ? db.prepare('SELECT id, code_hash FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').all(uid) : [];
  let matched = null;
  for (const row of rows) {
    const got = Buffer.from(row.code_hash, 'hex');
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) matched = row;
  }
  // Dummy compare so a missing user takes a similar path.
  if (!uid) crypto.timingSafeEqual(want, Buffer.from(hashRecoveryCode('AAAA-AAAA-AAAA'), 'hex'));
  if (!matched) return false;
  const r = db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now(), matched.id);
  return r.changes === 1;
}
function bumpSessions(uid) {
  db.prepare('UPDATE users SET session_gen = session_gen + 1 WHERE id = ?').run(uid);
}

// ---------- Users ----------
function seedGroups(uid) {
  if (db.prepare('SELECT COUNT(*) AS n FROM clients WHERE user_id = ?').get(uid).n > 0) return;
  const ins = db.prepare('INSERT INTO clients (user_id, name, parent_id, color, created_at) VALUES (?, ?, NULL, ?, ?)');
  ins.run(uid, 'WS', '#0F766E', Date.now());
  ins.run(uid, 'Freelance', '#C2410C', Date.now());
}
function createUser(username, password, isAdmin) {
  const r = db.prepare('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)')
    .run(username, hashPassword(password), isAdmin ? 1 : 0, Date.now());
  const uid = Number(r.lastInsertRowid);
  seedGroups(uid);
  return uid;
}
const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
if (userCount === 0 && PASSWORD) {
  const adminId = createUser(ADMIN_USERNAME, PASSWORD, true);
  // Existing data from the single-password version belongs to the first admin.
  db.prepare('UPDATE clients SET user_id = ? WHERE user_id IS NULL').run(adminId);
  db.prepare('UPDATE tasks SET user_id = ? WHERE user_id IS NULL').run(adminId);
  console.log(`[worklog] created admin "${ADMIN_USERNAME}" from APP_PASSWORD. You can remove APP_PASSWORD now.`);
}
if (userCount === 0 && !PASSWORD) console.warn('[worklog] No users yet and APP_PASSWORD is not set, so nobody can log in. Set APP_PASSWORD and restart.');

const publicUser = (u) => ({ id: u.id, username: u.username, is_admin: !!u.is_admin, totp_enabled: !!u.totp_enabled });

// ---------- Auth ----------
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('hex');
const makeToken = (parts) => { const body = parts.join('.'); return `${body}.${sign(body)}`; };
function readToken(raw) {
  if (!raw) return null;
  const token = decodeURIComponent(raw);
  const i = token.lastIndexOf('.');
  if (i < 0) return null;
  const body = token.slice(0, i), sig = token.slice(i + 1), good = sign(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  return body.split('.');
}
function cookieValue(req, name) {
  const c = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return c ? c.slice(name.length + 1) : null;
}
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
function currentUser(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    // Personal API token (for Flight Deck). Only the hash is stored.
    const row = db.prepare('SELECT user_id FROM api_tokens WHERE token_hash = ?').get(hashToken(auth.slice(7).trim()));
    if (!row) return null;
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?').run(now(), hashToken(auth.slice(7).trim()));
    return db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id) || null;
  }
  const parts = readToken(cookieValue(req, COOKIE));
  if (!parts || (parts.length !== 2 && parts.length !== 3) || !(Number(parts[1]) > now())) return null;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(parts[0])) || null;
  if (!u) return null;
  const gen = Number(u.session_gen) || 0;
  // Old cookies have no generation; they stay valid until the first password reset.
  if (parts.length === 2) return gen === 0 ? u : null;
  return Number(parts[2]) === gen ? u : null;
}
const isSecure = (req) => (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
const sessionCookie = (req, uid, gen = 0) =>
  `${COOKIE}=${makeToken([uid, now() + SESSION_DAYS * 864e5, gen])}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${isSecure(req)}`;
const clearCookie = (req, name) => `${name}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isSecure(req)}`;

const failedLogins = new Map(); // ip -> { count, until }
const failedResets = new Map();
function throttle(ip, bag = failedLogins) {
  const f = bag.get(ip);
  if (f && f.until > now()) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
}
function recordFail(ip, bag = failedLogins) {
  const count = (bag.get(ip)?.count || 0) + 1;
  bag.set(ip, { count, until: count >= 5 ? now() + 60e3 : 0 });
}

// ---------- Helpers ----------
function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : headers['Content-Type'] || 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON')); } });
  });
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (cond, msg) => { if (!cond) throw new HttpError(400, msg); };
const now = () => Date.now();
const cleanText = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const cleanDate = (v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const cleanColor = (v) => (v && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null);
const plain = (rows) => rows.map((r) => ({ ...r }));

// ---------- Data access (always scoped to the signed-in user) ----------
const clientOwned = (id, uid) => !!db.prepare('SELECT 1 FROM clients WHERE id = ? AND user_id = ?').get(id, uid);
const taskOwned = (id, uid) => !!db.prepare('SELECT 1 FROM tasks WHERE id = ? AND user_id = ?').get(id, uid);
const entryOwned = (id, uid) => db.prepare('SELECT e.* FROM entries e JOIN tasks t ON t.id = e.task_id WHERE e.id = ? AND t.user_id = ?').get(id, uid);
const winOwned = (id, uid) => db.prepare('SELECT * FROM wins WHERE id = ? AND user_id = ?').get(id, uid);
const removeWinFile = (w) => { if (w && w.proof_file) fs.rmSync(path.join(UPLOAD_DIR, String(w.user_id), w.proof_file), { force: true }); };
const cleanProofUrl = (v) => { const s = cleanText(v, 500); need(!s || /^https?:\/\//i.test(s), 'Proof link must start with http:// or https://'); return s; };
// Reads a raw request body (for file uploads) and stops at `max` bytes.
function readRaw(req, max, tooBigMsg = 'That file is over 10 MB') {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > max) { tooBig = true; reject(new HttpError(413, tooBigMsg)); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function getState(uid) {
  const clients = plain(db.prepare('SELECT * FROM clients WHERE user_id = ? ORDER BY parent_id IS NOT NULL, name COLLATE NOCASE').all(uid));
  const wins = plain(db.prepare('SELECT * FROM wins WHERE user_id = ? ORDER BY date DESC, id DESC').all(uid));
  const tasks = plain(db.prepare(`
    SELECT t.*, COALESCE(SUM(COALESCE(e.end_ts, ?) - e.start_ts), 0) / 1000 AS seconds
    FROM tasks t LEFT JOIN entries e ON e.task_id = t.id
    WHERE t.user_id = ?
    GROUP BY t.id ORDER BY t.position, t.id`).all(now(), uid));
  const running = db.prepare('SELECT e.* FROM entries e JOIN tasks t ON t.id = e.task_id WHERE t.user_id = ? AND e.end_ts IS NULL ORDER BY e.start_ts DESC LIMIT 1').get(uid);
  return { clients, tasks, wins, running: running ? { ...running } : null, serverTime: now() };
}
function stopRunning(uid, at = now()) {
  db.prepare('UPDATE entries SET end_ts = ? WHERE end_ts IS NULL AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)').run(at, uid);
}

// ---------- Backup and restore ----------
function backupDump(uid) {
  return {
    app: 'worklog',
    version: 2,
    exported_at: new Date().toISOString(),
    clients: plain(db.prepare('SELECT * FROM clients WHERE user_id = ?').all(uid)),
    tasks: plain(db.prepare('SELECT * FROM tasks WHERE user_id = ?').all(uid)),
    entries: plain(db.prepare('SELECT e.* FROM entries e JOIN tasks t ON t.id = e.task_id WHERE t.user_id = ?').all(uid)),
    wins: plain(db.prepare('SELECT * FROM wins WHERE user_id = ? ORDER BY date, id').all(uid)),
  };
}

// Replaces this user's data with the contents of a backup zip. Ids are remapped, so other users are untouched.
function restoreBackup(uid, buf) {
  let files;
  try { files = readZip(buf); } catch { throw new HttpError(400, 'That is not a Worklog backup zip'); }
  let dump;
  try { dump = JSON.parse(files.get('worklog-backup.json').toString('utf8')); } catch { throw new HttpError(400, 'That backup has no worklog-backup.json inside'); }
  const rows = (k) => (Array.isArray(dump[k]) ? dump[k] : []);
  const clients = rows('clients'), tasks = rows('tasks'), entries = rows('entries'), wins = rows('wins');
  const proofs = new Map();
  for (const w of wins) {
    if (!w.proof_file) continue;
    need(PROOF_NAME.test(w.proof_file), 'That backup has a proof file with a bad name');
    const data = files.get('uploads/' + w.proof_file);
    need(data, 'A proof file is missing from that backup');
    proofs.set(w.proof_file, data);
  }

  const dir = path.join(UPLOAD_DIR, String(uid));
  const oldProofs = db.prepare('SELECT proof_file FROM wins WHERE user_id = ? AND proof_file IS NOT NULL').all(uid).map((r) => r.proof_file);
  const written = [];
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM clients WHERE user_id = ?').run(uid);   // sub-clients cascade; tasks keep, unlinked
    db.prepare('DELETE FROM tasks WHERE user_id = ?').run(uid);     // entries cascade
    db.prepare('DELETE FROM wins WHERE user_id = ?').run(uid);

    const clientIds = new Map();
    const insClient = db.prepare('INSERT INTO clients (user_id, name, parent_id, color, rate, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    let pending = clients;
    while (pending.length) {   // parents before children
      const later = [];
      for (const c of pending) {
        if (c.parent_id != null && !clientIds.has(c.parent_id)) { later.push(c); continue; }
        const r = insClient.run(uid, String(c.name ?? ''), c.parent_id != null ? clientIds.get(c.parent_id) : null, c.color ?? null, c.rate ?? null, c.archived ? 1 : 0, c.created_at ?? now());
        clientIds.set(c.id, Number(r.lastInsertRowid));
      }
      if (later.length === pending.length) throw new Error('Client parent missing');
      pending = later;
    }

    const taskIds = new Map();
    const insTask = db.prepare('INSERT INTO tasks (user_id, title, client_id, status, due_date, notes, position, created_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const t of tasks) {
      const r = insTask.run(uid, String(t.title ?? ''), t.client_id != null ? clientIds.get(t.client_id) ?? null : null,
        ['todo', 'doing', 'done'].includes(t.status) ? t.status : 'todo', t.due_date ?? null, t.notes ?? null, Number(t.position) || 0, t.created_at ?? now(), t.done_at ?? null);
      taskIds.set(t.id, Number(r.lastInsertRowid));
    }

    const insEntry = db.prepare('INSERT INTO entries (task_id, start_ts, end_ts, note) VALUES (?, ?, ?, ?)');
    for (const e of entries) {
      if (!taskIds.has(e.task_id)) continue;
      need(Number.isFinite(Number(e.start_ts)), 'That backup has a time entry with no start');
      insEntry.run(taskIds.get(e.task_id), Number(e.start_ts), e.end_ts ?? null, e.note ?? null);
    }

    const insWin = db.prepare('INSERT INTO wins (user_id, date, what, result, proof_url, proof_file, proof_name, proof_type, stakeholders, company_goal, feedback, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const w of wins) {
      insWin.run(uid, String(w.date ?? ''), String(w.what ?? ''), w.result ?? null, w.proof_url ?? null, w.proof_file ?? null,
        w.proof_name ?? null, w.proof_type ?? null, w.stakeholders ?? null, w.company_goal ?? null, w.feedback ?? null, w.created_at ?? now());
    }

    fs.mkdirSync(dir, { recursive: true });
    for (const [name, data] of proofs) {
      const full = path.join(dir, name);
      fs.writeFileSync(full, data, { mode: 0o600 });
      written.push(full);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    written.forEach((f) => fs.rmSync(f, { force: true }));
    if (err instanceof HttpError) throw err;
    console.error(err);
    throw new HttpError(400, 'That backup could not be restored. Check it is a Worklog backup zip.');
  }
  // Drop proof files that the restored data no longer uses.
  for (const name of oldProofs) if (!proofs.has(name)) fs.rmSync(path.join(dir, name), { force: true });
  return { ok: true, clients: clients.length, tasks: tasks.length, entries: entries.length, wins: wins.length };
}

// ---------- Project status and news sources ----------
const CLIENT_STATUSES = ['active', 'paused', 'idea', 'done'];
const FEED_TOPICS = ['Tech', 'SEO', 'Marketing', 'Design', 'AI', 'Gaming', 'News', 'Reddit', 'Other'];
const NEWS_TTL = 3 * 60 * 60e3;             // each source is fetched at most every three hours
const newsCache = new Map();                 // feed id -> { url, at, items, error }

// A feed address must be web only, and never a local or private network address.
async function checkFeedUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new HttpError(400, 'Enter a full web address'); }
  need(['http:', 'https:'].includes(u.protocol), 'Only web addresses (http or https) are allowed');
  need(u.href.length <= 500, 'That address is too long');
  let addrs;
  try { addrs = await dns.lookup(u.hostname, { all: true }); } catch { throw new HttpError(400, 'That address could not be found'); }
  need(!addrs.some((a) => isPrivateAddress(a.address)), 'Local network addresses are not allowed');
  return u.href;
}

// Subreddits: adult subreddits and adult posts are left out.
async function fetchRedditFeed(sub, entry) {
  const headers = { 'User-Agent': 'Worklog/1.0 (self-hosted feed reader)' };
  const about = await fetch(`https://www.reddit.com/r/${sub}/about.json`, { headers, signal: AbortSignal.timeout(8000) });
  if (!about.ok) throw new Error(`Reddit answered ${about.status}`);
  if ((await about.json()).data?.over18) throw new Error('Adult subreddits are not allowed');
  const list = await fetch(`https://www.reddit.com/r/${sub}/hot.json?limit=25&raw_json=1`, { headers, signal: AbortSignal.timeout(8000) });
  if (!list.ok) throw new Error(`Reddit answered ${list.status}`);
  entry.items = parseRedditListing(await list.json());
  if (!entry.items.length) throw new Error('No safe headlines found');
}

async function fetchFeed(feed) {
  const hit = newsCache.get(feed.id);
  if (hit && hit.url === feed.url && now() - hit.at < NEWS_TTL) return hit;
  const entry = { url: feed.url, at: now(), items: [], error: null };
  const sub = redditSubreddit(feed.url);
  try {
    if (sub) {
      await fetchRedditFeed(sub, entry);
    } else {
      let target = feed.url, done = false;
      for (let hop = 0; hop < 4 && !done; hop++) {
        const r = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Worklog feed reader' } });
        const next = r.headers.get('location');
        if (r.status >= 300 && r.status < 400 && next) { target = await checkFeedUrl(new URL(next, target).href); continue; }
        if (!r.ok) throw new Error(`The site answered ${r.status}`);
        entry.items = parseFeed(await r.text());
        if (!entry.items.length) throw new Error('No headlines found');
        done = true;
      }
      if (!done) throw new Error('Too many redirects');
    }
  } catch (e) { entry.error = e.message || 'Could not load this source'; }
  newsCache.set(feed.id, entry);
  return entry;
}

async function newsFor(uid) {
  const active = db.prepare('SELECT * FROM feeds WHERE user_id = ? AND enabled = 1 ORDER BY id').all(uid);
  const entries = await Promise.all(active.map((f) => fetchFeed(f)));
  const sources = active.map((f, i) => ({ id: f.id, name: f.name, topic: f.topic, error: entries[i].error, fetchedAt: entries[i].at }));
  const items = active.flatMap((f, i) => entries[i].items.map((it) => ({ ...it, source: f.name, topic: f.topic, feedId: f.id })));
  items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return { sources, items: items.slice(0, 60) };
}

// ---------- Routes ----------
async function api(req, res, url) {
  const m = req.method;
  const p = url.pathname;
  const ip = req.socket.remoteAddress;
  let mm;

  // Login step 1: username and password
  if (p === '/api/login' && m === 'POST') {
    throttle(ip);
    const b = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(b.username || '').trim());
    if (!u || !verifyPassword(String(b.password || ''), u.password_hash)) {
      recordFail(ip);
      throw new HttpError(401, 'Wrong username or password');
    }
    failedLogins.delete(ip);
    if (u.totp_enabled) {
      const pending = makeToken(['2fa', u.id, now() + 5 * 60e3, Number(u.session_gen) || 0]);
      return send(res, 200, { totp: true }, { 'Set-Cookie': `${PENDING}=${encodeURIComponent(pending)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=300${isSecure(req)}` });
    }
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, u.id, Number(u.session_gen) || 0) });
  }
  // Login step 2: 2FA code
  if (p === '/api/login/2fa' && m === 'POST') {
    throttle(ip);
    const parts = readToken(cookieValue(req, PENDING));
    if (!parts || (parts.length !== 3 && parts.length !== 4) || parts[0] !== '2fa' || !(Number(parts[2]) > now())) throw new HttpError(401, 'Log in again');
    const b = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(parts[1]));
    const gen = Number(u?.session_gen) || 0;
    const pendingGen = parts.length === 4 ? Number(parts[3]) : 0;
    if (!u || pendingGen !== gen || !u.totp_enabled || !totpCheck(u.totp_secret, b.code)) {
      recordFail(ip);
      throw new HttpError(401, 'Wrong code');
    }
    failedLogins.delete(ip);
    return send(res, 200, { ok: true }, { 'Set-Cookie': [sessionCookie(req, u.id, gen), clearCookie(req, PENDING)] });
  }
  // Self-service password reset with a single-use recovery code. No email required.
  if (p === '/api/password-reset' && m === 'POST') {
    throttle(ip, failedResets);
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    const next = String(b.password || '');
    need(next.length >= MIN_PASSWORD, `New password must be at least ${MIN_PASSWORD} characters`);
    const u = username ? db.prepare('SELECT * FROM users WHERE username = ?').get(username) : null;
    const used = consumeRecoveryCode(u ? u.id : 0, b.code);
    if (!u || !used) {
      recordFail(ip, failedResets);
      throw new HttpError(401, 'Wrong username or recovery code');
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), u.id);
    bumpSessions(u.id);
    failedResets.delete(ip);
    // 2FA stays on: a recovery code resets the password only, and login still asks for the authenticator.
    return send(res, 200, { ok: true, totp_enabled: !!u.totp_enabled });
  }
  if (p === '/api/logout' && m === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': [clearCookie(req, COOKIE), clearCookie(req, PENDING)] });
  }
  if (p === '/api/session' && m === 'GET') {
    const u = currentUser(req);
    return send(res, 200, { authed: !!u, passwordSet: !!PASSWORD, user: u ? publicUser(u) : null });
  }

  const user = currentUser(req);
  if (!user) throw new HttpError(401, 'Not logged in');
  const uid = user.id;

  // Own account
  if (p === '/api/me' && m === 'GET') return send(res, 200, publicUser(user));

  // Personal API tokens. Created and revoked from a browser login only, never with a token.
  if (p === '/api/me/tokens' && m === 'GET') {
    need(!req.headers.authorization, 'Sign in with a browser to manage tokens');
    return send(res, 200, plain(db.prepare('SELECT id, label, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY id').all(uid)));
  }
  if (p === '/api/me/tokens' && m === 'POST') {
    need(!req.headers.authorization, 'Sign in with a browser to manage tokens');
    const b = await readBody(req);
    const label = cleanText(b.label, 60) || 'Flight Deck';
    const token = crypto.randomBytes(32).toString('base64url');
    const r = db.prepare('INSERT INTO api_tokens (user_id, label, token_hash, created_at) VALUES (?, ?, ?, ?)').run(uid, label, hashToken(token), now());
    // The token is shown once. Only its hash is kept.
    return send(res, 201, { id: Number(r.lastInsertRowid), label, token });
  }
  if ((mm = p.match(/^\/api\/me\/tokens\/(\d+)$/)) && m === 'DELETE') {
    need(!req.headers.authorization, 'Sign in with a browser to manage tokens');
    db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(Number(mm[1]), uid);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me/password' && m === 'POST') {
    const b = await readBody(req);
    need(verifyPassword(String(b.current || ''), user.password_hash), 'Current password is wrong');
    need(String(b.next || '').length >= MIN_PASSWORD, `New password must be at least ${MIN_PASSWORD} characters`);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(b.next)), uid);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me/recovery-codes' && m === 'GET') {
    need(!req.headers.authorization, 'Sign in with a browser to manage recovery codes');
    return send(res, 200, { remaining: remainingRecoveryCodes(uid) });
  }
  if (p === '/api/me/recovery-codes' && m === 'POST') {
    need(!req.headers.authorization, 'Sign in with a browser to manage recovery codes');
    const b = await readBody(req);
    need(verifyPassword(String(b.password || ''), user.password_hash), 'Password is wrong');
    const codes = replaceRecoveryCodes(uid);
    return send(res, 200, { codes, remaining: codes.length });
  }
  if (p === '/api/me/2fa/setup' && m === 'POST') {
    const secret = newTotpSecret();
    db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?').run(secret, uid);
    const uri = `otpauth://totp/Worklog:${encodeURIComponent(user.username)}?secret=${secret}&issuer=Worklog`;
    return send(res, 200, { secret, uri });
  }
  if (p === '/api/me/2fa/enable' && m === 'POST') {
    const b = await readBody(req);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
    need(fresh.totp_secret, 'Start 2FA setup first');
    need(totpCheck(fresh.totp_secret, b.code), 'That code did not match. Check the time on your phone and try again');
    db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').run(uid);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me/2fa/disable' && m === 'POST') {
    const b = await readBody(req);
    need(verifyPassword(String(b.password || ''), user.password_hash), 'Password is wrong');
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?').run(uid);
    return send(res, 200, { ok: true });
  }

  // Admin: users
  const requireAdmin = () => { if (!user.is_admin) throw new HttpError(403, 'Admins only'); };
  if (p === '/api/users' && m === 'GET') {
    requireAdmin();
    const rows = db.prepare('SELECT * FROM users ORDER BY id').all().map(publicUser);
    return send(res, 200, rows);
  }
  if (p === '/api/users' && m === 'POST') {
    requireAdmin();
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    need(/^[a-zA-Z0-9_.-]{2,40}$/.test(username), 'Username: 2 to 40 letters, numbers, dots, dashes or underscores');
    need(String(b.password || '').length >= MIN_PASSWORD, `Password must be at least ${MIN_PASSWORD} characters`);
    need(!db.prepare('SELECT 1 FROM users WHERE username = ?').get(username), 'That username is taken');
    const id = createUser(username, String(b.password), false);
    return send(res, 201, { id });
  }
  if ((mm = p.match(/^\/api\/users\/(\d+)(\/reset)?$/))) {
    requireAdmin();
    const id = Number(mm[1]);
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    need(target, 'User not found');
    if (mm[2] && m === 'POST') {
      const b = await readBody(req);
      need(String(b.password || '').length >= MIN_PASSWORD, `Password must be at least ${MIN_PASSWORD} characters`);
      db.prepare('UPDATE users SET password_hash = ?, totp_enabled = 0, totp_secret = NULL WHERE id = ?').run(hashPassword(String(b.password)), id);
      bumpSessions(id);
      return send(res, 200, { ok: true });
    }
    if (!mm[2] && m === 'DELETE') {
      need(id !== uid, 'You cannot delete your own account');
      fs.rmSync(path.join(UPLOAD_DIR, String(id)), { recursive: true, force: true });
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return send(res, 200, { ok: true });
    }
  }

  if (p === '/api/state' && m === 'GET') return send(res, 200, getState(uid));

  // News sources
  if (p === '/api/feeds' && m === 'GET') return send(res, 200, db.prepare('SELECT id, name, url, topic, enabled FROM feeds WHERE user_id = ? ORDER BY id').all(uid).map((f) => ({ ...f, enabled: !!f.enabled })));
  if (p === '/api/feeds' && m === 'POST') {
    const b = await readBody(req);
    const name = cleanText(b.name, 60); need(name, 'Name is required');
    need(FEED_TOPICS.includes(b.topic), 'Pick a topic');
    const url = await checkFeedUrl(b.url);
    const r = db.prepare('INSERT INTO feeds (user_id, name, url, topic, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(uid, name, url, b.topic, now());
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/feeds\/(\d+)$/))) {
    const id = Number(mm[1]);
    const feed = db.prepare('SELECT * FROM feeds WHERE id = ? AND user_id = ?').get(id, uid);
    need(feed, 'Source not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      db.prepare('UPDATE feeds SET enabled = ? WHERE id = ? AND user_id = ?').run('enabled' in b ? (b.enabled ? 1 : 0) : feed.enabled, id, uid);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      db.prepare('DELETE FROM feeds WHERE id = ? AND user_id = ?').run(id, uid);
      newsCache.delete(id);
      return send(res, 200, { ok: true });
    }
  }
  if (p === '/api/news' && m === 'GET') return send(res, 200, await newsFor(uid));

  // Clients
  if (p === '/api/clients' && m === 'POST') {
    const b = await readBody(req);
    const name = cleanText(b.name, 100); need(name, 'Name is required');
    const parent = b.parent_id ? Number(b.parent_id) : null;
    if (parent) need(clientOwned(parent, uid), 'Parent client not found');
    const r = db.prepare('INSERT INTO clients (user_id, name, parent_id, color, rate, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(uid, name, parent, cleanColor(b.color), b.rate === '' || b.rate == null ? null : Number(b.rate), CLIENT_STATUSES.includes(b.status) ? b.status : 'active', now());
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/clients\/(\d+)$/))) {
    const id = Number(mm[1]);
    need(clientOwned(id, uid), 'Client not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      const cur = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
      const parent = 'parent_id' in b ? (b.parent_id ? Number(b.parent_id) : null) : cur.parent_id;
      if (parent) {
        need(parent !== id && clientOwned(parent, uid), 'Invalid parent');
        // prevent cycles
        let walk = parent;
        while (walk) { need(walk !== id, 'A client cannot sit under its own sub-client'); walk = db.prepare('SELECT parent_id FROM clients WHERE id = ?').get(walk)?.parent_id; }
      }
      db.prepare('UPDATE clients SET name = ?, parent_id = ?, color = ?, rate = ?, archived = ?, status = ? WHERE id = ? AND user_id = ?').run(
        'name' in b ? (cleanText(b.name, 100) || cur.name) : cur.name,
        parent,
        'color' in b ? cleanColor(b.color) : cur.color,
        'rate' in b ? (b.rate === '' || b.rate == null ? null : Number(b.rate)) : cur.rate,
        'archived' in b ? (b.archived ? 1 : 0) : cur.archived,
        'status' in b ? (CLIENT_STATUSES.includes(b.status) ? b.status : cur.status) : cur.status,
        id, uid);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM clients WHERE id = ? AND user_id = ?').run(id, uid); return send(res, 200, { ok: true }); }
  }

  // Tasks
  if (p === '/api/tasks' && m === 'POST') {
    const b = await readBody(req);
    const title = cleanText(b.title, 200); need(title, 'Title is required');
    const client = b.client_id ? Number(b.client_id) : null;
    if (client) need(clientOwned(client, uid), 'Client not found');
    const status = ['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo';
    const pos = (db.prepare('SELECT MAX(position) AS p FROM tasks WHERE status = ? AND user_id = ?').get(status, uid).p || 0) + 1;
    const r = db.prepare('INSERT INTO tasks (user_id, title, client_id, status, due_date, notes, position, created_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(uid, title, client, status, cleanDate(b.due_date), cleanText(b.notes, 5000), pos, now(), status === 'done' ? now() : null);
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/tasks\/(\d+)$/))) {
    const id = Number(mm[1]);
    need(taskOwned(id, uid), 'Task not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      const cur = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      const status = 'status' in b && ['todo', 'doing', 'done'].includes(b.status) ? b.status : cur.status;
      const client = 'client_id' in b ? (b.client_id ? Number(b.client_id) : null) : cur.client_id;
      if (client) need(clientOwned(client, uid), 'Client not found');
      db.prepare('UPDATE tasks SET title = ?, client_id = ?, status = ?, due_date = ?, notes = ?, position = ?, done_at = ? WHERE id = ? AND user_id = ?').run(
        'title' in b ? (cleanText(b.title, 200) || cur.title) : cur.title,
        client, status,
        'due_date' in b ? cleanDate(b.due_date) : cur.due_date,
        'notes' in b ? cleanText(b.notes, 5000) : cur.notes,
        'position' in b && Number.isFinite(Number(b.position)) ? Number(b.position) : cur.position,
        status === 'done' ? (cur.done_at || now()) : null,
        id, uid);
      if (status === 'done') {
        const run = db.prepare('SELECT task_id FROM entries WHERE end_ts IS NULL AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)').get(uid);
        if (run && run.task_id === id) stopRunning(uid);
      }
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').run(id, uid); return send(res, 200, { ok: true }); }
  }
  if ((mm = p.match(/^\/api\/tasks\/(\d+)\/start$/)) && m === 'POST') {
    const id = Number(mm[1]);
    need(taskOwned(id, uid), 'Task not found');
    const t = now();
    stopRunning(uid, t);
    db.prepare('INSERT INTO entries (task_id, start_ts) VALUES (?, ?)').run(id, t);
    db.prepare("UPDATE tasks SET status = 'doing', done_at = NULL WHERE id = ? AND user_id = ? AND status = 'todo'").run(id, uid);
    return send(res, 200, { ok: true });
  }
  // Set a task's status (todo, doing or done). Marking it done stops its timer; its hours are kept.
  if ((mm = p.match(/^\/api\/tasks\/(\d+)\/status$/)) && m === 'POST') {
    const id = Number(mm[1]);
    need(taskOwned(id, uid), 'Task not found');
    const b = await readBody(req);
    need(['todo', 'doing', 'done'].includes(b.status), 'Status must be todo, doing or done');
    const cur = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    db.prepare('UPDATE tasks SET status = ?, done_at = ? WHERE id = ? AND user_id = ?')
      .run(b.status, b.status === 'done' ? (cur.done_at || now()) : null, id, uid);
    if (b.status === 'done') {
      const run = db.prepare('SELECT task_id FROM entries WHERE end_ts IS NULL AND task_id IN (SELECT id FROM tasks WHERE user_id = ?)').get(uid);
      if (run && run.task_id === id) stopRunning(uid);
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/timer/stop' && m === 'POST') { stopRunning(uid); return send(res, 200, { ok: true }); }

  // Time entries
  if (p === '/api/entries' && m === 'GET') {
    const from = Number(url.searchParams.get('from')) || 0;
    const to = Number(url.searchParams.get('to')) || 8.64e15;
    const rows = db.prepare(`SELECT e.* FROM entries e JOIN tasks t ON t.id = e.task_id
      WHERE t.user_id = ? AND e.start_ts < ? AND COALESCE(e.end_ts, ?) > ? ORDER BY e.start_ts DESC`).all(uid, to, now(), from);
    return send(res, 200, plain(rows));
  }
  if (p === '/api/entries' && m === 'POST') {
    const b = await readBody(req);
    const task = Number(b.task_id); need(taskOwned(task, uid), 'Task not found');
    const s = Number(b.start_ts), e = Number(b.end_ts);
    need(Number.isFinite(s) && Number.isFinite(e) && e > s, 'End must be after start');
    const r = db.prepare('INSERT INTO entries (task_id, start_ts, end_ts, note) VALUES (?, ?, ?, ?)').run(task, s, e, cleanText(b.note, 500));
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/entries\/(\d+)$/))) {
    const id = Number(mm[1]);
    const cur = entryOwned(id, uid);
    need(cur, 'Entry not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      const s = 'start_ts' in b ? Number(b.start_ts) : cur.start_ts;
      const e = 'end_ts' in b ? (b.end_ts == null ? null : Number(b.end_ts)) : cur.end_ts;
      need(Number.isFinite(s) && (e == null || e > s), 'End must be after start');
      db.prepare('UPDATE entries SET start_ts = ?, end_ts = ?, note = ? WHERE id = ?').run(s, e, 'note' in b ? cleanText(b.note, 500) : cur.note, id);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM entries WHERE id = ?').run(id); return send(res, 200, { ok: true }); }
  }

  // Wins (career log). Proof is a link, one uploaded file, or both.
  if (p === '/api/wins' && m === 'POST') {
    const b = await readBody(req);
    const date = cleanDate(b.date); need(date, 'Date is required');
    const what = cleanText(b.what, 1000); need(what, 'Say what you did');
    const r = db.prepare('INSERT INTO wins (user_id, date, what, result, proof_url, stakeholders, company_goal, feedback, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(uid, date, what, cleanText(b.result, 1000), cleanProofUrl(b.proof_url), cleanText(b.stakeholders, 500), cleanText(b.company_goal, 500), cleanText(b.feedback, 5000), now());
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/wins\/(\d+)$/))) {
    const id = Number(mm[1]);
    const cur = winOwned(id, uid);
    need(cur, 'Win not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      db.prepare('UPDATE wins SET date = ?, what = ?, result = ?, proof_url = ?, stakeholders = ?, company_goal = ?, feedback = ? WHERE id = ? AND user_id = ?').run(
        'date' in b ? (cleanDate(b.date) || cur.date) : cur.date,
        'what' in b ? (cleanText(b.what, 1000) || cur.what) : cur.what,
        'result' in b ? cleanText(b.result, 1000) : cur.result,
        'proof_url' in b ? cleanProofUrl(b.proof_url) : cur.proof_url,
        'stakeholders' in b ? cleanText(b.stakeholders, 500) : cur.stakeholders,
        'company_goal' in b ? cleanText(b.company_goal, 500) : cur.company_goal,
        'feedback' in b ? cleanText(b.feedback, 5000) : cur.feedback,
        id, uid);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      removeWinFile(cur);
      db.prepare('DELETE FROM wins WHERE id = ? AND user_id = ?').run(id, uid);
      return send(res, 200, { ok: true });
    }
  }
  if ((mm = p.match(/^\/api\/wins\/(\d+)\/file$/))) {
    const id = Number(mm[1]);
    const cur = winOwned(id, uid);
    need(cur, 'Win not found');
    if (m === 'GET') {
      need(cur.proof_file, 'No file on this win');
      const buf = fs.readFileSync(path.join(UPLOAD_DIR, String(uid), cur.proof_file));
      return send(res, 200, buf, {
        'Content-Type': cur.proof_type,
        'Content-Disposition': `inline; filename="${(cur.proof_name || 'proof').replace(/[^\w .-]/g, '_')}"`,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store',
      });
    }
    if (m === 'POST') {
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const buf = await readRaw(req, MAX_UPLOAD);
      const ext = Object.hasOwn(WIN_FILE_TYPES, type) ? WIN_FILE_TYPES[type] : null;
      need(ext, 'Upload a PNG, JPG, GIF, WebP or PDF');
      need(buf.length > 0, 'That file is empty');
      const name = crypto.randomBytes(16).toString('hex') + ext;   // stored name is random, never the user's file name
      fs.mkdirSync(path.join(UPLOAD_DIR, String(uid)), { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, String(uid), name), buf, { mode: 0o600 });
      removeWinFile(cur);
      let display = '';
      try { display = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch {}
      db.prepare('UPDATE wins SET proof_file = ?, proof_name = ?, proof_type = ? WHERE id = ? AND user_id = ?')
        .run(name, cleanText(display, 200) || 'proof' + ext, type, id, uid);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      removeWinFile(cur);
      db.prepare('UPDATE wins SET proof_file = NULL, proof_name = NULL, proof_type = NULL WHERE id = ? AND user_id = ?').run(id, uid);
      return send(res, 200, { ok: true });
    }
  }

  // Full backup (your data only). JSON holds the rows; the zip adds the win proof files.
  if (p === '/api/backup' && m === 'GET') {
    return send(res, 200, backupDump(uid), { 'Content-Disposition': 'attachment; filename="worklog-backup.json"' });
  }
  if (p === '/api/backup.zip' && m === 'GET') {
    const dump = backupDump(uid);
    const files = [{ name: 'worklog-backup.json', data: Buffer.from(JSON.stringify(dump, null, 2)) }];
    for (const w of dump.wins) {
      if (!w.proof_file) continue;
      const full = path.join(UPLOAD_DIR, String(uid), w.proof_file);
      if (fs.existsSync(full)) files.push({ name: 'uploads/' + w.proof_file, data: fs.readFileSync(full) });
    }
    const stamp = new Date().toISOString().slice(0, 10);
    return send(res, 200, writeZip(files), { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="worklog-backup-${stamp}.zip"`, 'Cache-Control': 'no-store' });
  }
  if (p === '/api/restore' && m === 'POST') {
    return send(res, 200, restoreBackup(uid, await readRaw(req, MAX_RESTORE, 'That backup is over 200 MB')));
  }

  throw new HttpError(404, 'Not found');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
// Short content hashes so index.html can point at app.js?v=… and styles.css?v=… after a deploy.
const assetVersion = (name) => crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, name))).digest('hex').slice(0, 8);
const ASSET_VERSION = Object.fromEntries(
  fs.readdirSync(PUBLIC_DIR).filter((f) => /\.(js|css)$/.test(f)).map((f) => [f, assetVersion(f)]),
);
function htmlWithAssetVersions(html) {
  let out = html.toString('utf8');
  for (const [name, v] of Object.entries(ASSET_VERSION)) out = out.replaceAll(`"${name}"`, `"${name}?v=${v}"`);
  return out;
}
function sendIndex(res, html) {
  send(res, 200, htmlWithAssetVersions(html), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
}
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA fallback
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => e2 ? send(res, 404, 'Not found') : sendIndex(res, html));
    }
    if (path.basename(file) === 'index.html') return sendIndex(res, buf);
    send(res, 200, buf, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { throw new HttpError(400, 'Invalid URL'); }
    if (url.pathname === '/healthz') return send(res, 200, 'ok');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    serveStatic(req, res, url);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    send(res, status, { error: status === 500 ? 'Server error' : err.message });
  }
});

server.listen(PORT, () => console.log(`[worklog] listening on http://0.0.0.0:${PORT} — data in ${DATA_DIR}`));
const shutdown = () => { server.close(); try { db.close(); } catch {} process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
