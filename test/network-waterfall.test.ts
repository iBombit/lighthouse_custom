import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { cacheSource, isTraceRequest, requestTimingBreakdown, timingHint } = await import('lh-pptr-framework/settings/audits/network-timing.js');
const { default: NetworkWaterfall } = await import('lh-pptr-framework/settings/audits/network-waterfall.js');

type Rec = Parameters<typeof requestTimingBreakdown>[0];
const NONE = {
  proxyStart: -1, proxyEnd: -1, dnsStart: -1, dnsEnd: -1, connectStart: -1, connectEnd: -1, sslStart: -1, sslEnd: -1,
  workerStart: -1, workerReady: -1, workerFetchStart: -1, workerRespondWithSettled: -1, pushStart: 0, pushEnd: 0,
};
/** The records' clock doesn't start at 0. */
const CLOCK = 10000;
/** A finished request: queued from `start`, sent at `sent`, first byte and headers at `headers`, done at `end` (ms). */
const rec = (start: number, sent: number, headers: number, end: number, extra: Record<string, unknown> = {}, timing: Record<string, number> = {}): Rec => ({
  url: 'https://a.com/x', requestMethod: 'GET', statusCode: 200, finished: true, failed: false, protocol: 'http/1.1', connectionId: 1, priority: 'High',
  rendererStartTime: CLOCK + start, networkRequestTime: CLOCK + start, responseHeadersEndTime: CLOCK + headers, networkEndTime: CLOCK + end,
  timing: { ...NONE, requestTime: (CLOCK + start) / 1000, sendStart: sent - start, sendEnd: sent - start, receiveHeadersStart: headers - start, receiveHeadersEnd: headers - start, ...timing },
  ...extra,
}) as unknown as Rec;
const noAnswer = (start: number, end: number, extra: Record<string, unknown> = {}): Rec => ({
  url: 'https://a.com/x', statusCode: -1, finished: true, failed: true,
  rendererStartTime: CLOCK + start, networkRequestTime: CLOCK + start, responseHeadersEndTime: CLOCK + start, networkEndTime: end < 0 ? -1 : CLOCK + end, ...extra,
}) as unknown as Rec;
const near = (actual: number | undefined, expected: number) => assert.ok(Math.abs((actual ?? NaN) - expected) < 0.01, `${actual} instead of ${expected}`);
const addsUp = (t: ReturnType<typeof requestTimingBreakdown>) => near(t.phases.reduce((s, p) => s + p.end - p.start, 0), t.total);

test('a request without a response has neither a download nor server time', () => {
  const t = requestTimingBreakdown(noAnswer(427, 1129));
  assert.deepEqual(t.phases.map(p => p.name), ['unknown']);
  assert.deepEqual([t.download, t.waiting, t.noResponse], [0, 0, true]);
  near(t.total, 702);
  addsUp(t);
  assert.equal(timingHint(t), 'ended without a response');
});

test('a request that never finished lasts until the given end of the recording', () => {
  const poll = noAnswer(1937, -1, { finished: false, failed: false });
  near(requestTimingBreakdown(poll).total, 0);
  const t = requestTimingBreakdown(poll, { endTime: CLOCK + 45000 });
  near(t.total, 43063);
  assert.equal(t.unfinished, true);
  assert.equal(timingHint(t), 'no response yet when the recording ended');
  const stream = requestTimingBreakdown(rec(0, 1, 60, 60, { finished: false }), { endTime: CLOCK + 1000 });
  near(stream.download, 940);
  addsUp(stream);
  near(requestTimingBreakdown(rec(0, 1, 60, 80), { endTime: CLOCK + 1000 }).total, 80);
});

test('a CORS preflight, which is reported after it was sent, keeps its duration', () => {
  const t = requestTimingBreakdown({ ...rec(435, 437, 438, 438.5), rendererStartTime: CLOCK + 445 });
  near(t.total, 3.5);
  addsUp(t);
});

test('a response without any timing is not split', () => {
  const t = requestTimingBreakdown({ ...rec(0, 0, 0, 12), timing: undefined });
  assert.deepEqual(t.phases.map(p => p.name), ['unknown']);
});

test('latency that Chrome emulates is not blamed on the server', () => {
  // kitchen-app.js with the mobile profile: answered by the server after 1 ms, held back until 150 ms after it was sent.
  const held = rec(0, 7, 183, 229, {}, { receiveHeadersStart: 157 });
  const t = requestTimingBreakdown(held);
  near(t.emulatedLatency, 150);
  near(t.waiting, 176);
  addsUp(t);
  assert.equal(timingHint(t), 'mostly emulated network latency: the server answered within it');
  // A server that is slower than the latency isn't held back.
  assert.match(timingHint(requestTimingBreakdown(rec(0, 1, 220, 221))), /^mostly server time/);
  // A custom profile, and one that emulates none.
  near(requestTimingBreakdown(rec(0, 0, 80, 81), { emulatedLatencyMs: 80 }).emulatedLatency, 80);
  assert.equal(requestTimingBreakdown(held, { emulatedLatencyMs: 0 }).emulatedLatency, undefined);
});

test('service worker time is not server time', () => {
  const t = requestTimingBreakdown(rec(0, 1, 258, 259, { fetchedViaServiceWorker: true }, { workerStart: 0, workerReady: 1, workerFetchStart: 1, workerRespondWithSettled: 257 }));
  near(t.serviceWorker, 256);
  near(t.waiting, 1);
  addsUp(t);
  assert.match(timingHint(t), /service worker/);
  assert.equal(cacheSource({ fromMemoryCache: false, fromDiskCache: true, fromPrefetchCache: false, fetchedViaServiceWorker: true }), 'service worker');
});

test('hints: cached and revalidated responses', () => {
  const memory = requestTimingBreakdown({ ...rec(0, 0, 0, 0.2), timing: undefined, fromMemoryCache: true } as Rec);
  assert.equal(timingHint(memory, 0), '');
  assert.equal(timingHint(requestTimingBreakdown(rec(0, 1, 150, 151, { fromDiskCache: true }))), '');
  const same = { transferSize: 276, responseHeadersTransferSize: 276, resourceSize: 477016 };
  assert.match(timingHint(requestTimingBreakdown(rec(0, 2, 210, 211, same))), /cached copy is still valid/);
  assert.match(timingHint(requestTimingBreakdown(rec(0, 2, 210, 211, { ...same, transferSize: 400000 }))), /server time/);
  // HTTP/2: the size of the headers includes the small body.
  assert.match(timingHint(requestTimingBreakdown(rec(0, 2, 210, 211, { transferSize: 62, responseHeadersTransferSize: 62, resourceSize: 30 }))), /server time/);
});

test('no advice to reduce the size of a download that was canceled', () => {
  assert.equal(timingHint(requestTimingBreakdown(rec(0, 10, 114, 903, { failed: true }))), '');
});

test('hints name what a queued request waited for', () => {
  const hint = (record: Rec, ...others: Rec[]) => timingHint(requestTimingBreakdown(record, { requests: [record, ...others] }));
  const first = rec(0, 1, 421, 717, { connectionId: 7 });
  assert.match(hint(rec(0.2, 422, 500, 501), first), /identical request/);
  const other = { url: 'https://a.com/other', connectionId: 5 };
  assert.match(hint(rec(0, 300, 400, 401, { connectionId: 5 }), rec(0, 1, 299, 299.5, other)), /connections to the host were busy/);
  assert.match(hint(rec(0, 516, 600, 601, { connectionId: 5, protocol: 'h2' }), rec(0, 516, 600, 700, other, { connectStart: 1, connectEnd: 515 })), /another request was opening/);
  assert.match(hint(rec(0, 300, 400, 401, { connectionId: 5 }), rec(0, 1, 120, 121, other)), /connection or for another request/);
  assert.match(hint({ ...rec(182, 183, 190, 197), rendererStartTime: CLOCK, priority: 'Low' } as Rec), /low priority/);
  assert.match(hint({ ...rec(182, 183, 190, 197), rendererStartTime: CLOCK } as Rec,
    { ...rec(10, 11, 181, 182), resourceType: 'Preflight' } as Rec), /preflight/);
});

test('trace flags belong to the last request of a redirect chain', () => {
  const last = { requestId: '12.3:redirect:redirect', redirectDestination: undefined };
  assert.equal(isTraceRequest(last, '12.3'), true);
  assert.equal(isTraceRequest({ requestId: '12.3', redirectDestination: last as never }, '12.3'), false);
  assert.equal(isTraceRequest({ requestId: '12.30', redirectDestination: undefined }, '12.3'), false);
  assert.equal(isTraceRequest(last, undefined), false);
});

// ── The audit on a small recording ──────────────────────────────────────

const ORIGIN = 1000; // s
const FRAME = 'F1';
const MAIN = { pid: 1, tid: 1, ph: 'I', cat: 'blink.user_timing,loading,devtools.timeline' };
const mark = (name: string, ms: number, args: object = { frame: FRAME }) => ({ ...MAIN, name, ts: ORIGIN * 1e6 + ms * 1000, dur: 0, args });

function recording(requests: object[]) {
  const url = 'https://a.com/';
  const data = { frame: FRAME, isLoadingMainFrame: true, isOutermostMainFrame: true, navigationId: 'N1', documentLoaderURL: url };
  const events = [
    mark('TracingStartedInBrowser', -100, { data: { frames: [{ frame: FRAME, url: 'about:blank', processId: 1 }] } }),
    { ...mark('thread_name', -100, { name: 'CrRendererMain' }), cat: '__metadata', ph: 'M' },
    mark('navigationStart', 0, { frame: FRAME, data }),
    mark('domContentLoadedEventEnd', 0.2), // about:blank
    mark('CommitLoad', 40, { data: { frame: FRAME, isMainFrame: true, url } }),
    mark('firstContentfulPaint', 450, { frame: FRAME, data: { navigationId: 'N1' } }),
    mark('domContentLoadedEventEnd', 431),
    mark('loadEventEnd', 560),
    { ...MAIN, cat: 'toplevel', ph: 'X', name: 'RunTask', ts: ORIGIN * 1e6 + 5000, dur: 1000, args: {} },
    mark('end', 2000, {}),
  ];
  return {
    DevtoolsLog: requests, Trace: { traceEvents: events }, SourceMaps: [], HostDPR: 1, GatherContext: { gatherMode: 'navigation' },
    URL: { requestedUrl: url, mainDocumentUrl: url, finalDisplayedUrl: url },
  };
}
const willBeSent = (requestId: string, url: string, ms: number, type: string, extra = {}) => ({
  method: 'Network.requestWillBeSent',
  params: { requestId, type, documentURL: 'https://a.com/', timestamp: ORIGIN + ms / 1000, frameId: FRAME, initiator: { type: 'other' }, request: { url, method: 'GET', headers: {}, initialPriority: 'High' }, ...extra },
});
const response = (url: string, status: number, mimeType: string, start: number, headers: number) => ({
  url, status, mimeType, headers: {}, protocol: 'h2', connectionId: 3, connectionReused: true, encodedDataLength: 100,
  timing: { ...NONE, requestTime: ORIGIN + start / 1000, sendStart: 1, sendEnd: 1, receiveHeadersStart: headers - start, receiveHeadersEnd: headers - start },
});
const run = (requests: object[]) => NetworkWaterfall.audit(recording(requests) as never,
  { settings: { throttlingMethod: 'devtools', throttling: { requestLatencyMs: 0 }, locale: 'en-US' }, computedCache: new Map(), options: {} } as never);
const chartOf = (product: unknown) => {
  const { details } = product as { details: { items: Array<{ value: { items: Array<{ chart: string }> } }> } };
  return Buffer.from(details.items[0].value.items[0].chart.split(',')[1], 'base64').toString('utf8');
};

test('the audit draws the page\'s own DOMContentLoaded, types redirects and warns about requests without an end', async () => {
  const page = 'https://a.com/', hop = 'https://a.com/hop', hero = 'https://cdn.b.com/hero.jpg', poll = 'https://a.com/api/poll';
  const product = await run([
    willBeSent('1', page, 1, 'Document'),
    { method: 'Network.responseReceived', params: { requestId: '1', type: 'Document', timestamp: ORIGIN + 0.03, frameId: FRAME, response: response(page, 200, 'text/html', 1, 30) } },
    { method: 'Network.loadingFinished', params: { requestId: '1', timestamp: ORIGIN + 0.035, encodedDataLength: 900 } },
    willBeSent('2', hop, 50, 'Image'),
    willBeSent('2', hero, 150, 'Image', { redirectResponse: response(hop, 302, 'text/html', 50, 149) }),
    { method: 'Network.responseReceived', params: { requestId: '2', type: 'Image', timestamp: ORIGIN + 0.3, frameId: FRAME, response: response(hero, 200, 'image/jpeg', 150, 300) } },
    { method: 'Network.loadingFinished', params: { requestId: '2', timestamp: ORIGIN + 0.4, encodedDataLength: 5000 } },
    willBeSent('3', poll, 500, 'Fetch'),
    willBeSent('4', 'data:image/png;base64,AAAA', 60, 'Image'),
  ]);
  const svg = chartOf(product);
  assert.ok(svg.includes('>DCL 431 ms<') && svg.includes('>Load 560 ms<') && svg.includes('>FCP 450 ms<'), svg.match(/class="tm-lbl"[^/]*/g)?.join());
  assert.match(svg, /#2 https:\/\/a\.com\/hop\nImage · /);
  assert.ok(svg.includes('>redirect<') && svg.includes('>still running<') && svg.includes('&gt; 1.50 s'));
  assert.equal((product as { displayValue?: string }).displayValue, '4 requests · 6 KB');
  assert.match(String((product as { warnings?: string[] }).warnings), /Still running .*\/api\/poll \(after 1\.5 s\)/);
  const slowest = (product as unknown as { details: { items: Array<{ value: { items: Array<{ url: string }> } }> } }).details.items[1].value.items;
  assert.ok(!slowest.some(r => r.url === poll), 'its duration is unknown');
});

test('a step without requests is not applicable and says why', async () => {
  const product = await run([]) as { notApplicable?: boolean; score: number | null; explanation?: unknown };
  assert.equal(product.notApplicable, true);
  assert.equal(product.score, null);
  assert.ok(product.explanation);
});
