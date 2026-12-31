import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { default: Audit } = await import('lh-pptr-framework/settings/audits/network-longest-first-party.js');
const { detailItems } = await import('lh-pptr-framework/reporting/frontendIssues.js');

const SITE = 'https://www.shop.test';
/** Clock of the recording: the step starts here (ms). */
const T0 = 1_000_000;
/** Lighthouse marks the start of a timespan with it. */
const { TraceProcessor } = await import('lighthouse/core/lib/tracehouse/trace-processor.js');
const TIMESPAN_MARKER = TraceProcessor.TIMESPAN_MARKER_ID;

interface Req {
  url: string;
  /** ms from the start of the step; `sent` includes the time held back by the browser. */
  start: number; sent?: number; headers?: number; end?: number;
  /** ms in the page's own queue before `start`. */
  queued?: number;
  /** Connection setup before `sent`. */
  connectFrom?: number;
  status?: number; type?: string; mime?: string; method?: string; size?: number; resource?: number;
  connection?: number; error?: string; memory?: boolean; disk?: boolean; documentURL?: string; redirectTo?: string; protocol?: string;
}

function log(requests: Req[]) {
  const events: Array<{ at: number; method: string; params: Record<string, unknown> }> = [];
  requests.forEach((r, i) => {
    const requestId = `r${i}`, type = r.type ?? 'Fetch', frameId = 'main';
    const s = (ms: number) => (T0 + ms) / 1000;
    const add = (ms: number, method: string, params: Record<string, unknown>) => events.push({ at: ms, method: `Network.${method}`, params: { requestId, timestamp: s(ms), type, frameId, ...params } });
    const begin = r.start - (r.queued ?? 0), sent = (r.sent ?? r.start) - r.start;
    const initial = { documentURL: r.documentURL ?? `${SITE}/`, initiator: { type: 'script' }, loaderId: 'l' };
    add(begin, 'requestWillBeSent', { ...initial, request: { url: r.url, method: r.method ?? 'GET', headers: {}, initialPriority: 'High' } });
    if (r.memory) add(begin, 'requestServedFromCache', {});
    const response = r.headers === undefined ? undefined : {
      url: r.url, status: r.status ?? 200, headers: {}, mimeType: r.mime ?? 'application/json', protocol: r.protocol ?? 'http/1.1', encodedDataLength: 300,
      connectionReused: r.connectFrom === undefined, connectionId: r.connection ?? i + 1, fromDiskCache: r.disk ?? false,
      timing: {
        requestTime: s(r.start), proxyStart: -1, proxyEnd: -1, dnsStart: -1, dnsEnd: -1, sslStart: -1, sslEnd: -1,
        connectStart: r.connectFrom === undefined ? -1 : r.connectFrom - r.start, connectEnd: r.connectFrom === undefined ? -1 : sent,
        sendStart: sent, sendEnd: sent, receiveHeadersStart: r.headers - r.start, receiveHeadersEnd: r.headers - r.start,
      },
    };
    if (r.redirectTo) {
      add(r.end!, 'requestWillBeSent', { ...initial, redirectResponse: response, request: { url: r.redirectTo, method: 'GET', headers: {}, initialPriority: 'High' } });
      return;
    }
    if (response) {
      add(r.headers!, 'responseReceived', { response });
      add(r.headers!, 'dataReceived', { dataLength: r.resource ?? r.size ?? 100, encodedDataLength: 0 });
    }
    if (r.end === undefined) return;
    if (r.error) add(r.end, 'loadingFailed', { errorText: r.error });
    else add(r.end, 'loadingFinished', { encodedDataLength: r.memory || r.disk ? 0 : r.size ?? 400 });
  });
  return events.sort((a, b) => a.at - b.at).map(({ method, params }) => ({ method, params }));
}

/** The smallest trace of a timespan that Lighthouse accepts. */
function trace(endMs: number) {
  const base = { pid: 1, tid: 1, cat: 'devtools.timeline', dur: 0 };
  const frame = { frame: 'main', url: `${SITE}/`, name: '', processId: 1 };
  return { traceEvents: [
    { ...base, ph: 'I', name: 'TracingStartedInBrowser', ts: T0 * 1000, args: { data: { frameTreeNodeId: 1, persistentIds: true, frames: [frame] } } },
    { ...base, ph: 'M', cat: '__metadata', name: 'thread_name', ts: 0, args: { name: 'CrRendererMain' } },
    { ...base, ph: 'c', cat: '__metadata', name: 'clock_sync', ts: T0 * 1000, args: { sync_id: TIMESPAN_MARKER } },
    { ...base, ph: 'X', name: 'RunTask', ts: T0 * 1000, args: {} },
    { ...base, ph: 'X', name: 'RunTask', ts: (T0 + endMs) * 1000, args: {} },
  ] };
}

type Row = Record<string, string | number>;
async function audit(requests: Req[], { url = { finalDisplayedUrl: `${SITE}/` } as Record<string, string>, endMs = 5000, latency = 0 } = {}) {
  const artifacts = { DevtoolsLog: log(requests), Trace: trace(endMs), URL: url, GatherContext: { gatherMode: url.requestedUrl ? 'navigation' : 'timespan' } };
  const context = {
    options: (Audit as unknown as { defaultOptions: object }).defaultOptions, computedCache: new Map(),
    settings: { throttlingMethod: 'devtools', throttling: { requestLatencyMs: latency, downloadThroughputKbps: 20480 } },
  };
  const result = await Audit.audit(artifacts as never, context as never);
  const sections = ((result.details as unknown as { items?: Array<{ title: string; value: { items: Row[] } }> })?.items ?? []);
  return { result, row: detailItems(result.details)[0] as Row, parts: sections[1]?.value?.items ?? [], sections, warnings: (result.warnings ?? []) as string[] };
}

test('the breakdown is that of the named request, although an identical one started within a millisecond', async () => {
  const url = `${SITE}/api/items`;
  const { result, row, parts } = await audit([
    { url, start: 405.8, headers: 826, end: 1121, size: 100_000 },
    { url, start: 406.3, sent: 826.5, headers: 1246, end: 1525.1, size: 100_000 },
  ]);
  assert.equal(result.numericValue, 1119);
  assert.equal(row.duration, 1119);
  assert.deepEqual([row.setupTime, row.serverTime, row.downloadTime], [420, 420, 279]);
  assert.equal(parts.reduce((sum, p) => sum + (p.ms as number), 0), 1119);
  assert.match(String(row.diagnosis), /waiting for an identical request/);
  assert.match(String(parts[0].reason), /identical request/);
  assert.match(String(parts[0].action), /^Frontend/);
});

test('an answer from the browser cache is not a request to the server', async () => {
  const cached = await audit([
    { url: `${SITE}/a.jpg`, start: 5, end: 7, memory: true },
    { url: `${SITE}/b.json`, start: 5, headers: 6, end: 9, disk: true },
  ]);
  assert.equal(cached.result.notApplicable, true);
  assert.equal(cached.result.score, null);
  assert.equal(cached.result.numericValue, undefined);
  assert.match(String(cached.result.explanation), /all 2 were answered by the browser cache/);

  const mixed = await audit([{ url: `${SITE}/b.json`, start: 0, headers: 900, end: 901, disk: true }, { url: `${SITE}/api`, start: 5, headers: 60, end: 61 }]);
  assert.equal(mixed.result.numericValue, 56);
});

test('Start counts from the start of the step, and time in the queue of the page is mentioned but not included', async () => {
  const { row, result, sections } = await audit([{ url: `${SITE}/img`, start: 830, queued: 600, headers: 1160, end: 1165, type: 'Image' }]);
  assert.equal(row.networkRequestTime, 830);
  assert.equal(result.numericValue, 335);
  assert.equal(row.setupTime, 0);
  assert.match(sections[1].title, /queued for 600 ms more before that/);
});

test('unfinished requests and event streams are named with their running time but cannot win', async () => {
  const { row, warnings } = await audit([
    { url: `${SITE}/api/never`, start: 100 },
    { url: `${SITE}/events`, start: 200, headers: 900, mime: 'text/event-stream' },
    { url: `${SITE}/beacon`, start: 0, headers: 3000, end: 3001, type: 'Ping', method: 'POST' },
    { url: `${SITE}/api/quick`, start: 100, headers: 220, end: 221 },
  ], { endMs: 2000 });
  assert.equal(row.url, `${SITE}/api/quick`);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some(w => w.includes('/events') && w.includes('event stream')));
  assert.ok(warnings.some(w => w.includes('/api/never') && /canceled it/.test(w)), warnings.join('\n'));
  assert.ok(!warnings.some(w => w.includes('/api/never') && !/started [\d,]+ ms before/.test(w)));

  const only = await audit([{ url: `${SITE}/api/never`, start: 100 }], { endMs: 2000 });
  assert.equal(only.result.notApplicable, true);
  assert.match(only.warnings[0], /started 1,900 ms before/);
});

test('a request that failed without a response has no download', async () => {
  const { row, parts } = await audit([{ url: `${SITE}/api/dropped`, start: 0, end: 1200, error: 'net::ERR_EMPTY_RESPONSE', method: 'POST' }]);
  assert.deepEqual([row.serverTime, row.downloadTime], [1200, 0]);
  assert.equal(row.status, 'failed');
  assert.equal(row.statusCode, -1);
  assert.match(String(row.diagnosis), /^Failed\. 100% waiting without a response/);
  assert.match(String(parts[0].action), /^Backend/);
});

test('waiting for one of the six HTTP/1.1 connections, connection setup and downloads are told apart', async () => {
  const busy = Array.from({ length: 6 }, (_, n) => ({ url: `${SITE}/api/${n}`, start: 0, headers: 510, end: 512 }));
  const pool = await audit([...busy, { url: `${SITE}/api/last`, start: 1, sent: 513, headers: 800, end: 801 }]);
  assert.match(String(pool.parts[0].reason), /free connection: 6 other requests to www\.shop\.test/);
  // The connections change hands one after the other: some requests have already ended when the last one is sent.
  const handover = await audit([
    ...busy, ...busy.map((_, n) => ({ url: `${SITE}/api/second-${n}`, start: 1, sent: 512 + n, headers: 1020 + n, end: 1022 + n })),
    { url: `${SITE}/api/last`, start: 2, sent: 1028, headers: 1540, end: 1550 },
  ]);
  assert.match(String(handover.parts[0].reason), /free connection/);
  const unknown = await audit([...busy.slice(1), { url: `${SITE}/api/last`, start: 1, sent: 513, headers: 800, end: 801 }]);
  assert.match(String(unknown.parts[0].reason), /doesn't say why/);

  const connect = await audit([{ url: 'https://secure.shop.test/login', start: 0, connectFrom: 0, sent: 900, headers: 980, end: 981 }]);
  assert.match(String(connect.parts[0].reason), /new connection to secure\.shop\.test/);

  const shared = await audit([
    { url: 'https://secure.shop.test/a', start: 0, connectFrom: 0, sent: 500, headers: 520, end: 521, connection: 99, protocol: 'h2' },
    { url: 'https://secure.shop.test/b', start: 1, sent: 501, headers: 600, end: 601, connection: 99, protocol: 'h2' },
  ]);
  assert.match(String(shared.parts[0].reason), /another request was opening/);

  const slowBody = await audit([{ url: `${SITE}/big`, start: 0, headers: 60, end: 1560, size: 200_000 }]);
  assert.match(String(slowBody.parts[1].reason), /although this test allows 2\.4 MB\/s.*without compression/);
  assert.match(String(slowBody.parts[1].action), /^Backend/);
  const large = await audit([{ url: `${SITE}/big`, start: 0, headers: 60, end: 1060, size: 2_400_000, mime: 'image/png' }]);
  assert.match(String(large.parts[1].action), /send less/);
});

test('the server is not blamed for the latency that a mobile profile emulates', async () => {
  const request = { url: `${SITE}/api`, start: 0, headers: 170, end: 171 };
  assert.match(String((await audit([request], { latency: 150 })).parts[0].action), /^Nobody/);
  assert.match(String((await audit([request])).parts[0].action), /^Backend/);
  assert.match(String((await audit([{ ...request, headers: 600, end: 601 }], { latency: 150 })).parts[0].action), /^Backend/);
});

test('first party: subdomains count, other domains do not, and a move between sites is mentioned', async () => {
  const api = { url: 'https://api.shop.test/orders', start: 0, headers: 600, end: 601 };
  const cdn = { url: 'https://static.shopcdn.test/lib.js', start: 0, headers: 1100, end: 1101 };
  const { row, sections } = await audit([api, cdn]);
  assert.equal(row.url, api.url);
  assert.match(sections[0].title, /shop\.test \(first party, with its subdomains\)/);
  const none = await audit([cdn]);
  assert.equal(none.result.explanation, 'No requests to shop.test in this step.');
  assert.equal(none.result.score, null);

  const left = await audit([
    { url: `${SITE}/api`, start: 0, headers: 400, end: 401 },
    { url: 'https://partner.test/', start: 410, headers: 700, end: 701, type: 'Document', documentURL: 'https://partner.test/' },
  ], { url: { finalDisplayedUrl: 'https://partner.test/' } });
  assert.equal(left.row.url, 'https://partner.test/');
  assert.match(left.warnings[0], /from www\.shop\.test to partner\.test/);

  const redirected = await audit([
    { url: 'https://old.test/', start: 0, headers: 600, end: 602, type: 'Document', status: 302, redirectTo: `${SITE}/` },
    { url: `${SITE}/`, start: 603, headers: 650, end: 660, type: 'Document' },
  ], { url: { requestedUrl: 'https://old.test/', mainDocumentUrl: `${SITE}/`, finalDisplayedUrl: `${SITE}/` } });
  assert.match(redirected.warnings.join(), /redirect from old\.test, which took 602 ms/);
});

test('text of the page is escaped in the chart, and a single request gets no chart', async () => {
  const two = await audit([
    { url: `${SITE}/a?q=<script>&x="1"`, start: 0, headers: 100, end: 110 }, { url: `${SITE}/b`, start: 0, headers: 90, end: 91 },
  ]);
  const svg = Buffer.from(String(two.sections[2].value.items[0].chart).split(',')[1], 'base64').toString();
  // The same words as in the legend of the Network Waterfall; only parts that occur are listed.
  assert.ok(svg.includes('>Waiting for the server</text>') && svg.includes('>Download</text>') && !svg.includes('Connecting'));
  assert.ok(!svg.includes('<script>') && !/NaN|undefined|Infinity/.test(svg));
  assert.equal((await audit([{ url: `${SITE}/b`, start: 0, headers: 90, end: 91 }])).sections.length, 2);
});
