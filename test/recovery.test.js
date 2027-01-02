'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = 3998;
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dir, cookie = '';

async function req(method, url, body, extra = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', cookie, ...extra.headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookie: set ? set.split(';')[0] : cookie };
}

async function waitFor(base) {
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/healthz'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('server did not start');
}

function startServer(port, dataDir, extraEnv = {}) {
  return spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, APP_PASSWORD: 'secret-admin', ...extraEnv },
    stdio: 'ignore',
  });
}

function totp(secret) {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const bytes = [];
  for (const c of secret) { value = (value << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(c).digest();
  const o = h[h.length - 1] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function runCli(args, dataDir = dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'scripts', 'reset-password.js'), ...args], {
      env: { ...process.env, DATA_DIR: dataDir },
    });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-recovery-'));
  proc = startServer(PORT, dir);
  await waitFor(BASE);
});
after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('login screen offers forgot password and recovery codes stay in memory only', async () => {
  const js = await (await fetch(BASE + '/app.js')).text();
  assert.match(js, /Forgot password\?/);
  assert.match(js, /\/api\/password-reset/);
  assert.match(js, /\/api\/me\/recovery-codes/);
  assert.match(js, /will not be shown again/);
  assert.match(js, /still need your authenticator/);
  assert.doesNotMatch(js, /localStorage\.setItem\([^)]*recovery/i);
  assert.doesNotMatch(js, /sessionStorage/);
});

test('recovery codes: generate once, remaining count, hashed at rest, regenerate', async () => {
  assert.strictEqual((await req('GET', '/api/me/recovery-codes')).status, 401);
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret-admin' })).status, 200);
  assert.deepStrictEqual((await req('GET', '/api/me/recovery-codes')).data, { remaining: 0 });

  assert.strictEqual((await req('POST', '/api/me/recovery-codes', { password: 'wrong-password' })).status, 400);
  const made = await req('POST', '/api/me/recovery-codes', { password: 'secret-admin' });
  assert.strictEqual(made.status, 200);
  assert.strictEqual(made.data.remaining, 10);
  assert.strictEqual(made.data.codes.length, 10);
  assert.ok(made.data.codes.every((c) => /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c)));
  assert.strictEqual((await req('GET', '/api/me/recovery-codes')).data.remaining, 10);
  assert.ok(!JSON.stringify((await req('GET', '/api/me/recovery-codes')).data).includes(made.data.codes[0]));

  const db = new DatabaseSync(path.join(dir, 'worklog.db'));
  const rows = db.prepare('SELECT code_hash FROM recovery_codes').all();
  db.close();
  assert.strictEqual(rows.length, 10);
  for (const row of rows) {
    assert.match(row.code_hash, /^[a-f0-9]{64}$/);
    assert.ok(!made.data.codes.some((c) => row.code_hash.includes(c.replace(/-/g, ''))));
  }

  const token = (await req('POST', '/api/me/tokens', { label: 'test' })).data.token;
  const viaToken = await fetch(BASE + '/api/me/recovery-codes', { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(viaToken.status, 400);

  const old = made.data.codes[0];
  const again = await req('POST', '/api/me/recovery-codes', { password: 'secret-admin' });
  assert.strictEqual(again.status, 200);
  assert.strictEqual(again.data.remaining, 10);
  cookie = '';
  const reusedOld = await req('POST', '/api/password-reset', { username: 'admin', code: old, password: 'new-password-1' });
  assert.strictEqual(reusedOld.status, 401);
  assert.strictEqual(reusedOld.data.error, 'Wrong username or recovery code');
  made.codes = again.data.codes;
  globalThis.__codes = again.data.codes;
});

test('password reset: success, reuse, unknown user, short password, session invalidation', async () => {
  const codes = globalThis.__codes;
  assert.ok(codes?.length);

  cookie = '';
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret-admin' })).status, 200);
  const live = cookie;
  assert.strictEqual((await req('GET', '/api/state')).status, 200);

  cookie = '';
  const unknown = await req('POST', '/api/password-reset', { username: 'nobody', code: codes[0], password: 'new-password-1' });
  const wrong = await req('POST', '/api/password-reset', { username: 'admin', code: 'AAAA-AAAA-AAAA', password: 'new-password-1' });
  assert.strictEqual(unknown.status, 401);
  assert.strictEqual(wrong.status, 401);
  assert.strictEqual(unknown.data.error, wrong.data.error);
  assert.strictEqual(unknown.data.error, 'Wrong username or recovery code');

  assert.strictEqual((await req('POST', '/api/password-reset', { username: 'admin', code: codes[0], password: 'short' })).status, 400);

  const reset = await req('POST', '/api/password-reset', { username: 'admin', code: codes[0].toLowerCase(), password: 'new-password-1' });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.data.ok, true);
  assert.strictEqual(reset.data.totp_enabled, false);

  cookie = live;
  assert.strictEqual((await req('GET', '/api/state')).status, 401, 'old session is signed out');
  cookie = '';
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret-admin' })).status, 401);
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'new-password-1' })).status, 200);
  assert.strictEqual((await req('GET', '/api/me/recovery-codes')).data.remaining, 9);

  cookie = '';
  const reuse = await req('POST', '/api/password-reset', { username: 'admin', code: codes[0], password: 'new-password-2' });
  assert.strictEqual(reuse.status, 401);
  assert.strictEqual(reuse.data.error, 'Wrong username or recovery code');
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'new-password-1' })).status, 200);
});

test('password reset leaves 2FA on and still asks for the authenticator', async () => {
  await req('POST', '/api/login', { username: 'admin', password: 'new-password-1' });
  const { secret } = (await req('POST', '/api/me/2fa/setup')).data;
  assert.strictEqual((await req('POST', '/api/me/2fa/enable', { code: totp(secret) })).status, 200);
  const codes = (await req('POST', '/api/me/recovery-codes', { password: 'new-password-1' })).data.codes;

  cookie = '';
  const reset = await req('POST', '/api/password-reset', { username: 'admin', code: codes[1], password: 'new-password-2' });
  assert.strictEqual(reset.status, 200);
  assert.strictEqual(reset.data.totp_enabled, true);

  const step1 = await req('POST', '/api/login', { username: 'admin', password: 'new-password-2' });
  assert.deepStrictEqual(step1.data, { totp: true });
  assert.strictEqual((await req('GET', '/api/state')).status, 401);
  assert.strictEqual((await req('POST', '/api/login/2fa', { code: totp(secret) })).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).status, 200);
  globalThis.__totpSecret = secret;
});

test('CLI reset fallback changes the password and can turn 2FA off', async () => {
  cookie = '';
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'new-password-2' })).status, 200);
  assert.strictEqual((await req('POST', '/api/login/2fa', { code: totp(globalThis.__totpSecret) })).status, 200);
  const live = cookie;

  const bad = await runCli(['admin', 'short']);
  assert.notStrictEqual(bad.code, 0);
  const missing = await runCli(['nobody', 'cli-password-1']);
  assert.notStrictEqual(missing.code, 0);

  const ok = await runCli(['admin', 'cli-password-1']);
  assert.strictEqual(ok.code, 0, ok.err);
  assert.match(ok.out, /Password reset for "admin"/);
  assert.match(ok.out, /authenticator/);

  cookie = live;
  assert.strictEqual((await req('GET', '/api/state')).status, 401, 'CLI reset signs out existing sessions');
  cookie = '';
  const step1 = await req('POST', '/api/login', { username: 'admin', password: 'cli-password-1' });
  assert.deepStrictEqual(step1.data, { totp: true }, 'CLI reset keeps 2FA unless asked');

  const off = await runCli(['admin', 'cli-password-2', '--disable-2fa']);
  assert.strictEqual(off.code, 0, off.err);
  cookie = '';
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'cli-password-2' })).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).status, 200);
});

test('additive migration keeps existing users and data', async () => {
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-migrate-'));
  const db = new DatabaseSync(path.join(migDir, 'worklog.db'));
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE clients (
      id INTEGER PRIMARY KEY,
      user_id INTEGER,
      name TEXT NOT NULL,
      parent_id INTEGER,
      color TEXT,
      rate REAL,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY,
      user_id INTEGER,
      title TEXT NOT NULL,
      client_id INTEGER,
      status TEXT NOT NULL DEFAULT 'todo',
      due_date TEXT,
      notes TEXT,
      position REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      done_at INTEGER
    );
  `);
  db.prepare('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, 1, ?)').run('admin', hashPassword('legacy-pass'), Date.now());
  db.prepare('INSERT INTO clients (user_id, name, created_at) VALUES (1, ?, ?)').run('Kept Client', Date.now());
  db.close();

  const migPort = 3997;
  const migBase = `http://127.0.0.1:${migPort}`;
  const child = startServer(migPort, migDir, { APP_PASSWORD: '' });
  try {
    await waitFor(migBase);
    const login = await fetch(migBase + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'legacy-pass' }) });
    assert.strictEqual(login.status, 200);
    const migCookie = login.headers.get('set-cookie').split(';')[0];
    const state = await fetch(migBase + '/api/state', { headers: { cookie: migCookie } });
    assert.strictEqual(state.status, 200);
    const body = await state.json();
    assert.ok(body.clients.some((c) => c.name === 'Kept Client'));
    const remaining = await fetch(migBase + '/api/me/recovery-codes', { headers: { cookie: migCookie } });
    assert.strictEqual(remaining.status, 200);
    assert.deepStrictEqual(await remaining.json(), { remaining: 0 });

    const upgraded = new DatabaseSync(path.join(migDir, 'worklog.db'));
    const cols = upgraded.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    assert.ok(cols.includes('session_gen'));
    assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'recovery_codes'").get());
    upgraded.close();
  } finally {
    child.kill();
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('password reset attempts are rate-limited like login', async () => {
  const rlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-reset-rl-'));
  const rlPort = 3996;
  const rlBase = `http://127.0.0.1:${rlPort}`;
  const child = startServer(rlPort, rlDir);
  try {
    await waitFor(rlBase);
    const post = async (body) => {
      const res = await fetch(rlBase + '/api/password-reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, data: await res.json() };
    };
    for (let i = 0; i < 5; i++) {
      const fail = await post({ username: 'admin', code: 'BBBB-BBBB-BBBB', password: 'new-password-9' });
      assert.strictEqual(fail.status, 401, `attempt ${i + 1}`);
    }
    const blocked = await post({ username: 'admin', code: 'BBBB-BBBB-BBBB', password: 'new-password-9' });
    assert.strictEqual(blocked.status, 429);
    assert.match(blocked.data.error, /Too many attempts/);
  } finally {
    child.kill();
    fs.rmSync(rlDir, { recursive: true, force: true });
  }
});
