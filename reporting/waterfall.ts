import fs from 'fs/promises';
import path from 'path';
import type * as LH from 'lighthouse/types/lh.js';
import logger from '../logger/logger.js';
import { esc, f, fmtBytes, fmtMs, niceTickInterval } from './charts/format.js';
import { BLOCKING_COLOR, BLOCKING_PATTERN, PARTY_COLOR, STATUS_COLOR, TASK_GROUP_STYLE, chartHeader, svgOpen } from './charts/svg.js';

/** Request phases drawn in a waterfall bar (DevTools "Timing" tab order). */
export type WaterfallPhaseName = 'queue' | 'dns' | 'connect' | 'ssl' | 'send' | 'latency' | 'worker' | 'wait' | 'download' | 'unknown';

/** One phase of a request, in ms on the chart's time axis. */
export interface WaterfallPhase {
    name: WaterfallPhaseName;
    start: number;
    end: number;
}

/** One network request drawn as a bar (times in ms on the chart's time axis). */
export interface WaterfallRequest {
    url: string;
    start: number;
    duration: number;
    transferSize: number;
    resourceSize: number;
    statusCode?: number | string;
    mimeType: string;
    entity: string;
    /** Timing phases; without them the bar is drawn as a single download-colored block. */
    phases?: WaterfallPhase[];
    /** Lighthouse resource type (Document, Script, Stylesheet, Image, Font, XHR, Fetch, ...). */
    resourceType?: string;
    /** Chrome priority (VeryHigh … VeryLow). */
    priority?: string;
    /** Blocked the first render (DevTools' "Render-blocking requests" insight). */
    renderBlocking?: boolean;
    /** The Largest Contentful Paint resource. */
    lcp?: boolean;
    /** First or third party (falls back to "same entity as the first group"). */
    party?: 'first' | 'third';
    /** Served from memory / disk / prefetch cache or a service worker. */
    cache?: string;
    protocol?: string;
    /** Initiator type: parser, script, preload, other... */
    initiator?: string;
    failed?: boolean;
    /** Chrome's error for a failed request, e.g. `net::ERR_ABORTED` (shown as "canceled", like DevTools). */
    failReason?: string;
    /** Answered with a redirect; the next request in the chain is a row of its own. */
    redirect?: boolean;
    /** Still running when the recording ended: `duration` is the time until then. */
    running?: boolean;
    /** Extra line for the tooltip. */
    note?: string;
}

/** Requests of one entity (company / site), used for the "by entity" summary. */
export interface WaterfallEntityGroup {
    name: string;
    startIndex: number;
    count: number;
    totalDuration: number;
    totalTransfer: number;
}

/** Vertical timing marker (FCP, LCP, DCL, Load, ...). `_tier` is assigned while laying out labels. */
export interface TimingMarker {
    t: number;
    label: string;
    color: string;
    _tier?: number;
}

export interface WaterfallOptions {
    /** Main-thread tasks (ms on the chart's time axis) drawn in a CPU lane under the requests. */
    tasks?: Array<{ start: number; duration: number }>;
    /** Replaces the default subtitle. */
    subtitle?: string;
    /** At most this many requests are drawn (default 250); the chart says which ones are left out. */
    maxRows?: number;
}

/** Fields read from the grouped `network-requests` audit table (group rows carry `subItems`). */
interface NetworkRequestsTableItem {
    url: string;
    entity?: string;
    networkRequestTime?: number;
    duration?: number;
    transferSize?: number;
    resourceSize?: number;
    statusCode?: number | string;
    mimeType?: string;
    subItems?: { items: NetworkRequestsTableItem[] };
}

/** Values read from the `metrics` audit's debug data. */
type MetricsAuditItem = Partial<Record<
    'observedFirstContentfulPaint' | 'observedLargestContentfulPaint' | 'observedDomContentLoaded' | 'observedLoad' |
    'firstContentfulPaint' | 'largestContentfulPaint' | 'interactive',
    number
>>;

const SVG_DATA_URI = 'data:image/svg+xml;base64,';

/**
 * Writes a standalone network-waterfall SVG for every flow step with network requests to
 * `reportsDir`: the `network-waterfall` audit's chart when the step has one, otherwise a chart
 * built from the `network-requests` table.
 *
 * @param flowResult  – Lighthouse `createFlowResult()` output.
 * @param reportsDir  – Destination folder (default ./reports).
 */
export async function generateWaterfalls(flowResult: LH.FlowResult, reportsDir = './reports'): Promise<void> {
    await fs.mkdir(reportsDir, { recursive: true });

    const used = new Set<string>();
    for (let i = 0; i < flowResult.steps.length; i++) {
        const step = flowResult.steps[i];
        const lhr  = step.lhr;
        const stepName = step.name || `Step ${i + 1}`;
        const svg = waterfallFromAudit(lhr) ?? waterfallFromRequestsTable(lhr, stepName);
        if (!svg) continue;

        // Two steps may have the same name, and Windows file names ignore the case.
        let safeName = stepName.replace(/[^\p{L}\p{N}_-]/gu, '_');
        while (used.has(safeName.toLowerCase())) safeName += `_${i + 1}`;
        used.add(safeName.toLowerCase());
        const filePath = path.join(reportsDir, `waterfall_${safeName}.svg`);
        await fs.writeFile(filePath, svg, 'utf-8');
        logger.debug(`[WATERFALL] ${filePath}`);
    }
}

/** The chart of the `network-waterfall` audit (first thumbnail in its details), if any. */
function waterfallFromAudit(lhr: LH.Result): string | undefined {
    const details = lhr.audits?.['network-waterfall']?.details;
    if (!details) return undefined;
    const match = JSON.stringify(details).match(/"(data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+)"/);
    return match ? Buffer.from(match[1].slice(SVG_DATA_URI.length), 'base64').toString('utf8') : undefined;
}

/** A simpler chart (no timing phases) from the grouped `network-requests` table. */
function waterfallFromRequestsTable(lhr: LH.Result, stepName: string): string | undefined {
    const networkItems = (lhr.audits?.['network-requests']?.details as { items?: NetworkRequestsTableItem[] } | undefined)?.items;
    if (!networkItems?.length) return undefined;

    const requests: WaterfallRequest[]         = [];
    const entityGroups: WaterfallEntityGroup[] = [];
    for (const group of networkItems) {
        const entityName = group.entity || group.url || 'Unknown';
        const subItems   = group.subItems?.items || [group];
        entityGroups.push({
            name: entityName,
            startIndex: requests.length,
            count: subItems.length,
            totalDuration: group.duration ?? 0,
            totalTransfer: group.transferSize ?? 0,
        });
        for (const item of subItems) {
            requests.push({
                url: item.url,
                start: item.networkRequestTime ?? 0,
                duration: item.duration ?? 0,
                transferSize: item.transferSize ?? 0,
                resourceSize: item.resourceSize ?? 0,
                statusCode: item.statusCode,
                mimeType: item.mimeType || '',
                entity: entityName,
            });
        }
    }
    if (requests.length === 0) return undefined;

    // Key timing metrics (observed = real, not throttled), simulated as a fallback.
    const metricsDetails = lhr.audits?.['metrics']?.details as { items?: MetricsAuditItem[] } | undefined;
    const m: MetricsAuditItem = metricsDetails?.items?.[0] || {};
    const timingMarkers: TimingMarker[] = [];
    if (m.observedFirstContentfulPaint)   timingMarkers.push({ t: m.observedFirstContentfulPaint,   label: 'FCP',  color: '#1a73e8' });
    if (m.observedLargestContentfulPaint) timingMarkers.push({ t: m.observedLargestContentfulPaint, label: 'LCP',  color: '#0cce6b' });
    // On the first load of a flow Lighthouse reports the event of about:blank, which comes before the page has arrived.
    const firstResponse = Math.min(...requests.map(r => r.start + r.duration));
    if (m.observedDomContentLoaded && m.observedDomContentLoaded >= firstResponse) timingMarkers.push({ t: m.observedDomContentLoaded,       label: 'DCL',  color: '#4a90d9' });
    if (m.observedLoad)                   timingMarkers.push({ t: m.observedLoad,                   label: 'Load', color: '#e86c8d' });
    if (!timingMarkers.length) {
        if (m.firstContentfulPaint)   timingMarkers.push({ t: m.firstContentfulPaint,   label: 'FCP', color: '#1a73e8' });
        if (m.largestContentfulPaint) timingMarkers.push({ t: m.largestContentfulPaint, label: 'LCP', color: '#0cce6b' });
        if (m.interactive)            timingMarkers.push({ t: m.interactive,            label: 'TTI', color: '#f5a623' });
    }
    return buildWaterfallSVG(requests, entityGroups, timingMarkers, stepName);
}

// ═══════════════════════════════════════════════════════════════════════
//  SVG builder  (exported for use by the network-waterfall audit)
// ═══════════════════════════════════════════════════════════════════════

/** What a request loads, as shown in the chart. Words, because eight colors can't be told apart. */
function typeOf(req: Pick<WaterfallRequest, 'resourceType' | 'mimeType'>): string {
    switch (req.resourceType) {
        case 'Document': return 'HTML';
        case 'Stylesheet': return 'CSS';
        case 'Script': return 'JS';
        case 'Image': case 'Font': case 'Media': case 'Ping': return req.resourceType;
        case 'XHR': case 'Fetch': case 'EventSource': case 'WebSocket': return 'API';
        case 'Preflight': return 'CORS';
        default: break;
    }
    const mime = req.mimeType || '';
    if (mime.includes('html'))       return 'HTML';
    if (mime.includes('css'))        return 'CSS';
    if (mime.includes('javascript')) return 'JS';
    if (mime.includes('json'))       return 'API';
    if (mime.includes('image'))      return 'Image';
    if (mime.includes('font'))       return 'Font';
    if (mime.startsWith('video') || mime.startsWith('audio')) return 'Media';
    return 'Other';
}

/** Last path segment with the query, and host of a URL (the whole string for non-URLs). */
function splitUrl(url: string): { file: string; host: string } {
    try {
        const u = new URL(url);
        const parts = u.pathname.split('/').filter(Boolean);
        let file = parts.length ? parts[parts.length - 1] : '/';
        try { file = decodeURIComponent(file); } catch { /* keep encoded */ }
        return { file: file + u.search, host: u.hostname };
    } catch {
        return { file: url, host: '' };
    }
}

const PRIORITY_LABEL: Record<string, string> = { VeryHigh: 'Highest', High: 'High', Medium: 'Medium', Low: 'Low', VeryLow: 'Lowest' };
const PHASE_LABEL: Record<WaterfallPhaseName, string> = {
    queue: 'Queued', dns: 'DNS', connect: 'TCP connect', ssl: 'TLS', send: 'Send', latency: 'Emulated latency', worker: 'Service worker',
    wait: 'Server (TTFB)', download: 'Download', unknown: 'No details from Chrome',
};

/** How the phases look: CSS class of the bar segment and its text in the legend. One hue for "waiting" (light) and "download" (dark). */
const SEGMENTS = {
    q: 'Queued in the browser',
    c: 'Connecting',
    l: 'Emulated latency',
    k: 'Service worker',
    w: 'Waiting for the server',
    d: 'Download',
    u: 'No response or no details',
} as const;
type Segment = keyof typeof SEGMENTS;
const SEGMENT_OF: Record<WaterfallPhaseName, Segment> = {
    queue: 'q', dns: 'c', connect: 'c', ssl: 'c', send: 'w', latency: 'l', worker: 'k', wait: 'w', download: 'd', unknown: 'u',
};

const MARKER_MEANING: Record<string, string> = {
    FCP: 'first content visible', LCP: 'largest content visible', DCL: 'HTML parsed', Load: 'page loaded', TTI: 'page interactive',
};

const W          = 900;
const PAD        = 14;
const TYPE_X     = PAD + 30;
const NAME_X     = PAD + 70;
const NAME_W     = 186;
const SIZE_X     = 328;   // right edge of the size / status column
const TIME_X     = 384;   // right edge of the duration column
const TL_X       = 414;
const TL_W       = W - TL_X - PAD;
const ROW_H      = 20;
const BAR_H      = 11;
const TIER_H     = 15;
const LANE_H     = 18;
const LINE_H     = 18;
const LONG_TASK_MS = 50;
const MAX_ENTITIES = 8;
/** Longer URLs (ads have some of several KB) would make up most of the report. The "Network Requests" table has them in full. */
const MAX_TOOLTIP_URL = 200;

const INK = '#202124', INK_2 = '#5f6368';
const STYLES = `<style>text{font-size:12px;fill:${INK}}.title{font-size:16px}.subtitle,.g,.ax{font-size:12px;fill:${INK_2}}` +
    `.b{font-weight:600}.err{font-weight:600;fill:${BLOCKING_COLOR}}.tm-lbl{font-size:12px;fill:${INK}}` +
    `.q{fill:${PARTY_COLOR.other}}.c{fill:${PARTY_COLOR.third}}.k{fill:${TASK_GROUP_STYLE.scriptEvaluation.color}}` +
    `.w{fill:${PARTY_COLOR.first};fill-opacity:.35}.d{fill:${PARTY_COLOR.first}}.u{fill:#fff;stroke:${INK_2};stroke-dasharray:3,2}` +
    `.e{fill:none;stroke:${BLOCKING_COLOR};stroke-width:1.5}.z{fill:${INK};fill-opacity:.03}.rb{fill:${BLOCKING_COLOR}}.lcp{fill:${STATUS_COLOR.good}}` +
    `.bg-rb{fill:${BLOCKING_COLOR};fill-opacity:.09}.bg-lcp{fill:${STATUS_COLOR.good};fill-opacity:.13}` +
    `.hit{fill:transparent}.row:hover .hit{fill:${PARTY_COLOR.first};fill-opacity:.12}` +
    `.tm-line,.tg{pointer-events:none}.tg{paint-order:stroke;stroke:#fff;stroke-width:4px;stroke-linejoin:round}</style>`;
const LATENCY_PATTERN = `<pattern id="lat" patternUnits="userSpaceOnUse" width="5" height="5" patternTransform="rotate(45)">` +
    `<rect width="5" height="5" fill="#fff"/><rect width="2" height="5" fill="${INK_2}"/></pattern>`;

/** `340 ms`, `1.2 s`: like the numbers of the report's tables. */
function dur(ms: number): string {
    return ms < 0 ? `−${dur(-ms)}` : fmtMs(ms).replace(/(\d)(m?s)$/, '$1 $2');
}

/** Rough width of a text at 12 px, a little too wide rather than too narrow. */
function textWidth(text: string): number {
    let width = 0;
    for (const ch of text) width += /[ijltfrI.,:;|!'()[\]/ ]/.test(ch) ? 4 : /[MWmw@%]/.test(ch) ? 10.5 : /[A-Z_&=+?]/.test(ch) ? 8 : ch > 'ÿ' ? 12 : 6.8;
    return width;
}

function fitText(text: string, width: number): string {
    if (textWidth(text) <= width) return text;
    const chars = [...text];
    let end = Math.min(chars.length, Math.floor(width / 4));
    while (end > 1 && textWidth(chars.slice(0, end).join('') + '…') > width) end--;
    return chars.slice(0, end).join('') + '…';
}

const isErrorStatus = (r: WaterfallRequest) => typeof r.statusCode === 'number' && r.statusCode >= 400;
const endOf = (r: WaterfallRequest) => r.start + Math.max(r.duration, 0);
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Never 0% or 100% for a part that is neither nothing nor everything. */
function percent(part: number, whole: number): string {
    const value = Math.round((part / whole) * 100);
    return value === 0 && part > 0 ? 'under 1%' : value === 100 && part < whole ? 'over 99%' : `${value}%`;
}

/**
 * Renders the network waterfall as an SVG string: requests in start order with their timing
 * phases, render-blocking and LCP requests flagged, metric markers, an optional main-thread lane
 * and a per-entity summary.
 * Note: sorts `timingMarkers` in place and sets their `_tier`.
 */
export function buildWaterfallSVG(requests: WaterfallRequest[], entityGroups: WaterfallEntityGroup[], timingMarkers: TimingMarker[], stepName: string, options: WaterfallOptions = {}): string {
    const firstEntity = entityGroups[0]?.name ?? requests[0]?.entity;
    const partyOf = (r: WaterfallRequest): 'first' | 'third' => r.party ?? (r.entity === firstEntity ? 'first' : 'third');
    const ordered = requests.map((r, i) => ({ r, i })).sort((a, b) => a.r.start - b.r.start || a.i - b.i).map((x, i) => ({ req: x.r, index: i + 1 }));
    const shown = limitRows(ordered, Math.max(options.maxRows ?? 250, 1));
    const hidden = ordered.length - shown.length;
    const pageHost = splitUrl((ordered.find(x => partyOf(x.req) === 'first') ?? ordered[0])?.req.url ?? '').host;

    // Time axis: up to the last request that ended. One that is still running (long polling, streams) can take as long as the whole
    // recording and would squeeze everything else, so its bar just leaves the chart. Requests before 0 belong to a page that redirected.
    const ended = requests.filter(r => !r.running);
    const startMs = Math.min(0, ...requests.map(r => r.start));
    const lastEnd = Math.max(1, ...(ended.length ? ended : requests).map(endOf), ...requests.map(r => r.start));
    timingMarkers.sort((a, b) => a.t - b.t);
    const isFar = (m: TimingMarker) => m.t > lastEnd * 2 + 100;
    const near = timingMarkers.filter(m => m.t >= 0 && !isFar(m));
    const far = timingMarkers.filter(isFar);
    let endMs = Math.max(lastEnd, ...near.map(m => m.t));
    endMs += (endMs - startMs) * 0.02;
    for (const m of near) {
        // The label stands right of its line and has to fit too.
        const room = Math.min((TL_W + PAD - textWidth(`${m.label} ${dur(m.t)}`) - 8) / TL_W, 1);
        endMs = Math.max(endMs, startMs + (m.t - startMs) / room);
    }
    for (const { req } of shown) {
        // Flags stand right of the bar, or left of it. Only a long bar needs extra room.
        const width = textWidth(flagsOf(req)) + 12;
        const scale = TL_W / (endMs - startMs);
        if (width > 12 && !req.running && (endMs - endOf(req)) * scale + PAD < width && (req.start - startMs) * scale < width) {
            endMs = startMs + (endOf(req) - startMs) / ((TL_W + PAD - width) / TL_W);
        }
    }
    const px = TL_W / (endMs - startMs);
    const xOf = (t: number) => TL_X + (Math.min(Math.max(t, startMs), endMs) - startMs) * px;
    const maxTier = assignTiers(timingMarkers, near, xOf);

    // Summary numbers.
    const totalTransfer = requests.reduce((s, r) => s + (r.transferSize || 0), 0);
    const renderBlocking = requests.filter(r => r.renderBlocking);
    const lcpRequest = requests.find(r => r.lcp);
    const thirdPartyBytes = requests.filter(r => partyOf(r) === 'third').reduce((s, r) => s + (r.transferSize || 0), 0);
    const failed = requests.filter(r => r.failed || isErrorStatus(r));
    const running = requests.filter(r => r.running);
    const subtitle = options.subtitle ?? `${count(requests.length, 'request')} · ${fmtBytes(totalTransfer)} transferred · last response at ${dur(lastEnd)}`;
    const facts = [
        renderBlocking.length ? `${renderBlocking.length} render-blocking` : '',
        totalTransfer > 0 ? `3rd party: ${percent(thirdPartyBytes, totalTransfer)} of bytes` : '',
        failed.length ? `${failed.length} failed or canceled` : '',
        running.length ? `${running.length} still running at the end` : '',
        ...far.map(m => `${m.label} at ${dur(m.t)}, after the end of the chart`),
    ].filter(Boolean).join(' · ');

    const out: string[] = [];
    let y = 42;
    const line = (text: string, cls = 'g') => { y += LINE_H; out.push(`<text x="${PAD}" y="${y}" class="${cls}">${esc(text)}</text>`); };
    if (facts) line(facts);
    if (hidden) line(`${hidden} of ${requests.length} requests are not drawn: late ones that are neither slow, failed nor flagged. "Network Requests" lists them all.`, 'b');

    // Legend first: the bars mean nothing without it.
    const segments = new Set(shown.flatMap(({ req }) => phasesOf(req).map(p => SEGMENT_OF[p.name])));
    y += 10;
    const phaseLegend = rowLegend(y, [
        ...(Object.keys(SEGMENTS) as Segment[]).filter(s => segments.has(s)).map(s => ({ mark: s, label: SEGMENTS[s] })),
        ...(options.tasks?.some(t => t.duration > LONG_TASK_MS) ? [{ mark: 'long' as const, label: `Long task (over ${LONG_TASK_MS} ms)` }] : []),
    ]);
    out.push(phaseLegend.svg);
    y += LINE_H * phaseLegend.lines - 6;
    if (renderBlocking.length || lcpRequest) {
        out.push(rowLegend(y + 6, [
            ...(renderBlocking.length ? [{ mark: 'rb' as const, label: 'Render-blocking: the page stays blank until it has loaded' }] : []),
            ...(lcpRequest ? [{ mark: 'lcp' as const, label: 'LCP: the largest image or text needs it' }] : []),
        ]).svg);
        y += LINE_H;
    }
    const meanings = timingMarkers.filter(m => MARKER_MEANING[m.label]).map(m => `${m.label} = ${MARKER_MEANING[m.label]}`);
    if (meanings.length) line(`Dashed lines: ${meanings.join(', ')}`);

    // Column headers, marker labels, time axis.
    const markerTop = y + 26;
    const axisY = markerTop + (near.length ? (maxTier + 1) * TIER_H : 0);
    const rowsTop = axisY + 7;
    out.push(`<text x="${TYPE_X}" y="${axisY}" class="b">Request</text><text x="${SIZE_X}" y="${axisY}" text-anchor="end" class="b">Transfer</text>` +
        `<text x="${TIME_X}" y="${axisY}" text-anchor="end" class="b">Time</text>`);
    const rowsBottom = rowsTop + shown.length * ROW_H;
    const laneTop = rowsBottom + 8;
    const laneBottom = options.tasks ? laneTop + LANE_H : rowsBottom;

    // Row backgrounds first, so the time grid stays visible on top of them.
    shown.forEach(({ req }, i) => {
        const cls = req.renderBlocking ? 'bg-rb' : req.lcp ? 'bg-lcp' : i % 2 ? 'z' : '';
        const top = rowsTop + i * ROW_H;
        if (cls) out.push(`<rect x="${PAD}" y="${top}" width="${W - 2 * PAD}" height="${ROW_H}" class="${cls}"/>`);
        if (req.renderBlocking || req.lcp) out.push(`<rect x="${PAD}" y="${top}" width="4" height="${ROW_H}" class="${req.renderBlocking ? 'rb' : 'lcp'}"/>`);
    });
    const ticks: string[] = [];
    const step = niceTickInterval((endMs - startMs) * 2);
    for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) {
        const x = xOf(t);
        out.push(`<line x1="${f(x)}" y1="${rowsTop}" x2="${f(x)}" y2="${laneBottom}" class="grid"/>`);
        if (x + textWidth(dur(t)) / 2 > W) continue;
        for (const labelY of [axisY, laneBottom + 15]) ticks.push(`<text x="${f(x)}" y="${labelY}" text-anchor="middle" class="ax tg">${dur(t)}</text>`);
    }

    // ── Rows ───────────────────────────────────────────────────────────
    const tags: string[] = [];
    shown.forEach(({ req, index }, i) => {
        const top = rowsTop + i * ROW_H;
        const textY = top + 14;
        const isError = req.failed || isErrorStatus(req);
        const { file, host } = splitUrl(req.url);
        out.push(`<g class="row"><title>${esc(tooltip(req, index, partyOf(req)))}</title><rect class="hit" x="${PAD}" y="${top}" width="${W - 2 * PAD}" height="${ROW_H}"/>`);
        out.push(`<text x="${TYPE_X - 6}" y="${textY}" text-anchor="end" class="g">${index}</text><text x="${TYPE_X}" y="${textY}">${typeOf(req)}</text>`);
        // The host only where it isn't the page's own.
        const otherHost = host && host !== pageHost ? host.replace(/^www\./, '') : '';
        const fileText = fitText(file, otherHost ? Math.max(NAME_W - textWidth(otherHost) - 6, NAME_W * 0.55) : NAME_W);
        const hostText = otherHost ? fitText(otherHost, NAME_W - textWidth(fileText) - 6) : '';
        out.push(`<text x="${NAME_X}" y="${textY}">${esc(fileText)}${hostText ? ` <tspan class="g">${esc(hostText)}</tspan>` : ''}</text>`);
        out.push(`<text x="${SIZE_X}" y="${textY}" text-anchor="end"${isError ? ' class="err"' : ''}>${esc(isError ? failureLabel(req) : fmtBytes(req.transferSize || 0))}</text>`);
        out.push(`<text x="${TIME_X}" y="${textY}" text-anchor="end">${req.running ? '&gt; ' : ''}${dur(req.duration)}</text>`);

        // Bar
        const barY = f(top + (ROW_H - BAR_H) / 2);
        const from = xOf(req.start), to = xOf(req.running ? endMs : endOf(req));
        for (const phase of phasesOf(req)) {
            const segment = SEGMENT_OF[phase.name];
            const x = xOf(phase.start);
            const width = Math.max(xOf(phase.end) - x, 0);
            // Too thin to see: the next phase or the minimum width below stands for it.
            if (width < 0.3) continue;
            if (segment === 'q') out.push(`<rect x="${f(x)}" y="${f(top + ROW_H / 2 - 1)}" width="${f(width)}" height="2" class="q"/>`);
            else out.push(`<rect x="${f(x)}" y="${barY}" width="${f(width)}" height="${BAR_H}" ${segment === 'l' ? 'fill="url(#lat)"' : `class="${segment}"`}/>`);
        }
        if (to - from < 2) out.push(`<rect x="${f(from)}" y="${barY}" width="2" height="${BAR_H}" class="${isError ? 'rb' : 'd'}"/>`);
        else if (isError) out.push(`<rect x="${f(from)}" y="${barY}" width="${f(to - from)}" height="${BAR_H}" class="e"/>`);
        out.push(`</g>`);

        const tag = flagsOf(req);
        if (tag) {
            const width = textWidth(tag);
            const x = to + 6 + width <= W - 4 ? to + 6 : from - 6 - width >= TL_X ? from - 6 - width : W - PAD - width;
            tags.push(`<text x="${f(x)}" y="${textY}" class="tg${req.renderBlocking || req.lcp ? ' b' : ''}">${esc(tag)}</text>`);
        }
    });

    // ── Main-thread lane ──────────────────────────────────────────────
    if (options.tasks) out.push(mainThreadLane(options.tasks, laneTop, startMs, endMs, px, xOf));

    for (const m of near) {
        const x = xOf(m.t);
        const top = markerTop + (m._tier ?? 0) * TIER_H;
        out.push(`<line x1="${f(x)}" y1="${top - 10}" x2="${f(x)}" y2="${laneBottom}" class="tm-line" stroke="${m.color}"/>`);
        tags.push(`<text x="${f(x + 4)}" y="${top}" class="tm-lbl">${esc(m.label)} ${dur(m.t)}</text>`);
    }
    // Text last, with a white outline: it stays readable where a marker line passes behind it.
    out.push(...ticks, ...tags);

    // ── By entity ─────────────────────────────────────────────────────
    y = laneBottom + 44;
    const entities = entitySummary(requests, partyOf);
    if (entities.length) {
        const columns = [330, 440, 530];
        const header = ['Requests', 'Time loading', 'Transfer'].map((h, i) => `<text x="${columns[i]}" y="${y}" text-anchor="end" class="b">${h}</text>`).join('');
        out.push(`<g><title>Time loading: how long at least one request of the site was running. Parallel requests count once.</title>` +
            `<text x="${PAD}" y="${y}" class="b">By site or company</text>${header}</g>`);
        const maxBytes = Math.max(...entities.map(e => e.bytes), 1);
        for (const e of entities.slice(0, MAX_ENTITIES)) {
            y += LINE_H;
            const party = e.party === 'first' ? ' (1st party)' : '';
            [String(e.count), dur(e.busy), fmtBytes(e.bytes)].forEach((v, i) => out.push(`<text x="${columns[i]}" y="${y}" text-anchor="end">${v}</text>`));
            out.push(`<text x="${PAD}" y="${y}">${esc(fitText(e.name, 240 - textWidth(party)))}${party}</text>`);
            out.push(`<rect x="545" y="${y - 9}" width="${f(Math.max((e.bytes / maxBytes) * (W - PAD - 545), 1.5))}" height="9" class="q"><title>${esc(e.name)}: ${fmtBytes(e.bytes)}</title></rect>`);
        }
        const rest = entities.slice(MAX_ENTITIES);
        if (rest.length) line(`${rest.length} more with ${count(rest.reduce((s, e) => s + e.count, 0), 'request')} and ${fmtBytes(rest.reduce((s, e) => s + e.bytes, 0))} together`);
    }

    return [svgOpen(W, y + 16, BLOCKING_PATTERN + LATENCY_PATTERN + STYLES), chartHeader(PAD, stepName, subtitle), ...out, `</svg>`].join('\n');
}

/** The first rows, but never without the requests a reader looks for: flagged, failed, still running and the slowest ones. */
function limitRows<T extends { req: WaterfallRequest; index: number }>(rows: T[], max: number): T[] {
    if (rows.length <= max) return rows;
    const slowest = new Set([...rows].sort((a, b) => b.req.duration - a.req.duration).slice(0, 10));
    const rank = (row: T) => (row.req.renderBlocking || row.req.lcp ? 0 : slowest.has(row) ? 1 : row.req.failed || row.req.running || isErrorStatus(row.req) ? 2 : 3);
    return rows.map(row => ({ row, rank: rank(row) })).sort((a, b) => a.rank - b.rank || a.row.index - b.row.index)
        .slice(0, max).map(x => x.row).sort((a, b) => a.index - b.index);
}

/** What the chart writes next to the bar. */
function flagsOf(req: WaterfallRequest): string {
    return [
        req.renderBlocking ? 'render-blocking' : '', req.lcp ? 'LCP' : '', req.redirect ? 'redirect' : '',
        req.cache ?? '', req.running ? 'still running' : '',
    ].filter(Boolean).join(', ');
}

function phasesOf(req: WaterfallRequest): WaterfallPhase[] {
    return req.phases?.length ? req.phases : [{ name: 'download', start: req.start, end: endOf(req) }];
}

/** Puts marker labels on separate lines where they would overlap each other or the line of a later marker. Returns the highest tier. */
function assignTiers(all: TimingMarker[], drawn: TimingMarker[], xOf: (t: number) => number): number {
    for (const m of all) m._tier = 0;
    drawn.forEach((m, i) => {
        for (const prev of drawn.slice(0, i)) {
            if (xOf(m.t) < xOf(prev.t) + textWidth(`${prev.label} ${dur(prev.t)}`) + 10) m._tier = Math.max(m._tier!, prev._tier! + 1);
        }
    });
    return Math.max(0, ...drawn.map(m => m._tier!));
}

/** Legend entries from left to right; continues on a new line when the chart's width is used up. */
function rowLegend(y: number, entries: Array<{ mark: Segment | 'long' | 'rb' | 'lcp'; label: string }>): { svg: string; lines: number } {
    let svg = '', lines = 1, x = PAD;
    for (const { mark, label } of entries) {
        const width = 20 + textWidth(label) + 14;
        if (x > PAD && x + width > W) { lines++; x = PAD; }
        const top = y + (lines - 1) * LINE_H;
        const box = mark === 'q' ? `y="${top + 5}" width="15" height="2" class="q"`
            : mark === 'rb' || mark === 'lcp' ? `y="${top}" width="4" height="13" class="${mark}"`
            : `y="${top + 1}" width="15" height="${BAR_H}" ${mark === 'l' ? 'fill="url(#lat)"' : mark === 'long' ? 'fill="url(#blocking)"' : `class="${mark}"`}`;
        svg += `<rect x="${f(x)}" ${box}/><text x="${f(x + 20)}" y="${top + 11}">${esc(label)}</text>`;
        x += width;
    }
    return { svg, lines };
}

function mainThreadLane(all: Array<{ start: number; duration: number }>, top: number, startMs: number, endMs: number, px: number, xOf: (t: number) => number): string {
    const tasks = all.filter(t => t.duration > 0 && t.start <= endMs && t.start + t.duration >= startMs);
    const out = [`<text x="${TYPE_X}" y="${top + 13}" class="b">Main thread</text>`,
        `<rect x="${TL_X}" y="${top}" width="${TL_W}" height="${LANE_H}" class="z"/>`];
    // Merge tasks closer than a pixel so busy pages don't produce thousands of elements.
    const merged: Array<[number, number]> = [];
    for (const { start, duration } of [...tasks].sort((a, b) => a.start - b.start)) {
        const last = merged[merged.length - 1];
        if (last && start - last[1] < 1 / px) last[1] = Math.max(last[1], start + duration);
        else merged.push([start, start + duration]);
    }
    const box = (from: number, to: number, look: string) => `<rect x="${f(xOf(from))}" y="${top + 3}" width="${f(Math.max(xOf(to) - xOf(from), 1))}" height="${LANE_H - 6}" ${look}/>`;
    for (const [from, to] of merged) out.push(box(from, to, 'class="q"'));
    for (const t of tasks.filter(t => t.duration > LONG_TASK_MS)) {
        out.push(`<g class="task"><title>Long task of ${dur(t.duration)} at ${dur(t.start)}</title>${box(t.start, t.start + t.duration, 'fill="url(#blocking)"')}</g>`);
    }
    return out.join('');
}

function tooltip(req: WaterfallRequest, index: number, party: 'first' | 'third'): string {
    const url = req.url.length > MAX_TOOLTIP_URL ? `${req.url.slice(0, MAX_TOOLTIP_URL)}… (${req.url.length} characters)` : req.url;
    const lines = [`#${index} ${url}`];
    lines.push([req.resourceType || req.mimeType || 'Other',
        req.priority ? `${PRIORITY_LABEL[req.priority] ?? req.priority} priority` : '',
        req.initiator ? `initiated by ${req.initiator}` : '',
        req.protocol, typeof req.statusCode === 'number' ? (req.statusCode > 0 ? `status ${req.statusCode}` : 'no response') : req.statusCode,
    ].filter(Boolean).join(' · '));
    lines.push(`Start ${dur(req.start)} · ${req.running ? 'still running at the end of the recording, after' : `end ${dur(endOf(req))} · total`} ${dur(req.duration)}`);
    if (req.phases?.length) {
        const byName = new Map<WaterfallPhaseName, number>();
        for (const p of req.phases) byName.set(p.name, (byName.get(p.name) ?? 0) + (p.end - p.start));
        lines.push([...byName.entries()].map(([name, ms]) => `${PHASE_LABEL[name]} ${dur(ms)}`).join(' · '));
    }
    lines.push(`${fmtBytes(req.transferSize || 0)} transferred · ${fmtBytes(req.resourceSize || 0)} unpacked`);
    const flags = [req.renderBlocking ? 'render-blocking' : '', req.lcp ? 'LCP resource' : '', req.redirect ? 'redirect' : '', req.cache ? `from ${req.cache}` : '',
        req.failed ? `${failureLabel(req)}${req.failReason ? ` (${req.failReason})` : ''}` : '', req.note ?? ''].filter(Boolean);
    if (flags.length) lines.push(flags.join(' · '));
    lines.push(`${req.entity} (${party === 'first' ? '1st' : '3rd'} party)`);
    return lines.join('\n');
}

/** Status of a failed request in words: `canceled` (net::ERR_ABORTED, as DevTools shows it), `blocked`, `failed` for other network errors, else the HTTP status. */
export function failureLabel(req: Pick<WaterfallRequest, 'failed' | 'failReason' | 'statusCode'>): string {
    if (!req.failed) return String(req.statusCode ?? 'failed');
    if (/ERR_ABORTED/i.test(req.failReason ?? '')) return 'canceled';
    return /BLOCKED/i.test(req.failReason ?? '') ? 'blocked' : 'failed';
}

/** Entities by transferred bytes. `busy` is the time with at least one request running: a sum would count parallel requests several times. */
function entitySummary(requests: WaterfallRequest[], partyOf: (r: WaterfallRequest) => 'first' | 'third') {
    const byEntity = new Map<string, { name: string; party: 'first' | 'third'; count: number; bytes: number; busy: number; until: number }>();
    for (const r of [...requests].sort((a, b) => a.start - b.start)) {
        const e = byEntity.get(r.entity) ?? { name: r.entity, party: partyOf(r), count: 0, bytes: 0, busy: 0, until: -Infinity };
        e.count++;
        e.bytes += r.transferSize || 0;
        e.busy += Math.max(endOf(r) - Math.max(r.start, e.until), 0);
        e.until = Math.max(e.until, endOf(r));
        byEntity.set(r.entity, e);
    }
    return [...byEntity.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count);
}
