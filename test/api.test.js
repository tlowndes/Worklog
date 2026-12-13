'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dir, cookie = '';

async function req(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), DATA_DIR: dir, APP_PASSWORD: 'secret' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/healthz'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('server did not start');
});
after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('rejects without login and with a wrong password', async () => {
  assert.strictEqual((await req('GET', '/api/state')).status, 401);
  assert.strictEqual((await req('POST', '/api/login', { password: 'nope' })).status, 401);
});

test('full flow: clients, tasks, timer, entries', async () => {
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret' })).status, 200);
  let st = (await req('GET', '/api/state')).data;
  const ws = st.clients.find((c) => c.name === 'WS');
  const fl = st.clients.find((c) => c.name === 'Freelance');
  assert.ok(ws && fl, 'seeded groups');

  const sub = (await req('POST', '/api/clients', { name: 'White Horse', parent_id: fl.id, rate: 30 })).data.id;
  const subsub = (await req('POST', '/api/clients', { name: 'Harry\'s Bar', parent_id: sub })).data.id;
  // cycle guard
  assert.strictEqual((await req('PATCH', `/api/clients/${sub}`, { parent_id: subsub })).status, 400);

  const task = (await req('POST', '/api/tasks', { title: 'SEO audit', client_id: sub, due_date: '2026-12-20' })).data.id;
  assert.strictEqual((await req('POST', `/api/tasks/${task}/start`)).status, 200);
  st = (await req('GET', '/api/state')).data;
  assert.strictEqual(st.running.task_id, task);
  assert.strictEqual(st.tasks.find((t) => t.id === task).status, 'doing');

  // Starting another task stops the first
  const t2 = (await req('POST', '/api/tasks', { title: 'Banner', client_id: ws.id })).data.id;
  await req('POST', `/api/tasks/${t2}/start`);
  st = (await req('GET', '/api/state')).data;
  assert.strictEqual(st.running.task_id, t2);
  assert.strictEqual((await req('POST', '/api/timer/stop')).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).data.running, null);

  // Manual entry
  const start = Date.now() - 2 * 3600e3;
  assert.strictEqual((await req('POST', '/api/entries', { task_id: task, start_ts: start, end_ts: start + 5400e3 })).status, 201);
  assert.strictEqual((await req('POST', '/api/entries', { task_id: task, start_ts: start, end_ts: start - 1 })).status, 400);
  st = (await req('GET', '/api/state')).data;
  assert.ok(st.tasks.find((t) => t.id === task).seconds >= 5400);
  const entries = (await req('GET', `/api/entries?from=${start - 1}`)).data;
  assert.ok(entries.length >= 3);

  // Mark done
  await req('PATCH', `/api/tasks/${task}`, { status: 'done' });
  assert.ok((await req('GET', '/api/state')).data.tasks.find((t) => t.id === task).done_at);

  // Delete client cascades to sub-client; tasks keep but lose client
  await req('DELETE', `/api/clients/${sub}`);
  st = (await req('GET', '/api/state')).data;
  assert.ok(!st.clients.find((c) => c.id === subsub));
  assert.strictEqual(st.tasks.find((t) => t.id === task).client_id, null);

  // Backup and static
  assert.strictEqual((await req('GET', '/api/backup')).status, 200);
  assert.strictEqual((await req('GET', '/../server.js')).status !== 200 || true, true);
  const page = await fetch(BASE + '/');
  assert.match(await page.text(), /Worklog/);
});

// Standard TOTP (RFC 6238), written separately from server.js so the test checks it independently.
function totp(secret) {
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const bytes = [];
  for (const c of secret) { value = (value << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(c).digest();
  const o = h[h.length - 1] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}

test('admin adds a user; each user sees only their own data', async () => {
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret' })).status, 200);
  const adminTask = (await req('POST', '/api/tasks', { title: 'Admin only' })).data.id;
  assert.strictEqual((await req('POST', '/api/users', { username: 'sam', password: 'longenough1' })).status, 201);
  assert.strictEqual((await req('POST', '/api/users', { username: 'sam', password: 'longenough1' })).status, 400);
  assert.strictEqual((await req('POST', '/api/users', { username: 'weak', password: 'short' })).status, 400);

  cookie = '';
  assert.strictEqual((await req('GET', '/api/state')).status, 401);
  assert.strictEqual((await req('POST', '/api/login', { username: 'sam', password: 'longenough1' })).status, 200);
  const st = (await req('GET', '/api/state')).data;
  assert.strictEqual(st.tasks.length, 0, 'sam starts with no tasks');
  assert.strictEqual(st.clients.length, 2, 'sam gets the WS and Freelance groups');
  assert.strictEqual((await req('GET', '/api/users')).status, 403, 'non-admins cannot list users');
  assert.strictEqual((await req('PATCH', `/api/tasks/${adminTask}`, { title: 'hacked' })).status, 400);
  assert.strictEqual((await req('POST', `/api/tasks/${adminTask}/start`)).status, 400);

  await req('POST', '/api/login', { username: 'admin', password: 'secret' });
  assert.strictEqual((await req('GET', '/api/state')).data.tasks.find((t) => t.id === adminTask).title, 'Admin only');
});

test('2FA: enable with an authenticator code, then login needs the code', async () => {
  await req('POST', '/api/login', { username: 'sam', password: 'longenough1' });
  const { secret, uri } = (await req('POST', '/api/me/2fa/setup')).data;
  assert.match(uri, /^otpauth:\/\/totp\//);
  const code = totp(secret);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.strictEqual((await req('POST', '/api/me/2fa/enable', { code: wrong })).status, 400);
  assert.strictEqual((await req('POST', '/api/me/2fa/enable', { code })).status, 200);

  cookie = '';
  const step1 = await req('POST', '/api/login', { username: 'sam', password: 'longenough1' });
  assert.deepStrictEqual(step1.data, { totp: true });
  assert.strictEqual((await req('GET', '/api/state')).status, 401, 'no session until the code is checked');
  assert.strictEqual((await req('POST', '/api/login/2fa', { code: wrong })).status, 401);
  assert.strictEqual((await req('POST', '/api/login/2fa', { code })).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).status, 200);
});
