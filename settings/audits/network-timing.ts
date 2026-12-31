/**
 * Per-request timing breakdown (DevTools "Timing" tab phases) and trace-engine request flags
 * (render-blocking, LCP resource), shared by the network audits and the waterfall.
 */
import { TraceEngineResult } from 'lighthouse/core/computed/trace-engine-result.js';
import { ProcessedTrace } from 'lighthouse/core/computed/processed-trace.js';
import type * as LH from 'lighthouse/types/lh.js';

/** Request phases, in DevTools order. */
export type RequestPhaseName = 'queue' | 'dns' | 'connect' | 'ssl' | 'send' | 'latency' | 'worker' | 'wait' | 'download' | 'unknown';

/** A phase of a request; times are absolute (same clock as the network record), in ms. */
export interface RequestPhase {
    name: RequestPhaseName;
    start: number;
    end: number;
}

export interface RequestTimingBreakdown {
    phases: RequestPhase[];
    /** Queued in the renderer + stalled in the network stack before the connection / request was made. */
    queueing: number;
    dns: number;
    /** TCP connection, excluding TLS. */
    connect: number;
    ssl: number;
    /** Request sent → first response byte ("Waiting for server response", TTFB), including `emulatedLatency`. */
    waiting: number;
    download: number;
    /** Renderer start → end of the response. */
    total: number;
    /** The part of `waiting` in which Chrome held the response back to emulate a slow network: the server had answered by its end. */
    emulatedLatency?: number;
    /** Time until the service worker answered. It isn't server time: the worker may have used its cache or the network. */
    serviceWorker?: number;
    /** Time Chrome gives no details about: it failed without a response, or the response has no timing. */
    unknown?: number;
    /** The request ended without a response, or was still waiting for one when the recording ended. */
    noResponse?: boolean;
    /** Chrome reported no end of the request: it was still running, or the page never read the response. */
    unfinished?: boolean;
    /** It ended with an error, or was canceled. */
    failed?: boolean;
    /** The answer came from a browser cache. */
    cached?: boolean;
    /** The server only confirmed the browser's copy (HTTP 304), which Chrome reports as a 200 without a body. */
    revalidated?: boolean;
    /** Why the request was queued, as far as it is known. */
    queueReason?: QueueReason;
}

export type QueueReason = 'priority' | 'browser' | 'preflight' | 'identical-request' | 'connecting' | 'free-connection' | 'stalled';

export interface RequestTimingOptions {
    /** End to use for a request that never finished (ms, same clock as the record). */
    endTime?: number;
    /** Latency that Chrome emulates, if it isn't one of the known profiles' (`throttling.requestLatencyMs`). */
    emulatedLatencyMs?: number;
    /** All requests of the step, to find out what a queued request waited for. */
    requests?: TimingRecord[];
}

export const PHASE_LABEL: Record<RequestPhaseName, string> = {
    queue: 'Queueing / stalled',
    dns: 'DNS lookup',
    connect: 'Initial connection',
    ssl: 'SSL / TLS',
    send: 'Request sent',
    latency: 'Emulated network latency',
    worker: 'Service worker',
    wait: 'Waiting for server response (TTFB)',
    download: 'Content download',
    unknown: 'No details from Chrome',
};

type TimingRecord = Pick<LH.Artifacts.NetworkRequest,
    'rendererStartTime' | 'networkRequestTime' | 'responseHeadersEndTime' | 'networkEndTime' | 'timing'> &
    Partial<Pick<LH.Artifacts.NetworkRequest,
        'url' | 'requestMethod' | 'resourceType' | 'priority' | 'protocol' | 'connectionId' | 'statusCode' | 'finished' | 'failed' |
        'transferSize' | 'resourceSize' | 'responseHeadersTransferSize' |
        'fromMemoryCache' | 'fromDiskCache' | 'fromPrefetchCache' | 'fetchedViaServiceWorker'>>;

/** `requestLatencyMs` of the framework's device profiles and of Lighthouse's own ones. */
const KNOWN_LATENCIES_MS = [150, 300, 562.5, 1125];
/** Times of the same moment in two requests differ by up to a timer tick of the operating system. */
const SAME_MOMENT_MS = 20;

/**
 * Splits a request into DevTools-style phases using its Chrome `ResourceTiming`. The phases add up to the total.
 * Time that Chrome doesn't explain (no response, or a response without timing) is `unknown`, never "download".
 */
export function requestTimingBreakdown(record: TimingRecord, options: RequestTimingOptions = {}): RequestTimingBreakdown {
    // A CORS preflight is reported to the renderer only after it was sent.
    const rendererStart = Math.min(
        finiteOr(record.rendererStartTime, record.networkRequestTime),
        finiteOr(record.networkRequestTime, record.rendererStartTime),
    );
    const unfinished = record.finished === false;
    const noResponse = record.statusCode !== undefined && record.statusCode < 0;
    const recordEnd = finiteOr(record.networkEndTime, rendererStart);
    const end = Math.max(unfinished ? Math.max(options.endTime ?? recordEnd, recordEnd) : recordEnd, rendererStart);
    const cached = Boolean(record.fromMemoryCache || record.fromDiskCache || record.fromPrefetchCache);
    const phases: RequestPhase[] = [];
    let cursor = rendererStart;
    // Phases are contiguous: a phase starts where the previous one ended (small gaps, e.g. between
    // connection end and request start, are counted in the next phase), so they add up to the total.
    const push = (name: RequestPhaseName, from: number | undefined, to: number | undefined) => {
        if (from === undefined || to === undefined) return;
        const s = Math.min(cursor, end);
        const e = Math.min(Math.max(to, s), end);
        if (e - s > 0) {
            const last = phases[phases.length - 1];
            if (last && last.name === name && Math.abs(last.end - s) < 1e-6) last.end = e;
            else phases.push({ name, start: s, end: e });
        }
        cursor = Math.max(cursor, e);
    };

    const timing = record.timing;
    const headersEnd = Math.min(Math.max(finiteOr(record.responseHeadersEndTime, end), rendererStart), end);
    let emulated = false;
    let firstStepAt: number | undefined;
    if (noResponse) {
        push('unknown', rendererStart, end);
    } else if (timing && timing.requestTime > 0 && timing.receiveHeadersEnd >= 0) {
        const base = timing.requestTime * 1000;
        const at = (v: number | undefined) => (typeof v === 'number' && v >= 0 ? base + v : undefined);
        const dnsStart = at(timing.dnsStart), dnsEnd = at(timing.dnsEnd);
        const connectStart = at(timing.connectStart), connectEnd = at(timing.connectEnd);
        const sslStart = at(timing.sslStart), sslEnd = at(timing.sslEnd);
        const sendStart = at(timing.sendStart), sendEnd = at(timing.sendEnd);
        const firstByte = at((timing as { receiveHeadersStart?: number }).receiveHeadersStart) ?? at(timing.receiveHeadersEnd);
        const firstStep = [dnsStart, connectStart, sendStart].find(t => t !== undefined) ?? base;
        firstStepAt = firstStep;
        push('queue', rendererStart, firstStep);
        push('dns', dnsStart, dnsEnd);
        push('connect', connectStart, sslStart ?? connectEnd);
        push('ssl', sslStart, sslEnd);
        push('send', sendStart, sendEnd);
        if (record.fetchedViaServiceWorker) push('worker', cursor, at(timing.workerRespondWithSettled) ?? headersEnd);
        // Chrome holds a response back until exactly the emulated latency has passed since the request was sent.
        const latencies = options.emulatedLatencyMs === undefined ? KNOWN_LATENCIES_MS : [options.emulatedLatencyMs];
        const wait = firstByte !== undefined && sendEnd !== undefined ? firstByte - sendEnd : 0;
        emulated = !cached && !record.fetchedViaServiceWorker && latencies.some(ms => ms > 0 && Math.abs(wait - ms) < 0.01);
        if (emulated) push('latency', sendEnd, firstByte);
        push('wait', sendEnd ?? cursor, firstByte !== undefined ? Math.max(firstByte, headersEnd) : headersEnd);
        push('download', cursor, end);
    } else if (!cached && headersEnd === rendererStart && end > headersEnd) {
        // E.g. a worker's script: the record has only a start and an end.
        push('unknown', rendererStart, end);
    } else {
        push('queue', rendererStart, Math.min(finiteOr(record.networkRequestTime, rendererStart), headersEnd));
        push('wait', cursor, headersEnd);
        push('download', cursor, end);
    }

    const sum = (...names: RequestPhaseName[]) => phases.filter(p => names.includes(p.name)).reduce((s, p) => s + p.end - p.start, 0);
    const queueing = sum('queue');
    return {
        phases,
        queueing,
        dns: sum('dns'),
        connect: sum('connect'),
        ssl: sum('ssl'),
        waiting: sum('send', 'latency', 'wait'),
        download: sum('download'),
        total: end - rendererStart,
        emulatedLatency: emulated ? sum('latency') : undefined,
        serviceWorker: sum('worker') || undefined,
        unknown: sum('unknown') || undefined,
        noResponse: noResponse || undefined,
        unfinished: unfinished || undefined,
        failed: record.failed || undefined,
        cached: cached || undefined,
        revalidated: isRevalidated(record, cached) || undefined,
        queueReason: queueing > 0 && firstStepAt !== undefined
            ? queueReason(record, rendererStart, firstStepAt, options.requests)
            : undefined,
    };
}

/** Headers but no body came over the network, yet the page got one: the browser's copy was still valid. */
function isRevalidated(record: TimingRecord, cached: boolean): boolean {
    if (cached || record.failed || record.fetchedViaServiceWorker || record.finished === false) return false;
    if (record.statusCode === 304) return true;
    const { transferSize = 0, responseHeadersTransferSize = 0, resourceSize = 0 } = record;
    // With HTTP/2 the size reported for the headers can include a small body. Ten times more content than bytes is beyond what compression explains there.
    return record.statusCode === 200 && transferSize > 0 && transferSize <= responseHeadersTransferSize && resourceSize > transferSize * 10;
}

/** What a request waited for between `start` and `firstStep` (the moment it got a connection or started to open one). */
function queueReason(record: TimingRecord, start: number, firstStep: number, requests: TimingRecord[] = []): QueueReason {
    const inNetworkStack = Math.min(Math.max(finiteOr(record.networkRequestTime, start), start), firstStep);
    if (inNetworkStack - start > firstStep - inNetworkStack) {
        const preflight = requests.some(r => r.resourceType === 'Preflight' && r !== record && r.url === record.url &&
            sameMoment(r.networkEndTime, inNetworkStack));
        if (preflight) return 'preflight';
        return record.priority === 'Low' || record.priority === 'VeryLow' ? 'priority' : 'browser';
    }
    // Only what happened while the request was stalled can have released it.
    const released = (time: number | undefined) => time !== undefined && time > inNetworkStack && sameMoment(time, firstStep);
    for (const other of requests) {
        if (other === record || other.statusCode === -1) continue;
        // Chrome's HTTP cache lets one request for a URL through and makes the others wait for its response.
        if (other.url === record.url && other.requestMethod === 'GET' && record.requestMethod === 'GET' &&
            other.networkRequestTime <= record.networkRequestTime &&
            (released(other.responseHeadersEndTime) || released(other.networkEndTime))) return 'identical-request';
    }
    for (const other of requests) {
        if (other === record || !record.connectionId || other.connectionId !== record.connectionId) continue;
        const connectEnd = other.timing && other.timing.connectEnd > 0 ? other.timing.requestTime * 1000 + other.timing.connectEnd : undefined;
        if (released(connectEnd)) return 'connecting';
        if (record.protocol?.startsWith('http/1') && released(other.networkEndTime)) return 'free-connection';
    }
    return 'stalled';
}

function sameMoment(a: number, b: number): boolean {
    return Math.abs(a - b) < SAME_MOMENT_MS;
}

function finiteOr(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** DevTools names of Chrome's resource priorities. */
export const PRIORITY_LABEL: Record<string, string> = {
    VeryHigh: 'Highest', High: 'High', Medium: 'Medium', Low: 'Low', VeryLow: 'Lowest',
};

/** Where a response came from when it didn't come over the network. */
export function cacheSource(record: Pick<LH.Artifacts.NetworkRequest, 'fromMemoryCache' | 'fromDiskCache' | 'fromPrefetchCache' | 'fetchedViaServiceWorker'>): string | undefined {
    if (record.fromMemoryCache) return 'memory cache';
    // Chrome sets `fromDiskCache` too when a service worker answers from its own cache.
    if (record.fetchedViaServiceWorker) return 'service worker';
    if (record.fromDiskCache) return 'disk cache';
    if (record.fromPrefetchCache) return 'prefetch cache';
    return undefined;
}

export interface TraceRequestFlags {
    /**
     * Request ids of the render-blocking requests (DevTools' "Render-blocking requests" insight). They are Chrome's ids: Lighthouse
     * adds `:redirect` to the id of a request behind a redirect, see {@link isTraceRequest}.
     */
    renderBlocking: Set<string>;
    /** Request id of the LCP resource (e.g. the LCP image). */
    lcpRequestId?: string;
}

/** Whether a record is the trace's request with this id. Of a redirect chain only the last request is, as it delivers the resource. */
export function isTraceRequest(record: Pick<LH.Artifacts.NetworkRequest, 'requestId' | 'redirectDestination'>, traceRequestId: string | undefined): boolean {
    return traceRequestId !== undefined && !record.redirectDestination && record.requestId.replace(/(:redirect)+$/, '') === traceRequestId;
}

interface TraceEngineRequest {
    args: { data: { requestId: string; renderBlocking?: string } };
}

interface InsightSetLike {
    navigation?: { args?: { data?: { navigationId?: string } } };
    model?: {
        RenderBlocking?: { renderBlockingRequests?: TraceEngineRequest[] };
        LCPBreakdown?: { lcpRequest?: TraceEngineRequest };
        LCPDiscovery?: { lcpRequest?: TraceEngineRequest };
    };
}

/**
 * Render-blocking and LCP requests as the DevTools Performance panel sees them (Lighthouse's
 * shared trace engine, already computed for the insight audits). Empty when unavailable.
 */
export async function traceRequestFlags(artifacts: Pick<LH.Artifacts, 'Trace' | 'SourceMaps' | 'HostDPR'>, context: LH.Audit.Context): Promise<TraceRequestFlags> {
    const flags: TraceRequestFlags = { renderBlocking: new Set() };
    try {
        const { Trace: trace, SourceMaps, HostDPR } = artifacts;
        const result = await TraceEngineResult.request({ trace, settings: context.settings, SourceMaps, HostDPR }, context);
        const processedTrace = await ProcessedTrace.request(trace, context);
        const insightSets = [...(result.insights as unknown as Map<string, InsightSetLike>).values()];
        const navigationId = (processedTrace.timeOriginEvt.args as { data?: { navigationId?: string } }).data?.navigationId;
        const isNavigation = Boolean(navigationId);
        // A page that redirects with JavaScript has two navigations. Lighthouse measures the last one.
        const insights = isNavigation ? insightSets.find(set => set.navigation?.args?.data?.navigationId === navigationId) : undefined;
        const blocking = insights?.model?.RenderBlocking?.renderBlockingRequests;
        if (blocking) {
            for (const request of blocking) flags.renderBlocking.add(request.args.data.requestId);
        } else if (isNavigation) {
            const requests = (result.data as unknown as { NetworkRequests: { byTime: TraceEngineRequest[] } }).NetworkRequests.byTime;
            for (const request of requests) if (request.args.data.renderBlocking === 'blocking') flags.renderBlocking.add(request.args.data.requestId);
        }
        flags.lcpRequestId = (insights?.model?.LCPBreakdown?.lcpRequest ?? insights?.model?.LCPDiscovery?.lcpRequest)?.args.data.requestId;
    } catch {
        // No trace engine result (e.g. a broken trace): requests are simply not flagged.
    }
    return flags;
}

const QUEUE_HINT: Record<QueueReason, string> = {
    priority: 'mostly queued: Chrome held it back because of its low priority',
    browser: 'mostly queued: Chrome held it back before sending it',
    preflight: 'mostly queued: waited for its CORS preflight, let the browser cache it (Access-Control-Max-Age)',
    'identical-request': 'mostly queued: waited for an identical request that was already running, load it once',
    connecting: 'mostly queued: waited for a connection another request was opening, preconnect to the origin',
    'free-connection': 'mostly queued: all 6 connections to the host were busy, use HTTP/2 or fewer requests',
    stalled: 'mostly queued: waited for a connection or for another request',
};

/** What dominates a slow request's time, as a short hint for developers ('' when nothing stands out or the cause isn't known). */
export function timingHint(t: RequestTimingBreakdown, minTotalMs = 100): string {
    if (t.total <= 0 || t.total < minTotalMs) return '';
    if (t.noResponse) return t.unfinished ? 'no response yet when the recording ended' : 'ended without a response';
    const setup = t.dns + t.connect + t.ssl;
    const [name, ms] = Object.entries({
        waiting: t.waiting, download: t.download, queueing: t.queueing, setup, worker: t.serviceWorker ?? 0,
    }).sort((a, b) => b[1] - a[1])[0];
    if (ms < t.total * 0.5) return '';
    switch (name) {
        case 'queueing': return QUEUE_HINT[t.queueReason ?? 'stalled'];
        case 'setup': return 'mostly connection setup: preconnect to or reuse the origin';
        case 'worker': return 'mostly the service worker: check what it does before it answers';
        // The time a cache needs, or until a download was canceled, says nothing about the size.
        case 'download': return t.cached || t.failed ? '' : 'mostly download: reduce the size, compress, or check bandwidth';
        default:
            if (t.cached) return '';
            if ((t.emulatedLatency ?? 0) >= t.waiting * 0.5) return 'mostly emulated network latency: the server answered within it';
            if (t.revalidated) return 'mostly asking the server whether the cached copy is still valid: cache it longer';
            return 'mostly server time (TTFB): check the backend, caching or CDN';
    }
}
