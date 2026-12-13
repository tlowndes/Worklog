// Worklog — self-hosted work time tracker. Zero dependencies (Node 22.13+ built-in SQLite).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PASSWORD = process.env.APP_PASSWORD || '';
const PUBLIC_DIR = path.join(__dirname, 'public');
const COOKIE = 'worklog_session';
const SESSION_DAYS = 30;

fs.mkdirSync(DATA_DIR, { recursive: true });

// Session secret: env, else generated once and kept in the data folder.
const secretFile = path.join(DATA_DIR, '.secret');
const SECRET = process.env.SESSION_SECRET || (() => {
  if (fs.existsSync(secretFile)) return fs.readFileSync(secretFile, 'utf8').trim();
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, s, { mode: 0o600 });
  return s;
})();

if (!PASSWORD) console.warn('[worklog] APP_PASSWORD is not set — login is disabled. Set it before exposing this beyond your network.');

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'worklog.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  color TEXT,
  rate REAL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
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
`);

// Seed the two top-level groups on first run.
if (db.prepare('SELECT COUNT(*) AS n FROM clients').get().n === 0) {
  const ins = db.prepare('INSERT INTO clients (name, parent_id, color, created_at) VALUES (?, NULL, ?, ?)');
  ins.run('WS', '#0F766E', Date.now());
  ins.run('Freelance', '#C2410C', Date.now());
}

const now = () => Date.now();
const plain = (rows) => rows.map((r) => ({ ...r }));

// ---------- Auth ----------
const sign = (exp) => `${exp}.${crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex')}`;
function validSession(req) {
  if (!PASSWORD) return true;
  const raw = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return false;
  const token = decodeURIComponent(raw.slice(COOKIE.length + 1));
  const [exp] = token.split('.');
  if (!exp || Number(exp) < now()) return false;
  const good = sign(exp);
  return token.length === good.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(good));
}
function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
const failedLogins = new Map(); // ip -> { count, until }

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
const cleanText = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const cleanDate = (v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const cleanColor = (v) => (v && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null);

// ---------- Data access ----------
function getState() {
  const clients = plain(db.prepare('SELECT * FROM clients ORDER BY parent_id IS NOT NULL, name COLLATE NOCASE').all());
  const tasks = plain(db.prepare(`
    SELECT t.*, COALESCE(SUM(COALESCE(e.end_ts, ?) - e.start_ts), 0) / 1000 AS seconds
    FROM tasks t LEFT JOIN entries e ON e.task_id = t.id
    GROUP BY t.id ORDER BY t.position, t.id`).all(now()));
  const running = db.prepare('SELECT * FROM entries WHERE end_ts IS NULL ORDER BY start_ts DESC LIMIT 1').get();
  return { clients, tasks, running: running ? { ...running } : null, serverTime: now() };
}
function stopRunning(at = now()) {
  db.prepare('UPDATE entries SET end_ts = ? WHERE end_ts IS NULL').run(at);
}
function clientExists(id) { return !!db.prepare('SELECT 1 FROM clients WHERE id = ?').get(id); }
function taskExists(id) { return !!db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(id); }

// ---------- Routes ----------
async function api(req, res, url) {
  const m = req.method;
  const p = url.pathname;
  let mm;

  if (p === '/api/login' && m === 'POST') {
    const ip = req.socket.remoteAddress;
    const f = failedLogins.get(ip);
    if (f && f.until > now()) throw new HttpError(429, 'Too many attempts. Try again in a minute.');
    const { password } = await readBody(req);
    if (!PASSWORD || passwordMatches(password || '')) {
      failedLogins.delete(ip);
      const exp = now() + SESSION_DAYS * 864e5;
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${encodeURIComponent(sign(exp))}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}` });
    }
    const count = (f?.count || 0) + 1;
    failedLogins.set(ip, { count, until: count >= 5 ? now() + 60e3 : 0 });
    throw new HttpError(401, 'Wrong password');
  }
  if (p === '/api/logout' && m === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
  }
  if (p === '/api/session' && m === 'GET') return send(res, 200, { authed: validSession(req), passwordSet: !!PASSWORD });

  if (!validSession(req)) throw new HttpError(401, 'Not logged in');

  if (p === '/api/state' && m === 'GET') return send(res, 200, getState());

  // Clients
  if (p === '/api/clients' && m === 'POST') {
    const b = await readBody(req);
    const name = cleanText(b.name, 100); need(name, 'Name is required');
    const parent = b.parent_id ? Number(b.parent_id) : null;
    if (parent) need(clientExists(parent), 'Parent client not found');
    const r = db.prepare('INSERT INTO clients (name, parent_id, color, rate, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, parent, cleanColor(b.color), b.rate === '' || b.rate == null ? null : Number(b.rate), now());
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/clients\/(\d+)$/))) {
    const id = Number(mm[1]);
    need(clientExists(id), 'Client not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      const cur = db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
      let parent = 'parent_id' in b ? (b.parent_id ? Number(b.parent_id) : null) : cur.parent_id;
      if (parent) {
        need(parent !== id && clientExists(parent), 'Invalid parent');
        // prevent cycles
        let walk = parent;
        while (walk) { need(walk !== id, 'A client cannot sit under its own sub-client'); walk = db.prepare('SELECT parent_id FROM clients WHERE id = ?').get(walk)?.parent_id; }
      }
      db.prepare('UPDATE clients SET name = ?, parent_id = ?, color = ?, rate = ?, archived = ? WHERE id = ?').run(
        'name' in b ? (cleanText(b.name, 100) || cur.name) : cur.name,
        parent,
        'color' in b ? cleanColor(b.color) : cur.color,
        'rate' in b ? (b.rate === '' || b.rate == null ? null : Number(b.rate)) : cur.rate,
        'archived' in b ? (b.archived ? 1 : 0) : cur.archived,
        id);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM clients WHERE id = ?').run(id); return send(res, 200, { ok: true }); }
  }

  // Tasks
  if (p === '/api/tasks' && m === 'POST') {
    const b = await readBody(req);
    const title = cleanText(b.title, 200); need(title, 'Title is required');
    const client = b.client_id ? Number(b.client_id) : null;
    if (client) need(clientExists(client), 'Client not found');
    const status = ['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo';
    const pos = (db.prepare('SELECT MAX(position) AS p FROM tasks WHERE status = ?').get(status).p || 0) + 1;
    const r = db.prepare('INSERT INTO tasks (title, client_id, status, due_date, notes, position, created_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(title, client, status, cleanDate(b.due_date), cleanText(b.notes, 5000), pos, now(), status === 'done' ? now() : null);
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/tasks\/(\d+)$/))) {
    const id = Number(mm[1]);
    need(taskExists(id), 'Task not found');
    if (m === 'PATCH') {
      const b = await readBody(req);
      const cur = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      const status = 'status' in b && ['todo', 'doing', 'done'].includes(b.status) ? b.status : cur.status;
      const client = 'client_id' in b ? (b.client_id ? Number(b.client_id) : null) : cur.client_id;
      if (client) need(clientExists(client), 'Client not found');
      db.prepare('UPDATE tasks SET title = ?, client_id = ?, status = ?, due_date = ?, notes = ?, position = ?, done_at = ? WHERE id = ?').run(
        'title' in b ? (cleanText(b.title, 200) || cur.title) : cur.title,
        client, status,
        'due_date' in b ? cleanDate(b.due_date) : cur.due_date,
        'notes' in b ? cleanText(b.notes, 5000) : cur.notes,
        'position' in b && Number.isFinite(Number(b.position)) ? Number(b.position) : cur.position,
        status === 'done' ? (cur.done_at || now()) : null,
        id);
      if (status === 'done') {
        const run = db.prepare('SELECT task_id FROM entries WHERE end_ts IS NULL').get();
        if (run && run.task_id === id) stopRunning();
      }
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { db.prepare('DELETE FROM tasks WHERE id = ?').run(id); return send(res, 200, { ok: true }); }
  }
  if ((mm = p.match(/^\/api\/tasks\/(\d+)\/start$/)) && m === 'POST') {
    const id = Number(mm[1]);
    need(taskExists(id), 'Task not found');
    const t = now();
    stopRunning(t);
    db.prepare('INSERT INTO entries (task_id, start_ts) VALUES (?, ?)').run(id, t);
    db.prepare("UPDATE tasks SET status = 'doing', done_at = NULL WHERE id = ? AND status = 'todo'").run(id);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/timer/stop' && m === 'POST') { stopRunning(); return send(res, 200, { ok: true }); }

  // Time entries
  if (p === '/api/entries' && m === 'GET') {
    const from = Number(url.searchParams.get('from')) || 0;
    const to = Number(url.searchParams.get('to')) || 8.64e15;
    const rows = db.prepare('SELECT * FROM entries WHERE start_ts < ? AND COALESCE(end_ts, ?) > ? ORDER BY start_ts DESC').all(to, now(), from);
    return send(res, 200, plain(rows));
  }
  if (p === '/api/entries' && m === 'POST') {
    const b = await readBody(req);
    const task = Number(b.task_id); need(taskExists(task), 'Task not found');
    const s = Number(b.start_ts), e = Number(b.end_ts);
    need(Number.isFinite(s) && Number.isFinite(e) && e > s, 'End must be after start');
    const r = db.prepare('INSERT INTO entries (task_id, start_ts, end_ts, note) VALUES (?, ?, ?, ?)').run(task, s, e, cleanText(b.note, 500));
    return send(res, 201, { id: Number(r.lastInsertRowid) });
  }
  if ((mm = p.match(/^\/api\/entries\/(\d+)$/))) {
    const id = Number(mm[1]);
    const cur = db.prepare('SELECT * FROM entries WHERE id = ?').get(id);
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

  // Full backup
  if (p === '/api/backup' && m === 'GET') {
    const dump = {
      exported_at: new Date().toISOString(),
      clients: plain(db.prepare('SELECT * FROM clients').all()),
      tasks: plain(db.prepare('SELECT * FROM tasks').all()),
      entries: plain(db.prepare('SELECT * FROM entries').all()),
    };
    return send(res, 200, dump, { 'Content-Disposition': 'attachment; filename="worklog-backup.json"' });
  }

  throw new HttpError(404, 'Not found');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA fallback
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => e2 ? send(res, 404, 'Not found') : send(res, 200, html, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' }));
    }
    send(res, 200, buf, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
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
