/**
 * Decides which API calls of a step are the same request sent again, and why. Only calls that the network
 * answered more than once for no visible reason count as `Repeated call`: the issue report tells developers
 * to remove those. When in doubt (e.g. Chrome didn't record the body), a call isn't a repeated one.
 */
import type * as LH from 'lighthouse/types/lh.js';

type NetworkRequest = LH.Artifacts.NetworkRequest;

/** A function on the way to an API call, innermost first. */
export interface CallFrame {
    name: string;
    url: string;
    /** 1-based, as in DevTools. */
    line: number;
    column: number;
}

/** An API call as the page made it: a redirected call is one call, from its first hop to the end of the last one. */
export interface ApiCall {
    method: string;
    /** The URL the page asked for (before redirects). */
    url: string;
    /** GraphQL operation, if the body names one. */
    operation?: string;
    /** Equal for identical requests of the same document; undefined when that can't be told. */
    identity?: string;
    start: number;
    /** Undefined while the call is running. */
    end?: number;
    /** HTTP status, or what happened instead in one word. */
    status: string;
    /** Whether the server's response reached the page over the network. */
    answered: boolean;
    /** An error status or no response at all; not for calls that the page canceled. */
    failed: boolean;
    cached: boolean;
    transferSize: number;
    /** Changes data on the server, as far as the request tells. */
    isWrite: boolean;
    byInterval: boolean;
    frames: CallFrame[];
}

export type RepeatReason = 'Repeated call' | 'Again after an error' | 'Again after a change' | 'Again after a cancel' |
    'Polling' | 'Answered from a cache';

export interface CallGroup {
    reason: RepeatReason;
    /** The calls concerned, including the one that the others repeat. */
    calls: ApiCall[];
    /** Calls after the first answer that had no visible reason (`Repeated call` only). */
    repeats: number;
}

/** Headers that differ between identical calls: set by the browser, for cache validation, or ids of monitoring tools. */
const IRRELEVANT_HEADER = new RegExp('^(user-agent|referer|origin|cookie|priority|purpose|sec-.*|if-none-match|if-modified-since|cache-control|pragma|' +
    'content-length|traceparent|tracestate|baggage|sentry-trace|newrelic|b3|x-b3-.*|x-datadog-.*|x-amzn-trace-id|x-cloud-trace-context|' +
    '(.*-)?(request|correlation|trace|span|transaction)-?id)$', 'i');

/** Responses that a service worker gives without asking the network. */
const WORKER_CACHE_SOURCES = ['cache-storage', 'http-cache', 'fallback-code'];

/** Shorter pauses are a loop or a chain of components rather than polling (ms). */
const MIN_POLLING_PAUSE = 250;

export function toApiCalls(records: NetworkRequest[], devtoolsLog: LH.DevtoolsLog): ApiCall[] {
    const sent = new Map<string, LH.Crdp.Network.RequestWillBeSentEvent>();
    const responses = new Map<string, LH.Crdp.Network.Response>();
    for (const event of devtoolsLog) {
        // A redirect sends another event with the same id: the first one is what the page asked for.
        if (event.method === 'Network.requestWillBeSent' && !sent.has(event.params.requestId)) sent.set(event.params.requestId, event.params);
        else if (event.method === 'Network.responseReceived') responses.set(event.params.requestId, event.params.response);
    }

    return records.map(record => {
        const requestId = record.requestId.replace(/(:redirect)+$/, '');
        const event = sent.get(requestId);
        const firstHop = record.redirects?.[0] ?? record;
        const method = event?.request.method ?? firstHop.requestMethod ?? 'GET';
        const url = event?.request.url ?? firstHop.url;
        const body = bodyOf(event);
        const graphql = graphqlOf(url, body);
        const response = responses.get(requestId);
        const workerSource = record.fetchedViaServiceWorker ? response?.serviceWorkerResponseSource ?? 'unknown' : undefined;
        const cached = !!(record.fromDiskCache || record.fromMemoryCache || response?.fromPrefetchCache ||
            (workerSource && WORKER_CACHE_SOURCES.includes(workerSource)));
        const status = statusOf(record);
        const hasStatus = /^\d+$/.test(status);
        return {
            method,
            url,
            operation: graphql?.name,
            identity: event && body !== undefined ? identityOf(event, body) : undefined,
            start: firstHop.rendererStartTime,
            end: record.finished ? record.networkEndTime : undefined,
            status,
            answered: hasStatus && !cached && workerSource !== 'unknown',
            failed: hasStatus ? Number(status) >= 400 : status === 'failed' || status === 'blocked',
            cached,
            transferSize: record.transferSize || 0,
            isWrite: !['GET', 'HEAD'].includes(method) && !graphql?.isQuery,
            byInterval: startedByInterval(event?.initiator.stack),
            frames: framesOf(event?.initiator.stack),
        };
    }).sort((a, b) => a.start - b.start);
}

function statusOf(record: NetworkRequest): string {
    if (!record.finished) return 'pending';
    const error = record.localizedFailDescription ?? '';
    if (record.failed && error.includes('ERR_ABORTED')) return 'canceled';
    if (record.failed && error.includes('BLOCKED')) return 'blocked';
    return !record.failed && record.statusCode > 0 ? String(record.statusCode) : 'failed';
}

/** The request body, '' without one, undefined if Chrome didn't tell it (files, blobs) or not exactly. */
function bodyOf(event: LH.Crdp.Network.RequestWillBeSentEvent | undefined): string | undefined {
    const body = event?.request.postData;
    if (body === undefined) return event?.request.hasPostData ? undefined : '';
    return body.includes('\uFFFD') ? undefined : body;
}

function identityOf(event: LH.Crdp.Network.RequestWillBeSentEvent, body: string): string {
    const headers = Object.entries(event.request.headers)
        .filter(([name]) => !IRRELEVANT_HEADER.test(name))
        .map(([name, value]) => `${name.toLowerCase()}: ${value}`)
        .sort();
    // The document too: a page can't reuse what the page before it, or another frame, has loaded.
    return JSON.stringify([event.loaderId, event.request.method, event.request.url, body, headers]);
}

/** Name and kind of a GraphQL operation (or batch of them). A persisted query without its text isn't known to be a query. */
function graphqlOf(url: string, body: string | undefined): { name?: string; isQuery: boolean } | undefined {
    if (!body || !/graphql|"query"/i.test(url + body.slice(0, 100_000))) return undefined;
    try {
        const parsed: unknown = JSON.parse(body);
        const operations = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ operationName?: unknown; query?: unknown } | null>;
        const texts = operations.map(o => (typeof o?.query === 'string' ? o.query : ''));
        const names = operations.map((o, i) => (typeof o?.operationName === 'string' && o.operationName) ||
            /\b(?:query|mutation)\s+(\w+)/.exec(texts[i])?.[1]).filter(Boolean);
        return {
            name: names.length ? names.join(', ').slice(0, 60) : undefined,
            isQuery: texts.length > 0 && texts.every(t => /^\s*(query\b|\{|fragment\b)/.test(t) && !/\bmutation\b/.test(t)),
        };
    } catch {
        return undefined;
    }
}

function framesOf(stack: LH.Crdp.Runtime.StackTrace | undefined): CallFrame[] {
    const frames: CallFrame[] = [];
    for (let s = stack, depth = 0; s && depth < 10; s = s.parent, depth++) {
        for (const f of s.callFrames) {
            // Code of the test itself (page.evaluate) isn't part of the page.
            if (!f.url || f.url.startsWith('pptr:')) continue;
            frames.push({ name: f.functionName, url: f.url, line: f.lineNumber + 1, column: f.columnNumber + 1 });
        }
    }
    return frames;
}

function startedByInterval(stack: LH.Crdp.Runtime.StackTrace | undefined): boolean {
    for (let s = stack?.parent, depth = 0; s && depth < 3; s = s.parent, depth++) if (s.description === 'setInterval') return true;
    return false;
}

/** Calls that were made more than once, by the reason for it; those without a reason first. */
export function groupRepeatedCalls(calls: ApiCall[]): CallGroup[] {
    const byIdentity = new Map<string, ApiCall[]>();
    for (const call of calls) {
        if (call.identity === undefined) continue;
        const same = byIdentity.get(call.identity);
        if (same) same.push(call);
        else byIdentity.set(call.identity, [call]);
    }
    const writes = calls.filter(c => c.isWrite && c.answered && !c.failed);
    const groups = [...byIdentity.values()].filter(same => same.length > 1).flatMap(same => explainRepeats(same, writes));
    const rank = (g: CallGroup) => (g.reason === 'Repeated call' ? 0 : 1);
    return groups.sort((a, b) => rank(a) - rank(b) || b.calls.length - a.calls.length);
}

/** Why each of these identical calls (in order of their start) was made. */
function explainRepeats(same: ApiCall[], writes: ApiCall[]): CallGroup[] {
    const groups = new Map<RepeatReason, { calls: Set<ApiCall>; repeats: number }>();
    const add = (reason: RepeatReason, original: ApiCall, repeat: ApiCall) => {
        const group = groups.get(reason) ?? { calls: new Set<ApiCall>(), repeats: 0 };
        group.calls.add(original).add(repeat);
        group.repeats++;
        groups.set(reason, group);
    };

    const sentToServer = same.filter(c => !c.cached && c.status !== 'canceled');
    const polling = isPolling(sentToServer) || isPolling(sentToServer.slice(1));
    /** The last answer that a later call could have used. */
    let answer: ApiCall | undefined;
    let previous: ApiCall | undefined;
    for (const call of same) {
        if (call.cached) {
            const original = answer ?? previous;
            if (original) add('Answered from a cache', original, call);
            else answer = call;
            continue;
        }
        if (polling && call.status !== 'canceled') {
            if (previous) add('Polling', previous, call);
        } else if (previous?.failed && previous.end !== undefined && previous.end <= call.start) {
            add('Again after an error', previous, call);
            answer = undefined;
        } else if (previous?.status === 'canceled' && !answer) {
            add('Again after a cancel', previous, call);
        } else if (answer && call.answered) {
            // An answer from a cache cost nothing, so asking the network after it is the first real request.
            if (answer.cached) answer = undefined;
            else if (!call.isWrite && changedBetween(answer, call, writes)) {
                add('Again after a change', answer, call);
                answer = undefined;
            } else add('Repeated call', answer, call);
        }
        if (call.answered && !answer) answer = call;
        previous = call;
    }
    return [...groups].map(([reason, { calls, repeats }]) => ({ reason, calls: [...calls], repeats: reason === 'Repeated call' ? repeats : 0 }));
}

/** Whether a call that changes data on the same server was answered between two reads. */
function changedBetween(first: ApiCall, second: ApiCall, writes: ApiCall[]): boolean {
    const origin = originOf(first.url);
    return writes.some(w => w.end !== undefined && w.end > first.start && w.end <= second.start && originOf(w.url) === origin);
}

/** Whether calls follow each other at a steady pace with a pause between them, or come from `setInterval`. */
function isPolling(calls: ApiCall[]): boolean {
    if (calls.length < 2) return false;
    const intervals: number[] = [];
    for (let i = 1; i < calls.length; i++) {
        const end = calls[i - 1].end;
        if (end === undefined || calls[i].start - end < MIN_POLLING_PAUSE) return false;
        intervals.push(calls[i].start - calls[i - 1].start);
    }
    // Retries with a fixed delay are steady too.
    if (calls.slice(0, -1).every(c => c.failed)) return false;
    if (calls.slice(1).every(c => c.byInterval)) return true;
    return calls.length >= 3 && Math.max(...intervals) <= 1.5 * Math.min(...intervals);
}

function originOf(url: string): string {
    try {
        return new URL(url).origin;
    } catch {
        return url;
    }
}
