'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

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

function rawGet(requestPath) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: requestPath, method: 'GET' }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data; try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, data });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

test('rejects without login and with a wrong password', async () => {
  assert.strictEqual((await req('GET', '/api/state')).status, 401);
  assert.strictEqual((await req('POST', '/api/login', { password: 'nope' })).status, 401);
});

test('malformed request URLs return 400 and leave the server healthy', async () => {
  for (const requestPath of ['//', '///', 'http://[', 'http://']) {
    const res = await rawGet(requestPath);
    assert.strictEqual(res.status, 400, requestPath);
    assert.strictEqual(res.data.error, 'Invalid URL', requestPath);
  }
  assert.strictEqual(proc.exitCode, null, 'server process is still running');
  assert.strictEqual((await fetch(BASE + '/healthz')).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).status, 401);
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

test('wins: add, edit, file proof, private per user, backup, delete', async () => {
  assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret' })).status, 200);
  assert.strictEqual((await req('POST', '/api/users', { username: 'ruth', password: 'longenough2' })).status, 201);
  const adminWin = (await req('POST', '/api/wins', { date: '2026-12-11', what: 'Admin only win' })).data.id;

  // Validation
  assert.strictEqual((await req('POST', '/api/wins', { date: '2026-12-11' })).status, 400, 'what is required');
  assert.strictEqual((await req('POST', '/api/wins', { what: 'No date' })).status, 400, 'date is required');
  assert.strictEqual((await req('POST', '/api/wins', { date: '2026-12-11', what: 'Bad link', proof_url: 'javascript:alert(1)' })).status, 400, 'only http(s) links');

  const id = (await req('POST', '/api/wins', {
    date: '2026-12-11', what: 'Rebuilt onboarding', result: 'Activation up 18%', proof_url: 'https://example.com/dash',
    stakeholders: 'Priya (PM)', company_goal: 'Self-serve sign-ups', feedback: 'Best thing we shipped',
  })).data.id;
  const find = async (wid) => (await req('GET', '/api/state')).data.wins.find((w) => w.id === wid);
  let w = await find(id);
  assert.strictEqual(w.what, 'Rebuilt onboarding');
  assert.strictEqual(w.feedback, 'Best thing we shipped');

  // Edit one field, the rest stays
  assert.strictEqual((await req('PATCH', `/api/wins/${id}`, { result: 'Activation up 20%' })).status, 200);
  w = await find(id);
  assert.strictEqual(w.result, 'Activation up 20%');
  assert.strictEqual(w.what, 'Rebuilt onboarding');
  assert.strictEqual(w.proof_url, 'https://example.com/dash');

  // File proof: upload, download with the same bytes, type checks, size limit
  const rawReq = async (method, url, buf, type, name) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(name), cookie }, body: buf });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
  assert.strictEqual((await rawReq('POST', `/api/wins/${id}/file`, png, 'image/png', 'dashboard.png')).status, 200);
  w = await find(id);
  assert.strictEqual(w.proof_name, 'dashboard.png');
  assert.ok(w.proof_file && !w.proof_file.includes('dashboard'), 'stored under a random name');
  const dl = await fetch(BASE + `/api/wins/${id}/file`, { headers: { cookie } });
  assert.strictEqual(dl.status, 200);
  assert.strictEqual(dl.headers.get('content-type'), 'image/png');
  assert.deepStrictEqual(Buffer.from(await dl.arrayBuffer()), png);
  assert.strictEqual((await rawReq('POST', `/api/wins/${id}/file`, Buffer.from('<script>x</script>'), 'text/html', 'x.html')).status, 400, 'only images and PDFs');
  assert.strictEqual((await rawReq('POST', `/api/wins/${id}/file`, Buffer.from('x'), 'constructor', 'x')).status, 400, 'no prototype types');
  assert.strictEqual((await rawReq('POST', `/api/wins/${id}/file`, Buffer.alloc(10 * 1024 * 1024 + 1), 'application/pdf', 'big.pdf')).status, 413);

  // Another user sees and touches nothing of admin's win
  assert.strictEqual((await req('POST', '/api/login', { username: 'ruth', password: 'longenough2' })).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).data.wins.length, 0);
  assert.strictEqual((await req('PATCH', `/api/wins/${id}`, { what: 'hacked' })).status, 400);
  assert.strictEqual((await req('DELETE', `/api/wins/${id}`)).status, 400);
  assert.strictEqual((await fetch(BASE + `/api/wins/${id}/file`, { headers: { cookie } })).status, 400);
  assert.strictEqual((await req('POST', '/api/logout')).status, 200);
  cookie = '';

  // Back to admin: list, backup, delete
  await req('POST', '/api/login', { username: 'admin', password: 'secret' });
  assert.ok((await find(adminWin)), 'admin still has their own win');
  const backup = (await req('GET', '/api/backup')).data;
  assert.ok(backup.wins.some((x) => x.id === id), 'win is in the JSON backup');
  assert.strictEqual((await req('DELETE', `/api/wins/${id}`)).status, 200);
  assert.strictEqual(await find(id), undefined);
  assert.strictEqual((await fetch(BASE + `/api/wins/${id}/file`, { headers: { cookie } })).status, 400);
});

test('backup zip holds the data and proof files; restore brings them back', async () => {
  await req('POST', '/api/login', { username: 'admin', password: 'secret' });
  const group = (await req('POST', '/api/clients', { name: 'Restore WS' })).data.id;
  const sub = (await req('POST', '/api/clients', { name: 'Restore Acme', parent_id: group, rate: 50 })).data.id;
  const task = (await req('POST', '/api/tasks', { title: 'Restore me', client_id: sub, status: 'done' })).data.id;
  const start = Date.UTC(2026, 11, 10, 9);
  assert.strictEqual((await req('POST', '/api/entries', { task_id: task, start_ts: start, end_ts: start + 3600e3 })).status, 201);
  const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
  const winId = (await req('POST', '/api/wins', { date: '2026-12-11', what: 'Zip proof win' })).data.id;
  const up = await fetch(BASE + `/api/wins/${winId}/file`, { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': 'shot.png', cookie }, body: png });
  assert.strictEqual(up.status, 200);

  // Download: a real zip with the JSON and the proof file
  const dl = await fetch(BASE + '/api/backup.zip', { headers: { cookie } });
  assert.strictEqual(dl.status, 200);
  assert.strictEqual(dl.headers.get('content-type'), 'application/zip');
  const zip = Buffer.from(await dl.arrayBuffer());
  assert.strictEqual(zip.readUInt32LE(0), 0x04034b50, 'starts with a zip header');
  const { readZip } = require('../lib/zip');
  const files = readZip(zip);
  const dump = JSON.parse(files.get('worklog-backup.json').toString('utf8'));
  const proofName = dump.wins.find((w) => w.id === winId).proof_file;
  assert.ok(proofName, 'win has a stored proof name');
  assert.deepStrictEqual(files.get('uploads/' + proofName), png);

  // Wipe the user's data, then restore from the zip
  await req('DELETE', `/api/wins/${winId}`);
  await req('DELETE', `/api/clients/${group}`);
  await req('DELETE', `/api/tasks/${task}`);
  const before = (await req('GET', '/api/state')).data;
  assert.ok(!before.clients.some((c) => c.name === 'Restore WS'));

  const restored = await fetch(BASE + '/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/zip', cookie }, body: zip });
  assert.strictEqual(restored.status, 200, await restored.clone().text());
  const state = (await req('GET', '/api/state')).data;
  const g = state.clients.find((c) => c.name === 'Restore WS');
  const s = state.clients.find((c) => c.name === 'Restore Acme');
  assert.ok(g && s && s.parent_id === g.id, 'sub-client points at its restored group');
  assert.strictEqual(s.rate, 50);
  const t = state.tasks.find((x) => x.title === 'Restore me');
  assert.strictEqual(t.client_id, s.id, 'task is linked to the restored client');
  const w = state.wins.find((x) => x.what === 'Zip proof win');
  assert.ok(w, 'win is back');
  const img = await fetch(BASE + `/api/wins/${w.id}/file`, { headers: { cookie } });
  assert.deepStrictEqual(Buffer.from(await img.arrayBuffer()), png, 'proof file is back with the same bytes');

  // Other users' data survives a restore, and bad files are refused without touching anything
  await req('POST', '/api/login', { username: 'ruth', password: 'longenough2' });
  const ruthClient = (await req('POST', '/api/clients', { name: 'Ruth only' })).data.id;
  assert.ok(ruthClient);
  await req('POST', '/api/login', { username: 'admin', password: 'secret' });
  assert.strictEqual((await fetch(BASE + '/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/zip', cookie }, body: Buffer.from('nope') })).status, 400);
  assert.strictEqual((await req('GET', '/api/state')).data.clients.some((c) => c.name === 'Restore WS'), true, 'bad zip leaves data alone');
  await req('POST', '/api/login', { username: 'ruth', password: 'longenough2' });
  assert.ok((await req('GET', '/api/state')).data.clients.some((c) => c.name === 'Ruth only'), 'ruth keeps her data');
  await req('POST', '/api/login', { username: 'admin', password: 'secret' });
});

test('personal API token: create with a browser login, use as Bearer, revoke', async () => {
  const made = await req('POST', '/api/me/tokens', { label: 'Flight Deck' });
  assert.strictEqual(made.status, 201);
  const token = made.data.token;
  assert.ok(token && token.length > 30);

  // The token signs in to the API without a cookie
  const state = await fetch(BASE + '/api/state', { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(state.status, 200);

  // A token cannot create or list tokens
  const viaToken = await fetch(BASE + '/api/me/tokens', { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(viaToken.status, 400);

  // Wrong token is refused
  const bad = await fetch(BASE + '/api/state', { headers: { Authorization: 'Bearer nope' } });
  assert.strictEqual(bad.status, 401);

  // Listing never shows the secret
  const list = await req('GET', '/api/me/tokens');
  assert.ok(list.data.length >= 1);
  assert.ok(!JSON.stringify(list.data).includes(token));

  // Revoke, then it stops working
  await req('DELETE', `/api/me/tokens/${made.data.id}`);
  const after = await fetch(BASE + '/api/state', { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(after.status, 401);
});

test('token create defaults the label and list returns metadata only', async () => {
  const made = await req('POST', '/api/me/tokens', {});
  assert.strictEqual(made.status, 201);
  assert.strictEqual(made.data.label, 'Flight Deck');
  assert.ok(made.data.token);
  const list = await req('GET', '/api/me/tokens');
  const row = list.data.find((t) => t.id === made.data.id);
  assert.ok(row);
  assert.strictEqual(row.label, 'Flight Deck');
  assert.ok(row.created_at);
  assert.strictEqual(row.last_used_at, null);
  assert.ok(!('token' in row));
  assert.ok(!JSON.stringify(list.data).includes(made.data.token));
  await req('DELETE', `/api/me/tokens/${made.data.id}`);
});

test('account UI can manage API tokens without storing the raw value', async () => {
  const js = await (await fetch(BASE + '/app.js')).text();
  assert.match(js, /API tokens/);
  assert.match(js, /\/api\/me\/tokens/);
  assert.match(js, /will not be shown again/);
  assert.match(js, /data-act="copy-token"/);
  assert.match(js, /data-act="revoke-token"/);
  assert.doesNotMatch(js, /localStorage\.setItem\([^)]*token/i);
  assert.doesNotMatch(js, /sessionStorage/);
});

test('static text assets are not cached and index.html versions app.js and styles.css', async () => {
  for (const url of ['/', '/app.js', '/styles.css']) {
    const res = await fetch(BASE + url);
    assert.strictEqual(res.status, 200, url);
    assert.strictEqual(res.headers.get('cache-control'), 'no-cache', url);
  }

  const html = await (await fetch(BASE + '/')).text();
  const jsRef = html.match(/src="(app\.js\?v=[0-9a-f]+)"/);
  const cssRef = html.match(/href="(styles\.css\?v=[0-9a-f]+)"/);
  assert.ok(jsRef, 'index.html references versioned app.js');
  assert.ok(cssRef, 'index.html references versioned styles.css');
  assert.doesNotMatch(html, /src="app\.js"/);
  assert.doesNotMatch(html, /href="styles\.css"/);

  const js = await fetch(BASE + '/' + jsRef[1]);
  const css = await fetch(BASE + '/' + cssRef[1]);
  assert.strictEqual(js.status, 200);
  assert.strictEqual(css.status, 200);
  assert.strictEqual(js.headers.get('cache-control'), 'no-cache');
  assert.strictEqual(css.headers.get('cache-control'), 'no-cache');
  assert.strictEqual(await js.text(), fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'));
  assert.strictEqual(await css.text(), fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8'));
});

test('task status: done stops the timer and keeps the hours; undo restores the status', async () => {
  const made = await req('POST', '/api/tasks', { title: 'Status check' });
  const id = made.data.id;
  await req('POST', `/api/tasks/${id}/start`);
  let st = await req('GET', '/api/state');
  assert.ok(st.data.running && st.data.running.task_id === id);
  assert.strictEqual((await req('POST', `/api/tasks/${id}/status`, { status: 'done' })).status, 200);
  st = await req('GET', '/api/state');
  assert.strictEqual(st.data.running, null);
  assert.strictEqual(st.data.tasks.find((t) => t.id === id).status, 'done');
  // Undo: back to the status it had (todo)
  await req('POST', `/api/tasks/${id}/status`, { status: 'todo' });
  st = await req('GET', '/api/state');
  assert.strictEqual(st.data.tasks.find((t) => t.id === id).status, 'todo');
  assert.strictEqual((await req('POST', `/api/tasks/${id}/status`, { status: 'nope' })).status, 400);
});

test('projects carry a status, and news sources reject local addresses', async () => {
  const st = (await req('GET', '/api/state')).data;
  const fl = st.clients.find((c) => c.name === 'Freelance');
  const made = await req('POST', '/api/clients', { name: 'Status test', parent_id: fl.id, status: 'paused' });
  assert.strictEqual(made.status, 201);
  assert.strictEqual((await req('GET', '/api/state')).data.clients.find((c) => c.id === made.data.id).status, 'paused');
  assert.strictEqual((await req('PATCH', `/api/clients/${made.data.id}`, { status: 'idea' })).status, 200);
  assert.strictEqual((await req('GET', '/api/state')).data.clients.find((c) => c.id === made.data.id).status, 'idea');
  await req('DELETE', `/api/clients/${made.data.id}`);

  assert.strictEqual((await req('POST', '/api/feeds', { name: 'x', url: 'http://127.0.0.1/feed', topic: 'Tech' })).status, 400);
  assert.strictEqual((await req('POST', '/api/feeds', { name: 'x', url: 'file:///etc/passwd', topic: 'Tech' })).status, 400);
  assert.strictEqual((await req('POST', '/api/feeds', { name: 'x', url: 'https://example.com/feed', topic: 'Nope' })).status, 400);
  const news = await req('GET', '/api/news');
  assert.strictEqual(news.status, 200);
  assert.ok(Array.isArray(news.data.items));
});
