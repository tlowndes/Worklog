'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createRedditClient,
  DEFAULT_USER_AGENT,
  MISSING_KEYS,
  TOKEN_URL,
  API_ORIGIN,
} = require('../lib/reddit');

const KEYS = { REDDIT_CLIENT_ID: 'cid-test', REDDIT_CLIENT_SECRET: 'super-secret-value' };

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function listing(posts) {
  return { data: { children: posts.map((data) => ({ data })) } };
}

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls);
  };
  return { fetchImpl, calls };
}

function client(handler, extra = {}) {
  const { fetchImpl, calls } = mockFetch(handler);
  const reddit = createRedditClient({ fetch: fetchImpl, env: { ...KEYS, ...extra.env }, now: extra.now });
  return { reddit, calls };
}

test('Reddit: missing keys throw a friendly error and do not call the network', async () => {
  const { fetchImpl, calls } = mockFetch(() => { throw new Error('should not fetch'); });
  const reddit = createRedditClient({ fetch: fetchImpl, env: {} });
  await assert.rejects(() => reddit.fetchRedditFeed('selfhosted'), { message: MISSING_KEYS });
  assert.strictEqual(calls.length, 0);
});

test('Reddit: client credentials token is cached and oauth.reddit.com is used', async () => {
  const { reddit, calls } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(200, { access_token: 'tok-one', expires_in: 3600, token_type: 'bearer' });
    if (url === `${API_ORIGIN}/r/selfhosted/about`) return jsonResponse(200, { data: { over18: false } });
    if (url.startsWith(`${API_ORIGIN}/r/selfhosted/hot`)) {
      return jsonResponse(200, listing([
        { title: 'Safe post', over_18: false, permalink: '/r/selfhosted/comments/abc/safe/', created_utc: 1798200000 },
        { title: 'Adult post', over_18: true, permalink: '/r/selfhosted/comments/def/adult/', created_utc: 1798200000 },
      ]));
    }
    throw new Error('unexpected ' + url);
  });

  const items = await reddit.fetchRedditFeed('selfhosted');
  assert.deepStrictEqual(items.map((i) => i.title), ['Safe post']);
  assert.strictEqual(items[0].link, 'https://www.reddit.com/r/selfhosted/comments/abc/safe/');

  const tokenCall = calls.find((c) => c.url === TOKEN_URL);
  assert.ok(tokenCall);
  assert.strictEqual(tokenCall.init.method, 'POST');
  assert.strictEqual(tokenCall.init.body, 'grant_type=client_credentials');
  assert.strictEqual(tokenCall.init.headers.Authorization, 'Basic ' + Buffer.from('cid-test:super-secret-value').toString('base64'));
  assert.strictEqual(tokenCall.init.headers['User-Agent'], DEFAULT_USER_AGENT);
  assert.ok(calls.every((c) => c.url === TOKEN_URL || c.url.startsWith(API_ORIGIN)));
  assert.ok(!calls.some((c) => /www\.reddit\.com\/r\//.test(c.url)));

  const about = calls.find((c) => c.url.endsWith('/about'));
  assert.strictEqual(about.init.headers.Authorization, 'Bearer tok-one');

  await reddit.fetchRedditFeed('selfhosted');
  assert.strictEqual(calls.filter((c) => c.url === TOKEN_URL).length, 1);
});

test('Reddit: custom User-Agent is sent', async () => {
  const ua = 'linux:worklog:v1.0.0 (by /u/nasowner)';
  const { reddit, calls } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
    if (url.endsWith('/about')) return jsonResponse(200, { data: { over18: false } });
    return jsonResponse(200, listing([{ title: 'Hi', permalink: '/r/homelab/comments/a/hi/' }]));
  }, { env: { REDDIT_USER_AGENT: ua } });
  await reddit.fetchRedditFeed('homelab');
  assert.ok(calls.every((c) => c.init.headers['User-Agent'] === ua));
});

test('Reddit: refreshes the token shortly before it expires', async () => {
  let t = 1_000_000;
  let issued = 0;
  const { reddit, calls } = client((url) => {
    if (url === TOKEN_URL) {
      issued += 1;
      return jsonResponse(200, { access_token: 'tok-' + issued, expires_in: 120 });
    }
    if (url.endsWith('/about')) return jsonResponse(200, { data: { over18: false } });
    return jsonResponse(200, listing([{ title: 'Hi', permalink: '/r/seo/comments/a/hi/' }]));
  }, { now: () => t });

  await reddit.fetchRedditFeed('SEO');
  t += 30_000;
  await reddit.fetchRedditFeed('SEO');
  assert.strictEqual(calls.filter((c) => c.url === TOKEN_URL).length, 1);

  t += 40_000; // 70s elapsed; 120s token with 60s skew should refresh
  await reddit.fetchRedditFeed('SEO');
  assert.strictEqual(calls.filter((c) => c.url === TOKEN_URL).length, 2);
  const lastAbout = [...calls].reverse().find((c) => c.url.endsWith('/about'));
  assert.strictEqual(lastAbout.init.headers.Authorization, 'Bearer tok-2');
});

test('Reddit: a 401 listing response refreshes the token and retries', async () => {
  let tokens = 0;
  let aboutHits = 0;
  const { reddit, calls } = client((url, init) => {
    if (url === TOKEN_URL) {
      tokens += 1;
      return jsonResponse(200, { access_token: 'tok-' + tokens, expires_in: 3600 });
    }
    if (url.endsWith('/about')) {
      aboutHits += 1;
      if (aboutHits === 1) return jsonResponse(401, { message: 'Unauthorized' });
      assert.strictEqual(init.headers.Authorization, 'Bearer tok-2');
      return jsonResponse(200, { data: { over18: false } });
    }
    return jsonResponse(200, listing([{ title: 'Hi', permalink: '/r/gaming/comments/a/hi/' }]));
  });

  const items = await reddit.fetchRedditFeed('gaming');
  assert.strictEqual(items[0].title, 'Hi');
  assert.strictEqual(tokens, 2);
  assert.strictEqual(aboutHits, 2);
  assert.strictEqual(calls.filter((c) => c.url === TOKEN_URL).length, 2);
});

test('Reddit: adult subreddits are rejected', async () => {
  const { reddit, calls } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
    if (url.endsWith('/about')) return jsonResponse(200, { data: { over18: true } });
    throw new Error('hot listing should not be fetched for an adult subreddit');
  });
  await assert.rejects(() => reddit.fetchRedditFeed('gonewild'), { message: 'Adult subreddits are not allowed' });
  assert.ok(!calls.some((c) => c.url.includes('/hot')));
});

test('Reddit: errors never include the secret or token', async () => {
  const { reddit } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(401, { error: 'invalid_grant', access_token: 'leaked-token' });
    throw new Error('no');
  });
  try {
    await reddit.fetchRedditFeed('selfhosted');
    assert.fail('expected failure');
  } catch (e) {
    assert.ok(!String(e.message).includes('super-secret-value'));
    assert.ok(!String(e.message).includes('leaked-token'));
    assert.ok(!String(e.message).includes('cid-test'));
    assert.match(e.message, /Reddit login failed/);
  }
});

test('Reddit: a listing with only adult posts is treated as empty', async () => {
  const { reddit } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
    if (url.endsWith('/about')) return jsonResponse(200, { data: { over_18: false } });
    return jsonResponse(200, listing([{ title: 'Nope', over_18: true, permalink: '/r/x/comments/a/n/' }]));
  });
  await assert.rejects(() => reddit.fetchRedditFeed('x'), { message: 'No safe headlines found' });
});

test('Reddit: missing keys show on Reddit sources and leave /api/news working', async () => {
  const PORT = 3997;
  const BASE = `http://127.0.0.1:${PORT}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-reddit-'));
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dir,
      APP_PASSWORD: 'secret',
      REDDIT_CLIENT_ID: '',
      REDDIT_CLIENT_SECRET: '',
    },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { await fetch(BASE + '/healthz'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
      if (i === 49) throw new Error('server did not start');
    }

    let cookie = '';
    async function req(method, url, body) {
      const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch { data = text; }
      return { status: res.status, data };
    }

    assert.strictEqual((await req('POST', '/api/login', { username: 'admin', password: 'secret' })).status, 200);
    const added = await req('POST', '/api/feeds', { name: 'r/selfhosted', url: 'https://www.reddit.com/r/selfhosted/.rss', topic: 'Reddit' });
    assert.strictEqual(added.status, 201);
    const news = await req('GET', '/api/news');
    assert.strictEqual(news.status, 200);
    assert.ok(Array.isArray(news.data.items));
    const source = news.data.sources.find((s) => s.name === 'r/selfhosted');
    assert.ok(source);
    assert.strictEqual(source.error, MISSING_KEYS);
    assert.ok(!JSON.stringify(news.data).toLowerCase().includes('bearer '));
  } finally {
    proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
