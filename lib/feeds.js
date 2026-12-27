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

// Atom links carry the address in href; RSS puts it in the element text.
function linkOf(block) {
  const m = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i);
  const link = m ? decodeEntities(m[1]) : tagText(block, 'link');
  return /^https?:\/\//i.test(link) ? link : '';
}

// Returns up to `limit` items: { title, link, date } with date as ISO text or null.
function parseFeed(xml, limit = 15) {
  const blocks = String(xml).match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  const items = [];
  for (const b of blocks) {
    const title = tagText(b, 'title');
    if (!title) continue;
    const raw = tagText(b, 'pubDate') || tagText(b, 'published') || tagText(b, 'updated');
    const when = raw ? new Date(raw) : null;
    items.push({ title, link: linkOf(b), date: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null });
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


// Reddit: a subreddit feed is read from its JSON listing, because only that marks adult posts.
// Returns the subreddit name for a reddit.com address, or null.
function redditSubreddit(feedUrl) {
  let u;
  try { u = new URL(feedUrl); } catch { return null; }
  if (!/(^|\.)reddit\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/r\/([A-Za-z0-9_]{2,21})(?:\/|$)/);
  return m ? m[1] : null;
}

// Keeps safe-for-work posts only. Posts flagged over_18 are dropped.
function parseRedditListing(json, limit = 15) {
  const children = (json && json.data && json.data.children) || [];
  const items = [];
  for (const c of children) {
    const d = (c && c.data) || {};
    if (d.over_18 || !d.title) continue;
    const link = typeof d.permalink === 'string' && d.permalink.startsWith('/r/') ? 'https://www.reddit.com' + d.permalink : '';
    items.push({ title: String(d.title).slice(0, 300), link, date: d.created_utc ? new Date(d.created_utc * 1000).toISOString() : null });
    if (items.length >= limit) break;
  }
  return items;
}

module.exports = { parseFeed, isPrivateAddress, redditSubreddit, parseRedditListing };
