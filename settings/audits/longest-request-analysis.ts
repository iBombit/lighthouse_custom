/**
 * What `longest-first-party-request` says about a request: which part of its duration went where, what held it
 * up and who can change that. Works on Lighthouse's network records.
 */
import type * as LH from 'lighthouse/types/lh.js';
import { PARTY_COLOR, TASK_GROUP_STYLE, chartHeader, svgOpen, svgToDataUri, timeAxis } from '../../reporting/charts/svg.js';
import { esc, f, fmtBytes, trunc } from '../../reporting/charts/format.js';
import { requestTimingBreakdown } from './network-timing.js';

export type RequestRecord = LH.Artifacts.NetworkRequest;

/** Parts of a request, in the order in which they happen. */
export type RequestPart = 'stalled' | 'connect' | 'server' | 'download';
const PARTS: RequestPart[] = ['stalled', 'connect', 'server', 'download'];

/** Whole milliseconds that add up to the rounded duration of the request. */
export type RequestParts = Record<RequestPart, number>;

/** The emulated network of the run (Lighthouse settings). */
export interface NetworkLimits {
    latencyMs: number;
    throughputKbps: number;
}

/** One row of "where the time went". */
export interface PartExplanation {
    part: RequestPart;
    phase: string;
    ms: number;
    reason: string;
    action: string;
}

/** Parts below this share or time are listed, but nobody has to act on them. */
const RELEVANT_SHARE = 0.15;
const RELEVANT_MS = 50;
/** Chrome opens at most six HTTP/1.x connections to a host. */
const CONNECTIONS_PER_HOST = 6;
/** A waiting request is sent within a few ms after the request that blocked it lets it go. */
const RELEASE_TOLERANCE_MS = 30;
/** Requests that the server answers at once take up to this much longer than the emulated latency. */
const LATENCY_TOLERANCE_MS = 40;

export const fmtDuration = (ms: number): string => `${Math.round(ms).toLocaleString('en-US')} ms`;

/** Time from the start of the request in the network stack to its end. */
export function requestDuration(record: RequestRecord): number {
    return record.networkEndTime - record.networkRequestTime;
}

/** Whether the server sent at least the headers of a response. */
function hasResponse(record: RequestRecord): boolean {
    return record.statusCode > 0;
}

/** The exact start and end of each part. Time in the page's own queue, before the request reaches the network, isn't included. */
function partSpans(record: RequestRecord): Array<{ part: RequestPart; start: number; end: number }> {
    const from = record.networkRequestTime;
    const to = record.networkEndTime;
    const spans: Array<{ part: RequestPart; start: number; end: number }> = [];
    let cursor = from;
    const add = (part: RequestPart, until: number) => {
        const end = Math.min(Math.max(until, cursor), to);
        if (end <= cursor) return;
        const last = spans[spans.length - 1];
        if (last?.part === part) last.end = end;
        else spans.push({ part, start: cursor, end });
        cursor = end;
    };
    for (const { name, end } of requestTimingBreakdown(record).phases) {
        if (name === 'queue') add('stalled', end);
        else if (name === 'dns' || name === 'connect' || name === 'ssl') add('connect', end);
        // Nothing is downloaded without a response: the request waited until it failed.
        else if (name === 'download' && hasResponse(record)) add('download', end);
        else add('server', end);
    }
    add('server', to);
    return spans;
}

export function requestParts(record: RequestRecord): RequestParts {
    const spans = partSpans(record);
    const parts: RequestParts = { stalled: 0, connect: 0, server: 0, download: 0 };
    // Rounds the running total instead of each part, so that the parts add up to the rounded duration.
    let exact = 0, rounded = 0;
    for (const part of PARTS) {
        exact += spans.filter(s => s.part === part).reduce((sum, s) => sum + s.end - s.start, 0);
        parts[part] = Math.round(exact) - rounded;
        rounded = Math.round(exact);
    }
    return parts;
}

/** When the request was sent or its connection was started, i.e. when it stopped being held back. */
function stallEnd(record: RequestRecord): number {
    const stalled = partSpans(record).find(s => s.part === 'stalled');
    return stalled ? stalled.end : record.networkRequestTime;
}

/** Status as shown to the reader; words where there is no HTTP status. */
export function statusText(record: RequestRecord): string {
    if (record.failed) {
        const reason = record.localizedFailDescription ?? '';
        const word = /ERR_ABORTED/.test(reason) ? 'canceled' : /blocked/i.test(reason) ? 'blocked' : 'failed';
        return hasResponse(record) ? `${word} (HTTP ${record.statusCode})` : word;
    }
    if (!record.finished) return 'pending';
    return hasResponse(record) ? String(record.statusCode) : 'unknown';
}

/** The earlier request for the same URL that Chrome waited for: it asks the server only once at a time for a cacheable URL. */
export function findIdenticalBlocker(record: RequestRecord, records: RequestRecord[]): RequestRecord | undefined {
    if (record.requestMethod !== 'GET') return undefined;
    const released = stallEnd(record);
    return records.find(other => other !== record && other.url === record.url && other.requestMethod === 'GET' &&
        other.networkRequestTime <= record.networkRequestTime &&
        [other.responseHeadersEndTime, other.networkEndTime].some(t => Math.abs(t - released) <= RELEASE_TOLERANCE_MS));
}

/** Requests that used a connection to the same server while this one was held back (HTTP/1.x only). */
export function connectionsInUse(record: RequestRecord, records: RequestRecord[]): number {
    if (!/^http\/1/i.test(record.protocol ?? '')) return 0;
    const waited = stallEnd(record) - record.networkRequestTime;
    const others = records.filter(other => other !== record && other.parsedURL?.securityOrigin === record.parsedURL?.securityOrigin &&
        !other.fromDiskCache && !other.fromMemoryCache);
    // Several moments, because connections change hands during the wait and are then free for some milliseconds.
    return Math.max(...[0.25, 0.5, 0.75].map(share => {
        const moment = record.networkRequestTime + waited * share;
        return others.filter(other => stallEnd(other) <= moment && (!other.finished || other.networkEndTime >= moment)).length;
    }));
}

/** The request that opened the connection which this one waited for and then shared. */
function findConnectionOpener(record: RequestRecord, records: RequestRecord[]): RequestRecord | undefined {
    if (!record.connectionId) return undefined;
    const released = stallEnd(record);
    return records.find(other => other !== record && other.connectionId === record.connectionId && !other.connectionReused &&
        partSpans(other).some(s => s.part === 'connect' && s.end - s.start >= RELEVANT_MS && Math.abs(s.end - released) <= RELEASE_TOLERANCE_MS));
}

function explainStalled(record: RequestRecord, records: RequestRecord[]): Pick<PartExplanation, 'reason' | 'action'> {
    if (findIdenticalBlocker(record, records)) {
        return {
            reason: 'Waited for an identical request that was already running: Chrome sends requests for the same URL one after the other',
            action: 'Frontend: request it once and share the result',
        };
    }
    if (findConnectionOpener(record, records)) {
        return {
            reason: `Waited until the connection to ${record.parsedURL.host}, which another request was opening, was ready`,
            action: 'Frontend: preconnect to the host. Operations: check DNS and TLS of the host',
        };
    }
    const busy = connectionsInUse(record, records);
    if (busy >= CONNECTIONS_PER_HOST) {
        return {
            reason: `Waited for a free connection: ${busy} other requests to ${record.parsedURL.host} were running, and Chrome allows ${CONNECTIONS_PER_HOST} at a time over HTTP/1.1`,
            action: 'Backend: enable HTTP/2. Frontend: send fewer requests at once',
        };
    }
    return {
        reason: 'Held back by the browser before it was sent; the recording doesn\'t say why',
        action: 'Frontend: check in the Network Waterfall what ran at the same time',
    };
}

function explainConnect(record: RequestRecord): Pick<PartExplanation, 'reason' | 'action'> {
    const t = requestTimingBreakdown(record);
    const steps = ([['DNS', t.dns], ['TCP', t.connect], ['TLS', t.ssl]] as const).filter(([, ms]) => ms >= 1).map(([name, ms]) => `${name} ${fmtDuration(ms)}`);
    return {
        reason: `Opened a new connection to ${record.parsedURL.host}${steps.length ? `: ${steps.join(', ')}` : ''}`,
        action: 'Frontend: preconnect, or use a host that is already connected. Operations: check DNS and TLS of the host',
    };
}

function explainServer(record: RequestRecord, ms: number, limits: NetworkLimits): Pick<PartExplanation, 'reason' | 'action'> {
    if (!hasResponse(record)) {
        if (statusText(record) === 'canceled') {
            return { reason: 'No response until the page canceled the request', action: 'Backend: check why it takes so long. Frontend: check whether canceling is intended' };
        }
        return {
            reason: `No response: the request failed (${record.localizedFailDescription || 'network error'})` +
                // Chrome repeats a request when the server closes the connection, and records all attempts as one.
                (/EMPTY_RESPONSE|CONNECTION_(RESET|CLOSED)/.test(record.localizedFailDescription ?? '') ? '. This can be the time of several attempts' : ''),
            action: statusText(record) === 'blocked' ? 'Frontend: check what blocks the request (CORS, CSP, extension)' : 'Backend: check why the connection was refused or dropped',
        };
    }
    if (record.fetchedViaServiceWorker) {
        return { reason: 'Waited for the service worker of the page. The recording doesn\'t show whether it asked the server', action: 'Frontend: check the fetch handler of the service worker' };
    }
    // The emulated latency is the least a request can take, not an addition to the server's time.
    if (limits.latencyMs > 0 && ms <= limits.latencyMs + LATENCY_TOLERANCE_MS) {
        return { reason: `Mostly the network latency that this test emulates (${fmtDuration(limits.latencyMs)} per request)`, action: 'Nobody: the server answered fast enough' };
    }
    if (record.statusCode >= 400) {
        return { reason: `The server took this long to answer with an error (HTTP ${record.statusCode})`, action: record.statusCode >= 500 ? 'Backend: fix the error first' : 'Frontend and backend: check why this request is rejected' };
    }
    if (isRevalidation(record)) {
        return {
            reason: 'Asked the server whether the copy in the browser cache is still valid; it was',
            action: 'Backend: allow caching without this check (Cache-Control: max-age, immutable for files with a hash in the name)',
        };
    }
    return { reason: 'Waited for the first byte of the response (TTFB)', action: 'Backend: check processing time, database, caching or CDN' };
}

/** The body came from the browser cache after the server confirmed it (Chrome reports these as 200). */
export function isRevalidation(record: RequestRecord): boolean {
    return record.statusCode === 304 || (record.statusCode === 200 && !record.failed && record.resourceSize > 1024 && record.transferSize > 0 &&
        record.transferSize <= 1024 && record.transferSize < record.resourceSize / 20);
}

function isUncompressedText(record: RequestRecord): boolean {
    return record.transferSize > 10 * 1024 && /^(?:text\/|application\/(?:.*\+)?(?:x-)?(?:javascript|json|xml)|image\/svg\+xml)/.test(record.mimeType) && record.resourceSize > 0 &&
        record.transferSize >= record.resourceSize && !record.responseHeaders.some(h => h.name.toLowerCase() === 'content-encoding');
}

function explainDownload(record: RequestRecord, records: RequestRecord[], limits: NetworkLimits): Pick<PartExplanation, 'reason' | 'action'> {
    const span = partSpans(record).find(s => s.part === 'download');
    const ms = span ? Math.max(span.end - span.start, 1) : 1;
    // KB/s of this response alone, and of everything that was downloaded meanwhile.
    const own = record.transferSize / ms * 1000;
    let shared = own;
    if (span) {
        for (const other of records) {
            if (other === record || !other.finished) continue;
            const s = partSpans(other).find(p => p.part === 'download');
            const overlap = s ? Math.min(s.end, span.end) - Math.max(s.start, span.start) : 0;
            if (s && overlap > 0) shared += other.transferSize * overlap / (s.end - s.start) / ms * 1000;
        }
    }
    const limit = limits.throughputKbps * 1000 / 8;
    const size = `${fmtBytes(record.transferSize)} at ${fmtBytes(Math.round(own))}/s`;
    const interrupted = record.failed ? '; the download was interrupted' : '';
    const uncompressed = isUncompressedText(record);
    const note = `${uncompressed ? '; the text was sent without compression' : ''}${interrupted}`;
    const sendLess = uncompressed ? 'Backend: turn on compression (Brotli or gzip)' : 'Frontend and backend: send less (compress, split, paginate) or cache it';
    if (limit > 0 && shared < limit / 2) {
        return {
            reason: `${size}, although this test allows ${fmtBytes(Math.round(limit))}/s: the server or the route to it was the limit${note}`,
            action: `Backend: check how fast the response is produced and sent, or use a CDN${uncompressed ? '; turn on compression (Brotli or gzip)' : ''}`,
        };
    }
    return {
        reason: `${size}${shared > own * 1.5 ? ', with other downloads sharing the bandwidth' : ''}${note}`,
        action: sendLess,
    };
}

/** What a part is called and how it is drawn: the time before the response isn't always the server's. */
type PartLook = RequestPart | 'worker' | 'noResponse';
/** The names and colors of the Network Waterfall, which is in the same report. */
const LOOK: Record<PartLook, { name: string; style: string }> = {
    stalled: { name: 'Queued in the browser', style: `fill="${PARTY_COLOR.other}"` },
    connect: { name: 'Connecting', style: `fill="${PARTY_COLOR.third}"` },
    // The outline makes the light blue stand out from the white background.
    server: { name: 'Waiting for the server', style: `fill="${PARTY_COLOR.first}" fill-opacity="0.35" stroke="${PARTY_COLOR.first}"` },
    worker: { name: 'Service worker', style: `fill="${TASK_GROUP_STYLE.scriptEvaluation.color}"` },
    noResponse: { name: 'Waiting, no response', style: 'fill="#fff" stroke="#5f6368" stroke-dasharray="3,2"' },
    download: { name: 'Download', style: `fill="${PARTY_COLOR.first}"` },
};

function lookOf(record: RequestRecord, part: RequestPart): PartLook {
    if (part !== 'server') return part;
    return !hasResponse(record) ? 'noResponse' : record.fetchedViaServiceWorker ? 'worker' : 'server';
}

/** Each part of the request with its reason and who can act; '–' where the part is too short to matter. */
export function explainParts(record: RequestRecord, records: RequestRecord[], limits: NetworkLimits): PartExplanation[] {
    const parts = requestParts(record);
    const total = Math.round(requestDuration(record));
    return PARTS.filter(part => parts[part] > 0).map(part => {
        const ms = parts[part];
        const relevant = ms >= RELEVANT_MS && ms >= total * RELEVANT_SHARE;
        const text = !relevant ? { reason: '–', action: '–' }
            : part === 'stalled' ? explainStalled(record, records)
            : part === 'connect' ? explainConnect(record)
            : part === 'server' ? explainServer(record, ms, limits)
            : explainDownload(record, records, limits);
        return { part, phase: LOOK[lookOf(record, part)].name, ms, ...text };
    });
}

/** One sentence: the main reasons, longest first. */
export function diagnose(record: RequestRecord, records: RequestRecord[]): string {
    const total = Math.round(requestDuration(record));
    if (total < RELEVANT_MS && !record.failed && record.statusCode < 400) return 'too short to matter';
    const status = record.failed ? `${statusText(record)[0].toUpperCase()}${statusText(record).slice(1)}. ` : record.statusCode >= 400 ? `HTTP ${record.statusCode}. ` : '';
    const parts = requestParts(record);
    const label: Record<RequestPart, () => string> = {
        stalled: () => findIdenticalBlocker(record, records) ? 'waiting for an identical request'
            : findConnectionOpener(record, records) ? 'waiting for a new connection'
            : connectionsInUse(record, records) >= CONNECTIONS_PER_HOST ? 'waiting for a free connection' : 'held back by the browser',
        connect: () => 'connection setup',
        server: () => !hasResponse(record) ? 'waiting without a response' : record.fetchedViaServiceWorker ? 'service worker' : 'server',
        download: () => 'download',
    };
    const main = PARTS.filter(p => parts[p] >= total * RELEVANT_SHARE).sort((a, b) => parts[b] - parts[a]);
    const text = main.map(p => `${Math.round(parts[p] / total * 100)}% ${label[p]()}`).join(', ');
    return `${status}${text}`;
}

/** Host and path for running text: `shop.example/api/items?page=1`. */
export function shortUrl(url: string, max: number): string {
    const { hostname, pathname, search } = new URL(url);
    return trunc(`${hostname}${pathname}${search}`, max);
}

/** Path for the narrow label column: the end of a long path (file name), the beginning of a long query. */
function chartLabel(url: string): string {
    const { pathname, search } = new URL(url);
    return pathname.length > 36 ? `…${pathname.slice(-35)}` : trunc(pathname + search, 36);
}

// ── Chart ──────────────────────────────────────────────────────────────

const WIDTH = 900, LABEL_X = 16, BAR_X = 300, BAR_W = 500, ROW_H = 34, TOP = 110;

/** Timeline of the longest requests, split into parts, with the start of the step as zero. The first record is the longest one. */
export function longestRequestsChart(longest: RequestRecord[], originMs: number, isNavigation: boolean): string {
    const rows = [...longest].sort((a, b) => a.networkRequestTime - b.networkRequestTime);
    const endMs = Math.max(...rows.map(r => r.networkEndTime - originMs), 1);
    const px = BAR_W / endMs;
    const height = TOP + rows.length * ROW_H + 14;
    const bottom = height - 14;
    const styles = '<style>.subtitle,.ax,.lbl,.muted{font-size:12px} .ax,.muted{fill:#5f6368} .main{font-weight:700} .dur{font-size:12px;fill:#202124}</style>';
    const out = [
        svgOpen(WIDTH, height, styles),
        chartHeader(LABEL_X, `The ${rows.length} longest first-party requests`, `Time from ${isNavigation ? 'navigation start' : 'the start of the step'} · the longest one in bold`),
        timeAxis(BAR_X, BAR_W, endMs, TOP - 6, bottom, TOP - 12),
    ];
    let legendX = LABEL_X;
    const shown = new Set(rows.flatMap(record => PARTS.filter(p => requestParts(record)[p] > 0).map(p => lookOf(record, p))));
    for (const look of (Object.keys(LOOK) as PartLook[]).filter(l => shown.has(l))) {
        out.push(`<rect x="${f(legendX + 0.5)}" y="57.5" width="14" height="11" ${LOOK[look].style}/><text x="${f(legendX + 20)}" y="67" class="muted">${LOOK[look].name}</text>`);
        legendX += 40 + LOOK[look].name.length * 6.4;
    }
    rows.forEach((record, i) => {
        const y = TOP + i * ROW_H;
        const parts = requestParts(record);
        const main = record === longest[0] ? ' main' : '';
        const tooltip = [record.url.slice(0, 300), `Start ${fmtDuration(record.networkRequestTime - originMs)} · duration ${fmtDuration(requestDuration(record))}`,
            ...PARTS.filter(p => parts[p] > 0).map(p => `${LOOK[lookOf(record, p)].name} ${fmtDuration(parts[p])}`)].join('\n');
        out.push(`<g class="bar"><title>${esc(tooltip)}</title><rect x="0" y="${y}" width="${WIDTH}" height="${ROW_H}" fill="#fff" fill-opacity="0"/>`,
            `<text x="${LABEL_X}" y="${y + 21}" class="lbl${main}">${esc(chartLabel(record.url))}</text>`);
        for (const span of partSpans(record)) {
            // A gap of one unit keeps neighbouring parts apart without relying on their colors.
            const w = Math.max((span.end - span.start) * px - 1, 0.5);
            out.push(`<rect x="${f(BAR_X + (span.start - originMs) * px)}" y="${y + 9}" width="${f(w)}" height="16" ${LOOK[lookOf(record, span.part)].style}/>`);
        }
        out.push(`<text x="${f(BAR_X + (record.networkEndTime - originMs) * px + 6)}" y="${y + 21}" class="dur${main}">${fmtDuration(requestDuration(record))}</text></g>`);
    });
    return svgToDataUri(`${out.join('')}</svg>`);
}
