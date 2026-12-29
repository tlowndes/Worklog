'use strict';
// RSS and Atom parsing, plus the address checks used for news sources.
const net = require('node:net');

const decodeEntities = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');

// Text of the first <name>…</name> inside a block, with CDATA and tags stripped.
function tagText(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  if (!m) return '';
  return decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'))
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// Raw inner HTML of the first <name> element, CDATA unwrapped (used to find images).
function rawTag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1') : '';
}

// Only http and https addresses are kept for links and images.
function safeUrl(u) {
  const s = String(u || '').trim();
  return /^https?:\/\//i.test(s) && s.length <= 500 ? s : '';
}

// Atom links carry the address in href; RSS puts it in the element text.
function linkOf(block) {
  const m = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i);
  return safeUrl(m ? decodeEntities(m[1]) : tagText(block, 'link'));
}

// A short plain-text summary, cut at a word boundary.
function summarise(text, max = 180) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return cut.slice(0, space > 60 ? space : max).trimEnd() + '…';
}

// First usable image in an item: media tags, then an image enclosure, then an <img> in the body.
function imageOf(block) {
  const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}=["']([^"']+)["']`, 'i')); return m ? decodeEntities(m[1]) : ''; };
  for (const m of block.matchAll(/<media:(?:thumbnail|content)\b[^>]*>/gi)) {
    const u = safeUrl(attr(m[0], 'url'));
    if (u) return u;
  }
  for (const m of block.matchAll(/<enclosure\b[^>]*>/gi)) {
    if (/^image\//i.test(attr(m[0], 'type'))) {
      const u = safeUrl(attr(m[0], 'url'));
      if (u) return u;
    }
  }
  const body = decodeEntities(rawTag(block, 'description') + rawTag(block, 'content:encoded') + rawTag(block, 'content') + rawTag(block, 'summary'));
  const img = body.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
  return img ? safeUrl(img[1]) : '';
}

// Returns up to `limit` items: { title, link, date, summary, image }. Date is ISO text or null.
function parseFeed(xml, limit = 15) {
  const blocks = String(xml).match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  const items = [];
  for (const b of blocks) {
    const title = tagText(b, 'title');
    if (!title) continue;
    const raw = tagText(b, 'pubDate') || tagText(b, 'published') || tagText(b, 'updated');
    const when = raw ? new Date(raw) : null;
    const text = tagText(b, 'description') || tagText(b, 'summary') || tagText(b, 'content');
    items.push({
      title,
      link: linkOf(b),
      date: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null,
      summary: summarise(text),
      image: imageOf(b),
    });
    if (items.length >= limit) break;
  }
  return items;
}

// Reddit: a subreddit feed is read from old.reddit.com RSS, or from the OAuth JSON listing when keys are set.
// Returns the subreddit name for a reddit.com address, or null.
function redditSubreddit(feedUrl) {
  let u;
  try { u = new URL(feedUrl); } catch { return null; }
  if (!/(^|\.)reddit\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/r\/([A-Za-z0-9_]{2,21})(?:\/|$)/);
  return m ? m[1] : null;
}

// Well-known adult communities. RSS has no over_18 flag, so these are refused up front.
const ADULT_SUBREDDITS = new Set([
  'gonewild', 'gonewild30plus', 'gonewildplus', 'nsfw', 'nsfw_gif', 'nsfw_gifs', 'nsfwgifs',
  'porn', 'pornid', 'rule34', 'realgirls', 'nsfwcosplay', 'nsfw_snapchat', 'dirtysmall',
  'legalteens', 'collegesluts', 'adorableporn', 'holdthemoan', 'onoff', 'celebnsfw',
  'nsfw_html5', 'randomactsofblowjob', 'slutwife', 'hotwife', 'milf', 'pawg',
  'bustypetite', 'ass', 'boobs', 'booty', 'cumsluts', 'girlsinyogapants',
]);
const ADULT_SUB_RE = /(nsfw|nsfl|porn|xxx|hentai|gonewild|rule34|onlyfans)/i;
const ADULT_TEXT_RE = /\b(nsfw|nsfl|xxx|porn|porno|onlyfans|hentai|rule\s*34|gonewild|nudes?|blowjob|cumshot)\b|\[(?:nsfw|nsfl)\]|\b18\s*\+/i;

function isAdultSubreddit(name) {
  const s = String(name || '').toLowerCase();
  return ADULT_SUBREDDITS.has(s) || ADULT_SUB_RE.test(s);
}

function looksAdultText(text) {
  return ADULT_TEXT_RE.test(String(text || ''));
}

function redditRssUrl(sub) {
  return `https://old.reddit.com/r/${encodeURIComponent(sub)}/.rss`;
}

// True when a Reddit interstitial, feed header, or entry markup marks adult or quarantined content.
function redditMarkupIsAdult(markup) {
  const s = String(markup || '');
  if (/\/over18|quarantine|must be 18|over.?18|are you over/i.test(s)) return true;
  if (/media:rating[^>]*adult/i.test(s)) return true;
  if (/<category\b[^>]*(?:term|label)=["'][^"']*nsfw/i.test(s)) return true;
  if (/\bnsfw\b/i.test(s) && /thumbnail|category|over_18|over18/i.test(s)) return true;
  return looksAdultText(s.replace(/<[^>]+>/g, ' '));
}

function entryIsAdult(block) {
  if (redditMarkupIsAdult(block)) return true;
  const title = tagText(block, 'title');
  if (looksAdultText(title)) return true;
  const cats = [...String(block).matchAll(/<category\b[^>]*>/gi)].map((m) => m[0]).join(' ');
  if (/\bnsfw\b/i.test(cats) || looksAdultText(cats)) return true;
  const thumbs = [...String(block).matchAll(/<media:thumbnail\b[^>]*>/gi)].map((m) => m[0]).join(' ');
  if (/\bnsfw\b/i.test(thumbs)) return true;
  return false;
}

// Parse a subreddit Atom/RSS feed, dropping adult entries. Throws if the feed itself is adult.
function parseRedditRss(xml, limit = 15) {
  const raw = String(xml || '');
  if (/<html[\s>]/i.test(raw) && redditMarkupIsAdult(raw)) {
    const err = new Error('Adult subreddits are not allowed');
    err.code = 'ADULT';
    throw err;
  }
  const first = raw.search(/<(item|entry)[\s>]/i);
  const header = first >= 0 ? raw.slice(0, first) : raw;
  if (redditMarkupIsAdult(header) && /nsfw|over18|over_18|quarantine|adult/i.test(header)) {
    const err = new Error('Adult subreddits are not allowed');
    err.code = 'ADULT';
    throw err;
  }
  const blocks = raw.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  const items = [];
  for (const b of blocks) {
    if (entryIsAdult(b)) continue;
    const title = tagText(b, 'title');
    if (!title) continue;
    const rawDate = tagText(b, 'pubDate') || tagText(b, 'published') || tagText(b, 'updated');
    const when = rawDate ? new Date(rawDate) : null;
    let text = tagText(b, 'description') || tagText(b, 'summary') || tagText(b, 'content');
    text = text.replace(/\s*submitted by\s+\/u\/\S+.*$/i, '').replace(/\s*\[link\]\s*\[comments\]\s*$/i, '').trim();
    items.push({
      title,
      link: linkOf(b),
      date: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null,
      summary: summarise(text),
      image: imageOf(b),
    });
    if (items.length >= limit) break;
  }
  return items;
}

// Keeps safe-for-work posts only. Posts flagged over_18 are dropped.
function parseRedditListing(json, limit = 15) {
  const children = (json && json.data && json.data.children) || [];
  const items = [];
  for (const c of children) {
    const d = (c && c.data) || {};
    if (d.over_18 || !d.title) continue;
    const link = typeof d.permalink === 'string' && d.permalink.startsWith('/r/') ? 'https://www.reddit.com' + d.permalink : '';
    const image = safeUrl(d.preview?.images?.[0]?.source?.url) || safeUrl(d.thumbnail);
    items.push({
      title: String(d.title).slice(0, 300),
      link,
      date: d.created_utc ? new Date(d.created_utc * 1000).toISOString() : null,
      summary: summarise(d.selftext),
      image,
    });
    if (items.length >= limit) break;
  }
  return items;
}

// True for loopback, private, link-local and other non-public addresses.
function isPrivateAddress(addr) {
  const a = String(addr).toLowerCase();
  if (net.isIPv6(a)) {
    if (a.startsWith('::ffff:')) return isPrivateAddress(a.slice(7));
    return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
  }
  const [x, y] = a.split('.').map(Number);
  return x === 0 || x === 10 || x === 127 || x >= 224
    || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168);
}

module.exports = {
  parseFeed, isPrivateAddress, redditSubreddit, parseRedditListing, safeUrl,
  isAdultSubreddit, looksAdultText, parseRedditRss, redditRssUrl, redditMarkupIsAdult,
};
