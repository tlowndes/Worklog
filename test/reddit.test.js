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
  TOKEN_URL,
  API_ORIGIN,
  RATE_LIMIT,
  ADULT,
} = require('../lib/reddit');
const { parseRedditRss, isAdultSubreddit, redditRssUrl } = require('../lib/feeds');

const KEYS = { REDDIT_CLIENT_ID: 'cid-test', REDDIT_CLIENT_SECRET: 'super-secret-value' };

function headers(map = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower[String(name).toLowerCase()] || null };
}

function jsonResponse(status, body, extra = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headers(extra.headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function textResponse(status, body, extra = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headers(extra.headers),
    text: async () => body,
    json: async () => { throw new Error('not json'); },
  };
}

function listing(posts) {
  return { data: { children: posts.map((data) => ({ data })) } };
}

function atomFeed(entries, extraHeader = '') {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <category term="webdesign" label="r/webdesign"/>
  <title>webdesign</title>
  ${extraHeader}
  ${entries.join('\n')}
</feed>`;
}

function atomEntry({ title, href, nsfw = false, thumb = 'https://b.thumbs.redditmedia.com/abc.jpg', body = 'A short summary' }) {
  const cat = nsfw ? '<category term="nsfw" label="nsfw"/>' : '<category term="webdesign" label="r/webdesign"/>';
  const rating = nsfw ? '<media:rating>adult</media:rating>' : '';
  return `<entry>
    <author><name>/u/alice</name><uri>https://www.reddit.com/user/alice</uri></author>
    ${cat}
    ${rating}
    <content type="html">&lt;div class="md"&gt;${body}&lt;/div&gt; submitted by /u/alice [link] [comments]</content>
    <id>t3_abc</id>
    <link href="${href}" />
    <updated>2026-12-28T12:00:00+00:00</updated>
    <published>2026-12-28T12:00:00+00:00</published>
    <title>${title}</title>
    <media:thumbnail url="${thumb}" />
  </entry>`;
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
  const reddit = createRedditClient({
    fetch: fetchImpl,
    env: extra.env || {},
    now: extra.now,
    sleep: extra.sleep || (async () => {}),
    cacheTtl: extra.cacheTtl == null ? 0 : extra.cacheTtl,
    rssGap: extra.rssGap == null ? 0 : extra.rssGap,
  });
  return { reddit, calls };
}

test('Reddit RSS: finds adult subreddit names and parses a realistic Atom sample', () => {
  assert.ok(isAdultSubreddit('gonewild'));
  assert.ok(isAdultSubreddit('NSFW_GIF'));
  assert.ok(!isAdultSubreddit('webdesign'));
  const xml = atomFeed([
    atomEntry({ title: 'CSS grid is enough', href: 'https://www.reddit.com/r/webdesign/comments/abc/css/' }),
    atomEntry({ title: 'Weekend nudes', href: 'https://www.reddit.com/r/webdesign/comments/def/nudes/', nsfw: true }),
  ]);
  const items = parseRedditRss(xml);
  assert.deepStrictEqual(items.map((i) => i.title), ['CSS grid is enough']);
  assert.strictEqual(items[0].link, 'https://www.reddit.com/r/webdesign/comments/abc/css/');
  assert.strictEqual(items[0].image, 'https://b.thumbs.redditmedia.com/abc.jpg');
});

test('Reddit: without keys, reads old.reddit.com RSS and does not ask for an API key', async () => {
  const xml = atomFeed([
    atomEntry({ title: 'Safe post', href: 'https://www.reddit.com/r/webdesign/comments/abc/safe/' }),
    atomEntry({ title: 'Adult post', href: 'https://www.reddit.com/r/webdesign/comments/def/adult/', nsfw: true, thumb: 'https://www.redditstatic.com/nsfw.png' }),
  ]);
  const { reddit, calls } = client((url) => {
    if (url === redditRssUrl('webdesign')) return textResponse(200, xml);
    throw new Error('unexpected ' + url);
  });
  const items = await reddit.fetchRedditFeed('webdesign');
  assert.deepStrictEqual(items.map((i) => i.title), ['Safe post']);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://old.reddit.com/r/webdesign/.rss');
  assert.strictEqual(calls[0].init.headers['User-Agent'], DEFAULT_USER_AGENT);
  assert.ok(!calls.some((c) => c.url === TOKEN_URL || c.url.startsWith(API_ORIGIN)));
});

test('Reddit: caches a subreddit and shares one in-flight RSS request', async () => {
  let hits = 0;
  const xml = atomFeed([atomEntry({ title: 'Cached', href: 'https://www.reddit.com/r/selfhosted/comments/a/c/' })]);
  const { reddit, calls } = client(async (url) => {
    hits += 1;
    await new Promise((r) => setTimeout(r, 20));
    if (url === redditRssUrl('selfhosted')) return textResponse(200, xml);
    throw new Error('unexpected ' + url);
  }, { cacheTtl: 60_000 });
  const [a, b] = await Promise.all([reddit.fetchRedditFeed('selfhosted'), reddit.fetchRedditFeed('selfhosted')]);
  assert.strictEqual(a[0].title, 'Cached');
  assert.strictEqual(b[0].title, 'Cached');
  await reddit.fetchRedditFeed('selfhosted');
  assert.strictEqual(hits, 1);
  assert.strictEqual(calls.length, 1);
});

test('Reddit: a 429 response is friendly and backs off', async () => {
  let t = 1_000_000;
  let hits = 0;
  const { reddit } = client((url) => {
    hits += 1;
    return textResponse(429, '', { headers: { 'retry-after': '30' } });
  }, { now: () => t, cacheTtl: 60_000 });
  await assert.rejects(() => reddit.fetchRedditFeed('homelab'), { message: RATE_LIMIT });
  await assert.rejects(() => reddit.fetchRedditFeed('homelab'), { message: RATE_LIMIT });
  assert.strictEqual(hits, 1);
  t += 31_000;
  await assert.rejects(() => reddit.fetchRedditFeed('homelab'), { message: RATE_LIMIT });
  assert.strictEqual(hits, 2);
});

test('Reddit: over-18 and quarantine redirects are refused', async () => {
  const { reddit } = client((url) => textResponse(302, '', { headers: { location: 'https://old.reddit.com/over18?dest=' + encodeURIComponent(url) } }));
  await assert.rejects(() => reddit.fetchRedditFeed('hiddenclub'), { message: ADULT });
  const q = client(() => textResponse(302, '', { headers: { location: 'https://old.reddit.com/quarantine?dest=%2Fr%2Fweird' } }));
  await assert.rejects(() => q.reddit.fetchRedditFeed('weird'), { message: ADULT });
});

test('Reddit: blocklisted adult subreddits are refused without fetching', async () => {
  const { reddit, calls } = client(() => { throw new Error('should not fetch'); });
  await assert.rejects(() => reddit.fetchRedditFeed('gonewild'), { message: ADULT });
  assert.strictEqual(calls.length, 0);
});

test('Reddit: client credentials token is cached and oauth.reddit.com is used when keys are set', async () => {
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
  }, { env: KEYS });

  const items = await reddit.fetchRedditFeed('selfhosted');
  assert.deepStrictEqual(items.map((i) => i.title), ['Safe post']);
  const tokenCall = calls.find((c) => c.url === TOKEN_URL);
  assert.ok(tokenCall);
  assert.strictEqual(tokenCall.init.body, 'grant_type=client_credentials');
  assert.strictEqual(tokenCall.init.headers.Authorization, 'Basic ' + Buffer.from('cid-test:super-secret-value').toString('base64'));
  assert.ok(!calls.some((c) => c.url.includes('old.reddit.com')));
});

test('Reddit: OAuth still refreshes on 401 and near expiry', async () => {
  let t = 1_000_000;
  let issued = 0;
  let aboutHits = 0;
  const { reddit, calls } = client((url, init) => {
    if (url === TOKEN_URL) {
      issued += 1;
      return jsonResponse(200, { access_token: 'tok-' + issued, expires_in: 120 });
    }
    if (url.endsWith('/about')) {
      aboutHits += 1;
      if (aboutHits === 1) return jsonResponse(401, { message: 'Unauthorized' });
      return jsonResponse(200, { data: { over18: false } });
    }
    return jsonResponse(200, listing([{ title: 'Hi', permalink: '/r/seo/comments/a/hi/' }]));
  }, { env: KEYS, now: () => t });

  await reddit.fetchRedditFeed('SEO');
  assert.strictEqual(issued, 2);
  t += 70_000;
  await reddit.fetchRedditFeed('SEO');
  assert.strictEqual(calls.filter((c) => c.url === TOKEN_URL).length, 3);
});

test('Reddit: OAuth adult subreddits are rejected', async () => {
  const { reddit, calls } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
    if (url.endsWith('/about')) return jsonResponse(200, { data: { over18: true } });
    throw new Error('hot listing should not be fetched for an adult subreddit');
  }, { env: KEYS });
  await assert.rejects(() => reddit.fetchRedditFeed('hiddenclub'), { message: ADULT });
  assert.ok(!calls.some((c) => c.url.includes('/hot')));
});

test('Reddit: OAuth errors never include the secret or token', async () => {
  const { reddit } = client((url) => {
    if (url === TOKEN_URL) return jsonResponse(401, { error: 'invalid_grant', access_token: 'leaked-token' });
    if (url.includes('old.reddit.com')) return textResponse(403, 'Blocked');
    throw new Error('no');
  }, { env: KEYS });
  try {
    await reddit.fetchRedditFeed('selfhosted');
    assert.fail('expected failure');
  } catch (e) {
    assert.ok(!String(e.message).includes('super-secret-value'));
    assert.ok(!String(e.message).includes('leaked-token'));
    assert.ok(!String(e.message).includes('cid-test'));
  }
});

test('Reddit: adding a blocklisted subreddit is refused, and missing keys do not break /api/news', async () => {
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
    const blocked = await req('POST', '/api/feeds', { name: 'r/gonewild', url: 'https://www.reddit.com/r/gonewild/.rss', topic: 'Reddit' });
    assert.strictEqual(blocked.status, 400);
    assert.strictEqual(blocked.data.error, ADULT);
    const added = await req('POST', '/api/feeds', { name: 'r/selfhosted', url: 'https://www.reddit.com/r/selfhosted/.rss', topic: 'Reddit' });
    assert.strictEqual(added.status, 201);
    const news = await req('GET', '/api/news');
    assert.strictEqual(news.status, 200);
    const source = news.data.sources.find((s) => s.name === 'r/selfhosted');
    assert.ok(source);
    assert.notStrictEqual(source.error, 'Reddit needs an API key: add REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET');
  } finally {
    proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
