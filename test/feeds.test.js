'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseFeed, isPrivateAddress } = require('../lib/feeds');

test('parses RSS items with CDATA, entities and dates', () => {
  const xml = '<rss><channel><item><title><![CDATA[Hello &amp; welcome]]></title><link>https://a.example/1</link><pubDate>Thu, 25 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>';
  assert.deepStrictEqual(parseFeed(xml), [{ title: 'Hello & welcome', link: 'https://a.example/1', date: '2026-12-25T08:00:00.000Z' }]);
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
