import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { buildWaterfallSVG, generateWaterfalls } = await import('lh-pptr-framework/reporting/waterfall.js');
type Request = Parameters<typeof buildWaterfallSVG>[0][number];

const req = (url: string, start: number, duration: number, entity: string, mimeType = 'application/javascript', extra: Partial<Request> = {}): Request =>
  ({ url, start, duration, transferSize: 2048, resourceSize: 4096, statusCode: 200, mimeType, entity, ...extra });
const count = (s: string, needle: string) => s.split(needle).length - 1;

test('renders requests in start order with their type, an entity summary and escaped labels', () => {
  const requests = [
    req('https://shop.example.com/', 0, 300, 'shop.example.com', 'text/html'),
    req('https://cdn.other.com/font.woff2', 400, 20, 'Other <CDN>', 'font/woff2'),
    req('https://shop.example.com/app.js?v=1', 320, 1500, 'shop.example.com'),
    req('https://shop.example.com/b.js', 320, 1000, 'shop.example.com'),
  ];
  const groups = [
    { name: 'shop.example.com', startIndex: 0, count: 3, totalDuration: 2800, totalTransfer: 6144 },
    { name: 'Other <CDN>', startIndex: 3, count: 1, totalDuration: 20, totalTransfer: 2048 },
  ];
  const svg = buildWaterfallSVG(requests, groups, [], 'Step "1" & <home>');
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="900"/);
  assert.ok(svg.endsWith('</svg>'));
  assert.equal(count(svg, '<g'), count(svg, '</g>'));
  assert.ok(svg.includes('Step &quot;1&quot; &amp; &lt;home&gt;'));
  assert.ok(svg.includes('4 requests · 8 KB transferred · last response at 1.82 s'));
  assert.equal(count(svg, '<g class="row">'), 4);
  const order = [...svg.matchAll(/<title>#(\d+) (\S+)/g)].map(m => m[2]);
  assert.deepEqual(order, ['https://shop.example.com/', 'https://shop.example.com/app.js?v=1', 'https://shop.example.com/b.js', 'https://cdn.other.com/font.woff2']);
  assert.ok(svg.includes('>HTML</text>') && svg.includes('>JS</text>') && svg.includes('>Font</text>'), 'types in words');
  assert.ok(svg.includes('app.js?v=1</text>'), 'the query is part of the name');
  assert.ok(svg.includes('cdn.other.com</tspan>') && !svg.includes('shop.example.com</tspan>'), "only hosts other than the page's own");
  assert.ok(svg.includes('Other &lt;CDN&gt;') && svg.includes('shop.example.com (1st party)'), 'entity summary');
  assert.ok(svg.includes('text-anchor="end">1.80 s</text>'), 'parallel requests count once: 300 ms + 1500 ms');
});

test('no text is smaller than 12 units', () => {
  const svg = buildWaterfallSVG([req('https://a.com/', 0, 100, 'a.com')], [], [{ t: 50, label: 'FCP', color: '#1a73e8' }], 'step', { tasks: [] });
  const own = svg.slice(svg.lastIndexOf('<style>'));
  for (const name of ['text', '.tm-lbl', '.subtitle,.g,.ax']) assert.ok(own.includes(`${name}{font-size:12px`), name);
  assert.ok(!/class="(muted|lbl|val|section)"/.test(svg), 'no classes of svg.ts with smaller text');
});

test('timing markers are sorted, staggered when close, and named when they are far beyond the requests', () => {
  const markers: Parameters<typeof buildWaterfallSVG>[2] = [
    { t: 1010, label: 'LCP', color: '#0cce6b' },
    { t: 1000, label: 'FCP', color: '#1a73e8' },
    { t: 1020, label: 'DCL', color: '#4a90d9' },
    { t: 99999, label: 'Load', color: '#e86c8d' },
  ];
  const svg = buildWaterfallSVG([req('https://a.com/', 0, 2000, 'a.com')], [{ name: 'a.com', startIndex: 0, count: 1, totalDuration: 2000, totalTransfer: 2048 }], markers, 'step');
  assert.deepEqual(markers.map(m => [m.label, m._tier]), [['FCP', 0], ['LCP', 1], ['DCL', 2], ['Load', 0]]);
  assert.ok(svg.includes('>FCP 1.00 s</text>') && svg.includes('>LCP 1.01 s</text>') && svg.includes('>DCL 1.02 s</text>'));
  assert.equal(count(svg, 'class="tm-line"'), 3, 'Load is far beyond the last request and is not drawn');
  assert.ok(svg.includes('Load at 100 s, after the end of the chart'));
  assert.ok(svg.includes('FCP = first content visible, LCP = largest content visible'));
});

test('timing phases, render-blocking / LCP flags, the main-thread lane and the row limit', () => {
  const css = req('https://a.com/style.css', 10, 290, 'a.com', 'text/css', {
    resourceType: 'Stylesheet', renderBlocking: true, priority: 'VeryHigh',
    phases: [
      { name: 'queue', start: 10, end: 20 }, { name: 'dns', start: 20, end: 50 }, { name: 'connect', start: 50, end: 60 },
      { name: 'ssl', start: 60, end: 80 }, { name: 'wait', start: 80, end: 250 }, { name: 'download', start: 250, end: 300 },
    ],
  });
  const hero = req('https://a.com/hero.jpg', 320, 400, 'a.com', 'image/jpeg', { resourceType: 'Image', lcp: true, cache: 'disk cache' });
  const failed = req('https://api.a.com/items', 400, 100, 'a.com', 'application/json', { resourceType: 'Fetch', statusCode: 500 });
  const svg = buildWaterfallSVG([css, hero, failed], [], [], 'step', {
    tasks: [{ start: 100, duration: 30 }, { start: 400, duration: 120 }],
  });
  for (const cls of ['q', 'c', 'w', 'd']) assert.match(svg, new RegExp(`<rect [^>]*class="${cls}"/>`), `segment ${cls}`);
  for (const text of ['Queued in the browser', 'Connecting', 'Waiting for the server', 'Download', 'Long task (over 50 ms)']) assert.ok(svg.includes(`>${text}</text>`), text);
  assert.ok(!svg.includes('>Service worker</text>') && !svg.includes('>Emulated latency</text>'), 'the legend has only what the chart shows');
  assert.ok(svg.includes('class="bg-rb"') && svg.includes('>render-blocking</text>') && svg.includes('>LCP, disk cache</text>'));
  assert.ok(svg.includes('class="err">500'), 'status of a failed request instead of its size');
  assert.ok(svg.includes('DNS 30 ms · TCP connect 10 ms · TLS 20 ms · Server (TTFB) 170 ms') && svg.includes('Highest priority'), 'tooltip details');
  assert.ok(svg.includes('>Main thread<') && svg.includes('Long task of 120 ms at 400 ms'), 'CPU lane with the long task');
  const label = (failReason: string) => buildWaterfallSVG([req('https://ads.example/beacon', 0, 50, 'ads', 'text/plain', { failed: true, failReason })], [], [], 'step');
  assert.ok(label('net::ERR_ABORTED').includes('class="err">canceled') && label('net::ERR_ABORTED').includes('1 failed or canceled'));
  assert.ok(label('net::ERR_BLOCKED_BY_ORB').includes('class="err">blocked'));

  const slow = req('https://a.com/slow', 500, 900, 'a.com');
  const many = [...Array.from({ length: 20 }, (_, i) => req(`https://a.com/${i}`, i, 5, 'a.com')), slow];
  const limited = buildWaterfallSVG(many, [], [], 'step', { maxRows: 12 });
  assert.equal(count(limited, '<g class="row">'), 12);
  assert.ok(limited.includes('9 of 21 requests are not drawn') && limited.includes('#21 https://a.com/slow'), 'the slowest request is always drawn');
});

test('a request that is still running does not squeeze the others, and requests before a client-side redirect are drawn', () => {
  const poll = req('https://a.com/poll', 900, 60000, 'a.com', '', { running: true });
  const svg = buildWaterfallSVG([req('https://a.com/', -600, 1600, 'a.com'), poll], [], [], 'step');
  assert.ok(svg.includes('>−600 ms</text>') || svg.includes('>−500 ms</text>'), 'the axis starts before 0');
  assert.ok(!svg.includes('class="ax">10'), 'the axis ends with the finished request');
  assert.ok(svg.includes('&gt; 60s') || svg.includes('&gt; 60 s'));
});

test('very long URLs are cut in the tooltip', () => {
  const svg = buildWaterfallSVG([req(`https://a.com/?q=${'x'.repeat(5000)}`, 0, 10, 'a.com')], [], [], 'step');
  assert.ok(svg.includes('… (5017 characters)') && svg.length < 8000, String(svg.length));
});

test('generateWaterfalls writes one SVG per step with requests, preferring the network-waterfall chart', async () => {
  const groupedItems = [{ url: 'a.com', entity: 'a.com', duration: 10, transferSize: 5, subItems: { items: [{ url: 'https://a.com/x', networkRequestTime: 0, duration: 10, transferSize: 5, mimeType: 'text/html' }] } }];
  const chart = '<svg xmlns="http://www.w3.org/2000/svg"><text>audit chart →</text></svg>';
  const waterfallDetails = { type: 'list', items: [{ type: 'list-section', value: { type: 'table', items: [{ chart: `data:image/svg+xml;base64,${Buffer.from(chart).toString('base64')}` }] } }] };
  const flowResult = {
    name: 'flow',
    steps: [
      { name: '[N]_Home page', lhr: { audits: { 'network-requests': { details: { items: groupedItems } }, metrics: { details: { items: [{ observedFirstContentfulPaint: 5 }] } } } } },
      { name: 'snapshot', lhr: { audits: {} } },
      { name: '[n]_home page', lhr: { audits: { 'network-requests': { details: { items: groupedItems } } } } },
      { name: 'Корзина', lhr: { audits: { 'network-requests': { details: { items: groupedItems } } } } },
      { name: '[N]_Shop', lhr: { audits: { 'network-requests': { details: { items: groupedItems } }, 'network-waterfall': { details: waterfallDetails } } } },
    ],
  };
  const dir = path.resolve('waterfalls');
  await generateWaterfalls(flowResult as never, dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['waterfall__N__Home_page.svg', 'waterfall__N__Shop.svg', 'waterfall__n__home_page_3.svg', 'waterfall_Корзина.svg']);
  assert.ok(fs.readFileSync(path.join(dir, 'waterfall__N__Home_page.svg'), 'utf8').includes('>FCP 5 ms</text>'));
  assert.equal(fs.readFileSync(path.join(dir, 'waterfall__N__Shop.svg'), 'utf8'), chart);
});
