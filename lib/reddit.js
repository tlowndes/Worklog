'use strict';
// App-only Reddit OAuth (client credentials) for subreddit listings.
// Tokens stay in memory. Secrets and tokens are never logged or put in errors.
const { parseRedditListing } = require('./feeds');

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const API_ORIGIN = 'https://oauth.reddit.com';
const DEFAULT_USER_AGENT = 'linux:worklog:v1.0.0 (by /u/worklog)';
const MISSING_KEYS = 'Reddit needs an API key: add REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET';
const TOKEN_SKEW_MS = 60e3;
const FETCH_MS = 8000;

function redditCredentials(env = process.env) {
  const id = String(env.REDDIT_CLIENT_ID || '').trim();
  const secret = String(env.REDDIT_CLIENT_SECRET || '').trim();
  const userAgent = String(env.REDDIT_USER_AGENT || '').trim() || DEFAULT_USER_AGENT;
  return { id, secret, userAgent, configured: Boolean(id && secret) };
}

function createRedditClient(opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const now = opts.now || Date.now;
  const env = opts.env || process.env;
  let cache = { token: '', expiresAt: 0 };
  let inflight = null;

  function reset() {
    cache = { token: '', expiresAt: 0 };
    inflight = null;
  }

  async function requestToken() {
    const { id, secret, userAgent, configured } = redditCredentials(env);
    if (!configured) throw new Error(MISSING_KEYS);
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
    if (!res.ok) throw new Error(`Reddit login failed (${res.status})`);
    let json;
    try { json = await res.json(); } catch { throw new Error('Reddit login returned an unreadable response'); }
    const token = json && typeof json.access_token === 'string' ? json.access_token : '';
    if (!token) throw new Error('Reddit login did not return a token');
    let expiresIn = Number(json.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) expiresIn = 3600;
    // OAuth uses seconds-until-expiry. Treat a unix timestamp as already-absolute.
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

  async function apiGet(path, retried = false) {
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
    if (!res.ok) throw new Error(`Reddit answered ${res.status}`);
    try { return await res.json(); } catch { throw new Error('Reddit returned an unreadable listing'); }
  }

  async function fetchRedditFeed(sub) {
    if (!redditCredentials(env).configured) throw new Error(MISSING_KEYS);
    const name = encodeURIComponent(sub);
    const about = await apiGet(`/r/${name}/about`);
    const info = about && about.data ? about.data : about;
    if (info && (info.over18 || info.over_18)) throw new Error('Adult subreddits are not allowed');
    const list = await apiGet(`/r/${name}/hot?limit=25&raw_json=1`);
    const items = parseRedditListing(list);
    if (!items.length) throw new Error('No safe headlines found');
    return items;
  }

  return { fetchRedditFeed, getToken, reset, redditCredentials: () => redditCredentials(env) };
}

const defaultClient = createRedditClient();

module.exports = {
  DEFAULT_USER_AGENT,
  MISSING_KEYS,
  TOKEN_URL,
  API_ORIGIN,
  redditCredentials,
  createRedditClient,
  fetchRedditFeed: (sub) => defaultClient.fetchRedditFeed(sub),
  resetRedditAuth: () => defaultClient.reset(),
};
