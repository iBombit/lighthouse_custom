import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { default: XHRCountAudit } = await import('lh-pptr-framework/settings/audits/xhr-count-audit.js');
const { detailItems, collectFrontendIssues } = await import('lh-pptr-framework/reporting/frontendIssues.js');

const PAGE = 'https://shop.example.com/cart';

interface Call {
  url?: string;
  method?: string;
  /** null: Chrome knows that there is a body but not what is in it. */
  body?: string | null;
  headers?: Record<string, string>;
  /** ms */
  at: number;
  /** ms; null: still running at the end of the step */
  took?: number | null;
  /** HTTP status, or the network error */
  status?: number | string;
  response?: Record<string, unknown>;
  stack?: Array<string | [name: string, line: number]>;
  parent?: { description: string };
  loaderId?: string;
  redirectTo?: string;
}

/** What Chrome logs for these calls. */
function logOf(calls: Call[]) {
  return calls.flatMap((c, i) => {
    const requestId = `1.${i}`;
    const url = new URL(c.url ?? '/api/me', PAGE).href;
    const end = c.took === null ? undefined : c.at + (c.took ?? 50);
    const seconds = (ms: number) => 1000 + ms / 1000;
    const request = {
      url, method: c.method ?? 'GET', headers: { 'User-Agent': 'Chrome', ...c.headers }, initialPriority: 'High',
      ...(c.body !== undefined ? { hasPostData: true } : {}), ...(typeof c.body === 'string' ? { postData: c.body } : {}),
    };
    const callFrames = (c.stack ?? []).map(f => ({
      functionName: typeof f === 'string' ? f : f[0], url: 'https://shop.example.com/static/app.js', scriptId: '1',
      lineNumber: typeof f === 'string' ? 9 : f[1] - 1, columnNumber: 0,
    }));
    const sent = {
      requestId, loaderId: c.loaderId ?? 'L1', documentURL: PAGE, frameId: 'F1', type: 'Fetch', request, timestamp: seconds(c.at), wallTime: 1,
      initiator: { type: 'script', stack: { callFrames, ...(c.parent ? { parent: { callFrames: [], ...c.parent } } : {}) } },
    };
    const response = {
      url, status: 200, statusText: '', headers: {}, mimeType: 'application/json', connectionId: 1, encodedDataLength: 100, protocol: 'h2',
      timing: { requestTime: seconds(c.at), sendStart: 0, sendEnd: 0, receiveHeadersEnd: 1 }, ...c.response,
    };
    const event = (method: string, params: Record<string, unknown>) => ({ method, params, targetType: 'page', sessionId: 'S' });
    const events = [event('Network.requestWillBeSent', sent)];
    if (c.redirectTo) {
      events.push(event('Network.requestWillBeSent', {
        ...sent, timestamp: seconds(c.at + 10), request: { ...request, url: new URL(c.redirectTo, PAGE).href }, redirectResponse: { ...response, status: 302 },
      }));
    }
    if (end === undefined) return events;
    if (typeof c.status === 'string') events.push(event('Network.loadingFailed', { requestId, timestamp: seconds(end), type: 'Fetch', errorText: c.status }));
    else {
      events.push(event('Network.responseReceived', { requestId, timestamp: seconds(end), type: 'Fetch', response: { ...response, status: c.status ?? 200 } }));
      events.push(event('Network.loadingFinished', { requestId, timestamp: seconds(end), encodedDataLength: 100 }));
    }
    return events;
  });
}

async function audit(calls: Call[]) {
  const artifacts = { DevtoolsLog: logOf(calls), URL: { requestedUrl: PAGE, mainDocumentUrl: PAGE, finalDisplayedUrl: PAGE } };
  const context = { options: XHRCountAudit.defaultOptions, settings: {}, computedCache: new Map() };
  return XHRCountAudit.audit(artifacts as never, context as never);
}

type Row = Record<string, unknown>;
const rowsOf = async (calls: Call[]): Promise<Row[]> => detailItems((await audit(calls)).details);
/** "category ×count" of the calls that were made more than once. */
const repeats = async (calls: Call[]) => (await rowsOf(calls)).filter(r => r.category && !['HTTP Method', 'Status Code', 'Domain'].includes(String(r.category)))
  .map(r => `${r.category} ×${r.count}`);

const gql = (operationName: string, id: number, kind = 'query'): Call =>
  ({ url: '/graphql', method: 'POST', body: JSON.stringify({ operationName, variables: { id }, query: `${kind} ${operationName} { a }` }), at: 0 });

test('identical calls that the server answered are repeated calls', async () => {
  assert.deepEqual(await repeats([{ at: 0 }, { at: 1 }, { at: 2 }]), ['Repeated call ×3']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 100 }]), ['Repeated call ×2']);
  // A double submit
  assert.deepEqual(await repeats([{ at: 0, method: 'POST', body: 'a=1' }, { at: 1, method: 'POST', body: 'a=1' }]), ['Repeated call ×2']);
  // Ids of monitoring tools don't make another request of it
  assert.deepEqual(await repeats([{ at: 0, headers: { traceparent: '1', 'X-Request-Id': 'a' } }, { at: 1, headers: { traceparent: '2', 'X-Request-Id': 'b' } }]),
    ['Repeated call ×2']);
});

test('calls with another body, header or document are not identical', async () => {
  assert.deepEqual(await repeats([gql('GetUser', 1), gql('GetOrders', 1), gql('GetOrders', 2), gql('GetCart', 1), { ...gql('GetCart', 1), at: 1 }]),
    ['Repeated call ×2']);
  assert.deepEqual(await repeats([{ at: 0, method: 'POST', body: null }, { at: 1, method: 'POST', body: null }]), [], 'unknown bodies');
  assert.deepEqual(await repeats([{ at: 0, method: 'POST', body: '\uFFFD1' }, { at: 1, method: 'POST', body: '\uFFFD1' }]), [], 'bodies that lost bytes');
  assert.deepEqual(await repeats([{ at: 0, headers: { Range: 'bytes=0-9' } }, { at: 1, headers: { Range: 'bytes=10-19' } }]), []);
  assert.deepEqual(await repeats([{ at: 0, headers: { Accept: 'text/csv' } }, { at: 1, headers: { accept: 'application/json' } }]), []);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 100, loaderId: 'L2' }]), [], 'the page before and the page after a navigation');
});

test('calls made again for a reason say which one', async () => {
  assert.deepEqual(await repeats([{ at: 0, status: 503 }, { at: 200, status: 503 }, { at: 400 }]), ['Again after an error ×3']);
  // Retries at a steady pace aren't polling
  assert.deepEqual(await repeats([{ at: 0, status: 503 }, { at: 1000, status: 503 }, { at: 2000 }]), ['Again after an error ×3']);
  assert.deepEqual(await repeats([{ at: 0, status: 'net::ERR_CONNECTION_RESET' }, { at: 100 }]), ['Again after an error ×2']);
  // The next call starts before Chrome reports the canceled one
  assert.deepEqual(await repeats([{ at: 0, status: 'net::ERR_ABORTED' }, { at: 49.5 }]), ['Again after a cancel ×2']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 600 }, { at: 1190 }, { at: 1800 }]), ['Polling ×4']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 5000, parent: { description: 'setInterval' } }]), ['Polling ×2']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 100, response: { fromDiskCache: true } }, { at: 200, response: { fromDiskCache: true } }]),
    ['Answered from a cache ×3']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 100, response: { fromServiceWorker: true, serviceWorkerResponseSource: 'cache-storage' } }]),
    ['Answered from a cache ×2']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 100, method: 'PUT', url: '/api/me/name', body: 'x' }, { at: 200 }]), ['Again after a change ×2']);
});

test('real duplicates stay repeated calls next to other reasons', async () => {
  // Failing twice at the same time is no retry
  assert.deepEqual(await repeats([{ at: 0, status: 500 }, { at: 1, status: 500 }]), ['Repeated call ×2']);
  // A loop without a pause isn't polling, however steady
  assert.deepEqual(await repeats([{ at: 0 }, { at: 60 }, { at: 120 }, { at: 180 }]), ['Repeated call ×4']);
  // A GraphQL query reads, although it is a POST; a mutation doesn't
  const queries: Call[] = [{ at: 0 }, { ...gql('GetCart', 1), at: 100 }, { at: 200 }];
  assert.deepEqual(await repeats(queries), ['Repeated call ×2']);
  assert.deepEqual(await repeats([{ at: 0 }, { ...gql('AddItem', 1, 'mutation'), at: 100 }, { at: 200 }]), ['Again after a change ×2']);
  assert.deepEqual(await repeats([{ at: 0 }, { at: 1 }, { at: 100, response: { fromDiskCache: true } }]), ['Repeated call ×2', 'Answered from a cache ×2']);
});

test('repeated calls reach the issue report with method, URL and count', async () => {
  const product = await audit([{ url: '/api/me?full=1', at: 0 }, { url: '/api/me?full=1', at: 1 }]);
  const lhr = { gatherMode: 'navigation', finalDisplayedUrl: PAGE, audits: { 'xhr-count-audit': { id: 'xhr-count-audit', ...product } }, categories: {} };
  const issues = collectFrontendIssues({ steps: [{ name: '[N]_Cart', lhr }] } as never);
  assert.deepEqual(issues.map(i => [i.title, i.occurrences[0].evidence[0]]),
    [['Repeated API call: GET me (shop.example.com) ×2', 'GET https://shop.example.com/api/me?full=1']]);
});

test('a step without calls is not applicable and still reports 0', async () => {
  const product = await audit([]);
  assert.equal(product.notApplicable, true);
  assert.equal(product.score, null);
  assert.equal(product.numericValue, 0);
  assert.equal(product.numericUnit, 'unitless');
});

test('value and score: a redirected call counts once, the score drops after 5 calls', async () => {
  const redirected = await audit([{ url: '/api/old', redirectTo: '/api/new', at: 0, took: 80 }]);
  assert.equal(redirected.numericValue, 1);
  const row = detailItems(redirected.details)[0];
  assert.equal(row.endpoint, 'GET /api/old');
  assert.equal(row.slowest, 80);
  const pages = (n: number) => Array.from({ length: n }, (_, i): Call => ({ url: `/api/list?page=${i}`, at: i }));
  assert.deepEqual([(await audit(pages(5))).score, (await audit(pages(6))).score, (await audit(pages(15))).score], [1, 0.85, 0.5]);
  assert.equal((await audit(pages(3))).metricSavings, undefined);
});

test('calls are grouped by endpoint, with ids and query strings aside', async () => {
  const product = await audit([
    { url: '/api/items/1/notes', at: 0, took: 20, stack: ['request', ['loadNotes', 21]] }, { url: '/api/items/2/notes?x=1', at: 1, took: 70, status: 500, stack: ['request', ['loadNotes', 21]] },
    { url: '/api/list/7', at: 2, took: null, stack: ['request', ['', 33]] }, { url: '/api/find', at: 3, status: 'net::ERR_ABORTED' },
    { ...gql('GetCart', 1), at: 4 }, { url: 'https://api.tracker.example/api/hit', at: 5 },
  ]);
  assert.equal(product.displayValue, '6 API calls · 1 failed');
  const rows = Object.fromEntries(detailItems(product.details).map(r => [r.endpoint, r]));
  assert.deepEqual(Object.keys(rows).sort(),
    ['GET /api/find', 'GET /api/items/{id}/notes', 'GET /api/list/7', 'GET api.tracker.example/api/hit', 'POST /graphql (GetCart)']);
  const notes = rows['GET /api/items/{id}/notes'];
  assert.deepEqual([notes.count, notes.status, notes.slowest, notes.party, notes.startedBy], [2, '200, 500', 70, '1st party', 'loadNotes (app.js:21:1)']);
  assert.deepEqual([rows['GET /api/list/7'].status, rows['GET /api/list/7'].slowest, rows['GET /api/list/7'].startedBy], ['pending', undefined, 'app.js:33:1']);
  assert.equal(rows['GET /api/find'].status, 'canceled');
  assert.equal(rows['GET api.tracker.example/api/hit'].party, '3rd party');
});

test('a call without other endpoints to compare names the helper and its caller', async () => {
  const [row] = detailItems((await audit([{ at: 0, stack: ['request', ['loadUser', 40]] }])).details);
  assert.equal(row.startedBy, 'loadUser (app.js:40:1) → request');
});
