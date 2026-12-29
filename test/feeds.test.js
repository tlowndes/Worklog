'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseFeed, isPrivateAddress, redditSubreddit, parseRedditListing, parseRedditRss, isAdultSubreddit } = require('../lib/feeds');

test('parses RSS items with CDATA, entities and dates', () => {
  const xml = '<rss><channel><item><title><![CDATA[Hello &amp; welcome]]></title><link>https://a.example/1</link><pubDate>Thu, 25 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>';
  const [it] = parseFeed(xml);
  assert.deepStrictEqual([it.title, it.link, it.date], ['Hello & welcome', 'https://a.example/1', '2026-12-25T08:00:00.000Z']);
});

test('parses Atom entries and drops non-web links', () => {
  const xml = '<feed><entry><title>Atom one</title><link rel="alternate" href="https://b.example/x"/><updated>2026-12-24T10:00:00Z</updated></entry>'
    + '<entry><title>Bad link</title><link>javascript:alert(1)</link></entry></feed>';
  const items = parseFeed(xml);
  assert.strictEqual(items[0].link, 'https://b.example/x');
  assert.strictEqual(items[1].link, '');
  assert.strictEqual(items[1].date, null);
});

test('ignores items without a title and honours the limit', () => {
  const xml = '<rss><item><link>https://x.example</link></item><item><title>A</title></item><item><title>B</title></item></rss>';
  assert.deepStrictEqual(parseFeed(xml, 1).map((i) => i.title), ['A']);
});

test('flags loopback, private and link-local addresses', () => {
  for (const a of ['10.1.2.3', '127.0.0.1', '192.168.0.5', '172.20.1.1', '169.254.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1']) assert.ok(isPrivateAddress(a), a);
  for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700::1']) assert.ok(!isPrivateAddress(a), a);
});

test('Reddit: finds the subreddit from RSS or listing addresses', () => {
  assert.strictEqual(redditSubreddit('https://www.reddit.com/r/selfhosted/.rss'), 'selfhosted');
  assert.strictEqual(redditSubreddit('https://old.reddit.com/r/UI_Design/'), 'UI_Design');
  assert.strictEqual(redditSubreddit('https://example.com/r/selfhosted'), null);
  assert.strictEqual(redditSubreddit('https://www.reddit.com/user/someone'), null);
});

test('Reddit: drops adult posts from a listing', () => {
  const json = { data: { children: [
    { data: { title: 'Safe post', over_18: false, permalink: '/r/selfhosted/comments/abc/safe/', created_utc: 1798200000 } },
    { data: { title: 'Adult post', over_18: true, permalink: '/r/selfhosted/comments/def/adult/', created_utc: 1798200000 } },
    { data: { title: 'Bad permalink', over_18: false, permalink: 'https://evil.example/x' } },
  ] } };
  const items = parseRedditListing(json);
  assert.deepStrictEqual(items.map((i) => i.title), ['Safe post', 'Bad permalink']);
  assert.strictEqual(items[0].link, 'https://www.reddit.com/r/selfhosted/comments/abc/safe/');
  assert.strictEqual(items[1].link, '');
});

test('finds a summary and a safe image in an item', () => {
  const xml = '<rss><item><title>Pic</title><link>https://a.example/1</link><description><![CDATA[<p>Hello <b>there</b></p><img src="https://img.example/x.jpg"/>]]></description></item>'
    + '<item><title>Bad</title><link>https://a.example/2</link><enclosure url="javascript:x" type="image/png"/></item></rss>';
  const [a, b] = parseFeed(xml);
  assert.strictEqual(a.summary, 'Hello there');
  assert.strictEqual(a.image, 'https://img.example/x.jpg');
  assert.strictEqual(b.image, '');
});

test('Reddit: takes the post text and a preview image', () => {
  const json = { data: { children: [{ data: { title: 'T', permalink: '/r/x/comments/a/', selftext: 'Body text', thumbnail: 'self', preview: { images: [{ source: { url: 'https://i.example/p.jpg' } }] } } }] } };
  const [it] = parseRedditListing(json);
  assert.strictEqual(it.summary, 'Body text');
  assert.strictEqual(it.image, 'https://i.example/p.jpg');
});

test('Reddit RSS: drops NSFW entries and refuses an adult feed header', () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
    <entry><title>Safe</title><link href="https://www.reddit.com/r/x/comments/a/s/"/><category term="x" label="r/x"/></entry>
    <entry><title>Flagged</title><link href="https://www.reddit.com/r/x/comments/b/f/"/><category term="nsfw" label="nsfw"/><media:thumbnail url="https://www.redditstatic.com/nsfw.png"/></entry>
  </feed>`;
  assert.deepStrictEqual(parseRedditRss(xml).map((i) => i.title), ['Safe']);
  assert.throws(() => parseRedditRss('<feed><category term="nsfw" label="r/nsfw"/><title>nsfw</title></feed>'), { message: 'Adult subreddits are not allowed' });
  assert.ok(isAdultSubreddit('rule34'));
});
