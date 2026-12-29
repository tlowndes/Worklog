'use strict';
// Reddit subreddit feeds. Default path is old.reddit.com RSS (no API keys).
// If REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET are set, OAuth is tried first.
// Tokens stay in memory. Secrets and tokens are never logged or put in errors.
const {
  parseRedditListing, parseRedditRss, redditRssUrl, isAdultSubreddit, redditMarkupIsAdult,
} = require('./feeds');

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const API_ORIGIN = 'https://oauth.reddit.com';
const DEFAULT_USER_AGENT = 'linux:worklog:v1.0.0 (by /u/worklog)';
const TOKEN_SKEW_MS = 60e3;
const FETCH_MS = 8000;
const CACHE_TTL_MS = 3 * 60 * 60e3;
const RSS_GAP_MS = 1100;
const DEFAULT_BACKOFF_MS = 15 * 60e3;
const ADULT = 'Adult subreddits are not allowed';
const RATE_LIMIT = 'Reddit is rate-limiting requests. Try again later.';

function redditCredentials(env = process.env) {
  const id = String(env.REDDIT_CLIENT_ID || '').trim();
  const secret = String(env.REDDIT_CLIENT_SECRET || '').trim();
  const userAgent = String(env.REDDIT_USER_AGENT || '').trim() || DEFAULT_USER_AGENT;
  return { id, secret, userAgent, configured: Boolean(id && secret) };
}

function header(res, name) {
  return res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
}

function createRedditClient(opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const now = opts.now || Date.now;
  const env = opts.env || process.env;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const cacheTtl = opts.cacheTtl == null ? CACHE_TTL_MS : opts.cacheTtl;
  const rssGap = opts.rssGap == null ? RSS_GAP_MS : opts.rssGap;
  let cache = { token: '', expiresAt: 0 };
  let inflight = null;
  const subCache = new Map();
  const subInflight = new Map();
  let backoffUntil = 0;
  let rssChain = Promise.resolve();
  let lastRssAt = 0;

  function reset() {
    cache = { token: '', expiresAt: 0 };
    inflight = null;
    subCache.clear();
    subInflight.clear();
    backoffUntil = 0;
    rssChain = Promise.resolve();
    lastRssAt = 0;
  }

  function adultError() {
    return new Error(ADULT);
  }

  async function requestToken() {
    const { id, secret, userAgent, configured } = redditCredentials(env);
    if (!configured) throw new Error('Reddit OAuth is not configured');
    const basic = Buffer.from(`${id}:${secret}`).toString('base64');
    let res;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': userAgent,
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(FETCH_MS),
      });
    } catch {
      throw new Error('Could not reach Reddit to get an API token');
    }
    if (res.status === 429) throw rateLimitError(res);
    if (!res.ok) throw new Error(`Reddit login failed (${res.status})`);
    let json;
    try { json = await res.json(); } catch { throw new Error('Reddit login returned an unreadable response'); }
    const token = json && typeof json.access_token === 'string' ? json.access_token : '';
    if (!token) throw new Error('Reddit login did not return a token');
    let expiresIn = Number(json.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) expiresIn = 3600;
    const expiresAt = expiresIn > 1e9 ? expiresIn * 1000 : now() + expiresIn * 1000;
    cache = { token, expiresAt };
    return token;
  }

  async function getToken(force = false) {
    if (!force && cache.token && now() < cache.expiresAt - TOKEN_SKEW_MS) return cache.token;
    if (!force && inflight) return inflight;
    if (force) {
      cache = { token: '', expiresAt: 0 };
      inflight = null;
    }
    inflight = requestToken().finally(() => { inflight = null; });
    return inflight;
  }

  function rateLimitError(res) {
    const retry = Number(header(res, 'retry-after'));
    const wait = Number.isFinite(retry) && retry > 0 ? retry * 1000 : DEFAULT_BACKOFF_MS;
    backoffUntil = Math.max(backoffUntil, now() + wait);
    return new Error(RATE_LIMIT);
  }

  function checkBackoff() {
    if (now() < backoffUntil) throw new Error(RATE_LIMIT);
  }

  async function apiGet(path, retried = false) {
    checkBackoff();
    const { userAgent } = redditCredentials(env);
    const token = await getToken(false);
    let res;
    try {
      res = await fetchImpl(API_ORIGIN + path, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': userAgent },
        signal: AbortSignal.timeout(FETCH_MS),
      });
    } catch {
      throw new Error('Could not reach Reddit');
    }
    if (res.status === 401 && !retried) {
      await getToken(true);
      return apiGet(path, true);
    }
    if (res.status === 429) throw rateLimitError(res);
    if (!res.ok) throw new Error(`Reddit answered ${res.status}`);
    try { return await res.json(); } catch { throw new Error('Reddit returned an unreadable listing'); }
  }

  async function fetchOauth(sub) {
    const name = encodeURIComponent(sub);
    const about = await apiGet(`/r/${name}/about`);
    const info = about && about.data ? about.data : about;
    if (info && (info.over18 || info.over_18 || info.quarantine)) throw adultError();
    const list = await apiGet(`/r/${name}/hot?limit=25&raw_json=1`);
    const items = parseRedditListing(list);
    if (!items.length) throw new Error('No safe headlines found');
    return items;
  }

  function redirectTarget(res, fromUrl) {
    const loc = header(res, 'location');
    if (!loc) return '';
    try { return new URL(loc, fromUrl).href; } catch { return loc; }
  }

  function inspectRedirect(url) {
    if (/over18|quarantine/i.test(url)) throw adultError();
    if (/\/login\b/i.test(url)) throw new Error('Reddit blocked this request');
  }

  async function fetchRssOnce(sub) {
    checkBackoff();
    const { userAgent } = redditCredentials(env);
    const url = redditRssUrl(sub);
    let res;
    try {
      res = await fetchImpl(url, {
        redirect: 'manual',
        headers: { 'User-Agent': userAgent, Accept: 'application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8' },
        signal: AbortSignal.timeout(FETCH_MS),
      });
    } catch {
      throw new Error('Could not reach Reddit');
    }
    if (res.status >= 300 && res.status < 400) {
      inspectRedirect(redirectTarget(res, url));
      throw new Error(`Reddit answered ${res.status}`);
    }
    if (res.status === 429) throw rateLimitError(res);
    if (!res.ok) throw new Error(`Reddit answered ${res.status}`);
    let body;
    try { body = await res.text(); } catch { throw new Error('Reddit returned an unreadable listing'); }
    if (/<html[\s>]/i.test(body)) {
      if (redditMarkupIsAdult(body)) throw adultError();
      throw new Error('Reddit returned a block page');
    }
    const items = parseRedditRss(body);
    if (!items.length) throw new Error('No safe headlines found');
    return items;
  }

  function enqueueRss(sub) {
    const run = rssChain.then(async () => {
      const wait = lastRssAt ? rssGap - (now() - lastRssAt) : 0;
      if (wait > 0) await sleep(wait);
      try { return await fetchRssOnce(sub); }
      finally { lastRssAt = now(); }
    });
    rssChain = run.then(() => {}, () => {});
    return run;
  }

  async function loadSub(sub) {
    if (isAdultSubreddit(sub)) throw adultError();
    if (redditCredentials(env).configured) {
      try { return await fetchOauth(sub); }
      catch (e) {
        if (e.message === ADULT || e.message === RATE_LIMIT) throw e;
        // Keys are optional. If OAuth fails, fall back to the public RSS feed.
      }
    }
    return enqueueRss(sub);
  }

  async function fetchRedditFeed(sub) {
    const key = String(sub || '').toLowerCase();
    const hit = subCache.get(key);
    const ttl = hit && hit.error === RATE_LIMIT ? Math.max(0, backoffUntil - hit.at) : (hit && hit.error ? 60e3 : cacheTtl);
    if (hit && now() - hit.at < ttl) {
      if (hit.error) throw new Error(hit.error);
      return hit.items;
    }
    if (subInflight.has(key)) return subInflight.get(key);
    const pending = loadSub(sub).then((items) => {
      subCache.set(key, { at: now(), items, error: null });
      return items;
    }).catch((e) => {
      const error = e.message || 'Could not load this source';
      subCache.set(key, { at: now(), items: [], error });
      throw e;
    }).finally(() => { subInflight.delete(key); });
    subInflight.set(key, pending);
    return pending;
  }

  return { fetchRedditFeed, getToken, reset, redditCredentials: () => redditCredentials(env) };
}

const defaultClient = createRedditClient();

module.exports = {
  DEFAULT_USER_AGENT,
  TOKEN_URL,
  API_ORIGIN,
  ADULT,
  RATE_LIMIT,
  redditCredentials,
  createRedditClient,
  fetchRedditFeed: (sub) => defaultClient.fetchRedditFeed(sub),
  resetRedditAuth: () => defaultClient.reset(),
};
