import { Audit } from 'lighthouse/core/audits/audit.js';
import UrlUtils from 'lighthouse/core/lib/url-utils.js';
import { NetworkRecords } from 'lighthouse/core/computed/network-records.js';
import { EntityClassification } from 'lighthouse/core/computed/entity-classification.js';
import { ProcessedTrace } from 'lighthouse/core/computed/processed-trace.js';
import { ProcessedNavigation } from 'lighthouse/core/computed/processed-navigation.js';
import { MainThreadTasks } from 'lighthouse/core/computed/main-thread-tasks.js';
import * as i18n from 'lighthouse/core/lib/i18n/i18n.js';
import type * as LH from 'lighthouse/types/lh.js';
import { buildWaterfallSVG, failureLabel, type TimingMarker, type WaterfallEntityGroup, type WaterfallRequest } from '../../reporting/waterfall.js';
import { MARKER_COLOR, svgToDataUri } from '../../reporting/charts/svg.js';
import { fmtBytes } from '../../reporting/charts/format.js';
import { cacheSource, isTraceRequest, requestTimingBreakdown, timingHint, traceRequestFlags, type RequestTimingBreakdown } from './network-timing.js';

const UIStrings = {
    title: 'Network Waterfall',
    description: 'Every request of the step from top to bottom in the order they started, and from left to right the time it took. ' +
                 'A long light bar is a slow server, a long dark bar a large or slow download, a long thin line a request that had to wait ' +
                 'in the browser. Bars that start only after another one has ended depend on it: load them earlier or in parallel. ' +
                 'Hover a row for the full URL and exact times.',
    noRequests: 'The page made no network requests in this step.',
};

const str_ = i18n.createIcuMessageFn(import.meta.url, UIStrings);

const SLOWEST_ROWS = 10;

/** Resource type of a request; Lighthouse knows none for a redirect, so it is the type of the request it led to. */
function resourceTypeOf(record: LH.Artifacts.NetworkRequest): string | undefined {
    let last = record;
    while (last.redirectDestination) last = last.redirectDestination;
    return last.resourceType;
}

/**
 * Requests without an end in the DevTools log. Chrome also reports none if the page never read the response, so only those that
 * lack a response or a part of the announced body count as still running. The others end with the last data that arrived.
 */
function isRunning(record: LH.Artifacts.NetworkRequest): boolean {
    if (record.finished) return false;
    if (record.statusCode < 0) return true;
    const header = (name: string) => record.responseHeaders?.find(h => h.name.toLowerCase() === name)?.value;
    return !header('content-encoding') && Number(header('content-length') ?? 0) > record.resourceSize;
}

/** When the last data of each request arrived (ms), by Chrome's request id. */
function lastDataTimes(devtoolsLog: LH.DevtoolsLog): Map<string, number> {
    const times = new Map<string, number>();
    for (const event of devtoolsLog) {
        if (event.method === 'Network.dataReceived') times.set(event.params.requestId, event.params.timestamp * 1000);
    }
    return times;
}

/**
 * DOMContentLoaded and load of the measured page, in ms from the time origin. Lighthouse takes the first events after the origin; on
 * the first load of a flow those can be about:blank's, which is still finishing. The page's own events follow its `CommitLoad`.
 */
function pageEvents(trace: LH.Artifacts.ProcessedTrace): { domContentLoaded?: number; load?: number } {
    const origin = trace.timestamps.timeOrigin;
    const commit = trace.frameEvents.find(e => e.name === 'CommitLoad' && e.ts > origin);
    const timeOf = (name: string) => {
        const event = trace.frameEvents.find(e => e.name === name && e.ts > (commit?.ts ?? origin));
        return event && (event.ts - origin) / 1000;
    };
    return { domContentLoaded: timeOf('domContentLoadedEventEnd'), load: timeOf('loadEventEnd') };
}

class NetworkWaterfall extends Audit {
    static override get meta(): LH.Audit.Meta {
        return {
            id: 'network-waterfall',
            scoreDisplayMode: Audit.SCORING_MODES.INFORMATIVE,
            title: str_(UIStrings.title),
            description: str_(UIStrings.description),
            requiredArtifacts: ['DevtoolsLog', 'URL', 'GatherContext', 'Trace', 'SourceMaps', 'HostDPR'],
        };
    }

    static override async audit(artifacts: LH.Artifacts, context: LH.Audit.Context): Promise<LH.Audit.Product> {
        const devtoolsLog = artifacts.DevtoolsLog;
        // `data:` URLs are part of the page, nothing is requested for them.
        const records = (await NetworkRecords.request(devtoolsLog, context)).filter(r => !r.url.startsWith('data:'));
        if (records.length === 0) {
            return { score: null, notApplicable: true, explanation: str_(UIStrings.noRequests) };
        }
        const entities = await EntityClassification.request({ URL: artifacts.URL, devtoolsLog }, context);

        // Time origin shared with the trace (navigation start / start of the timespan), so requests,
        // metric markers and main-thread tasks line up. Falls back to the first request.
        let originMs = records.reduce((min, r) => Math.min(min, r.rendererStartTime), Infinity);
        let recordingEndMs: number | undefined;
        const markers: TimingMarker[] = [];
        let tasks: Array<{ start: number; duration: number }> | undefined;
        try {
            const processedTrace = await ProcessedTrace.request(artifacts.Trace, context);
            originMs = processedTrace.timestamps.timeOrigin / 1000;
            recordingEndMs = processedTrace.timestamps.traceEnd / 1000;
            const mainThreadTasks = await MainThreadTasks.request(artifacts.Trace, context);
            tasks = mainThreadTasks.filter(t => !t.parent).map(t => ({ start: t.startTime, duration: t.duration }));
            try {
                const { timings: t } = await ProcessedNavigation.request(processedTrace, context);
                if (t.firstContentfulPaint)   markers.push({ t: t.firstContentfulPaint,   label: 'FCP',  color: MARKER_COLOR.FCP });
                if (t.largestContentfulPaint) markers.push({ t: t.largestContentfulPaint, label: 'LCP',  color: MARKER_COLOR.LCP });
                const page = pageEvents(processedTrace);
                if (page.domContentLoaded)    markers.push({ t: page.domContentLoaded,    label: 'DCL',  color: MARKER_COLOR.DCL });
                if (page.load)                markers.push({ t: page.load,                label: 'Load', color: MARKER_COLOR.Load });
            } catch {
                // Timespan: no navigation metrics.
            }
        } catch {
            // No usable trace: request times stay relative to the first request.
        }
        const flags = await traceRequestFlags(artifacts, context);
        const firstParty = entities.firstParty?.name;

        const lastData = lastDataTimes(devtoolsLog);
        const emulatedLatencyMs = context.settings.throttlingMethod === 'devtools' ? context.settings.throttling.requestLatencyMs : 0;

        const rows: Array<{ request: WaterfallRequest; timing: RequestTimingBreakdown; record: LH.Artifacts.NetworkRequest }> = [];
        for (const record of records) {
            const entity = entities.entityByUrl.get(record.url)?.name || 'Unknown';
            const running = isRunning(record);
            const timing = requestTimingBreakdown(record, {
                endTime: running ? recordingEndMs : lastData.get(record.requestId.replace(/(:redirect)+$/, '')),
                emulatedLatencyMs,
                requests: records,
            });
            const start = (timing.phases[0]?.start ?? record.rendererStartTime) - originMs;
            rows.push({
                record,
                timing,
                request: {
                    url:          UrlUtils.elideDataURI(record.url),
                    start,
                    duration:     timing.total,
                    transferSize: record.transferSize ?? 0,
                    resourceSize: record.resourceSize ?? 0,
                    statusCode:   record.statusCode,
                    mimeType:     record.mimeType || '',
                    entity,
                    phases:       timing.phases.map(p => ({ name: p.name, start: p.start - originMs, end: p.end - originMs })),
                    resourceType: resourceTypeOf(record),
                    priority:     record.priority,
                    renderBlocking: [...flags.renderBlocking].some(id => isTraceRequest(record, id)),
                    lcp:          isTraceRequest(record, flags.lcpRequestId),
                    party:        firstParty !== undefined && entity === firstParty ? 'first' : 'third',
                    cache:        cacheSource(record),
                    protocol:     record.protocol || undefined,
                    initiator:    record.initiator?.type,
                    failed:       record.failed || undefined,
                    failReason:   record.failed ? record.localizedFailDescription || undefined : undefined,
                    redirect:     Boolean(record.redirectDestination) || undefined,
                    running:      running || undefined,
                    note:         timing.unfinished && !running ? 'Chrome reported no end, the bar ends with the last data received' : timingHint(timing),
                },
            });
        }

        // Entity groups (by first request) for the "by entity" summary.
        const byEntity = new Map<string, WaterfallRequest[]>();
        for (const { request } of rows) byEntity.set(request.entity, [...(byEntity.get(request.entity) ?? []), request]);
        const requests: WaterfallRequest[] = [];
        const entityGroups: WaterfallEntityGroup[] = [];
        for (const [name, reqs] of [...byEntity.entries()].sort((a, b) => Math.min(...a[1].map(r => r.start)) - Math.min(...b[1].map(r => r.start)))) {
            reqs.sort((a, b) => a.start - b.start);
            entityGroups.push({
                name,
                startIndex: requests.length,
                count: reqs.length,
                totalDuration: reqs.reduce((s, r) => s + r.duration, 0),
                totalTransfer: reqs.reduce((s, r) => s + r.transferSize, 0),
            });
            requests.push(...reqs);
        }

        const isNavigation = artifacts.GatherContext.gatherMode === 'navigation';
        const svg = buildWaterfallSVG(requests, entityGroups, markers, 'Network Waterfall', {
            tasks,
            subtitle: `${requests.length} requests · ${fmtBytes(requests.reduce((s, r) => s + r.transferSize, 0))} transferred · ` +
                `times from ${isNavigation ? 'navigation start' : 'the start of the step'}`,
        });

        const runningRows = rows.filter(({ request }) => request.running);
        const failed = rows.filter(({ request: r }) => r.failed || (typeof r.statusCode === 'number' && r.statusCode >= 400));
        const slowest = rows
            // How long a request that never ended took is unknown: it gets a warning instead.
            .filter(({ request }) => !request.running)
            .sort((a, b) => b.timing.total - a.timing.total)
            .slice(0, SLOWEST_ROWS)
            .map(({ request, timing }) => ({
                url: request.url,
                startTime: request.start,
                total: timing.total,
                beforeSending: timing.noResponse ? undefined : timing.queueing + timing.dns + timing.connect + timing.ssl,
                // Chrome explains neither the time of a request without a response nor what a service worker did.
                waiting: timing.noResponse || timing.serviceWorker ? undefined : timing.waiting,
                download: timing.noResponse ? undefined : timing.download,
                transferSize: request.transferSize,
                notes: [
                    request.renderBlocking ? 'render-blocking' : '',
                    request.lcp ? 'LCP resource' : '',
                    request.redirect ? 'redirect' : '',
                    request.cache ? `from ${request.cache}` : '',
                    request.failed ? `${failureLabel(request)}: ${request.failReason || 'network error'}`
                        : typeof request.statusCode === 'number' && request.statusCode >= 400 ? `HTTP ${request.statusCode}` : '',
                    timingHint(timing),
                ].filter(Boolean).join(' · '),
            }));

        return {
            score: 1,
            displayValue: [
                `${requests.length} request${requests.length === 1 ? '' : 's'}`,
                fmtBytes(requests.reduce((s, r) => s + r.transferSize, 0)),
                failed.length ? `${failed.length} failed or canceled` : '',
            ].filter(Boolean).join(' · '),
            warnings: runningRows.length ? [
                `Still running when the recording ended: ${runningRows.slice(0, 3)
                    .map(({ request, timing }) => `${request.url.slice(0, 120)} (after ${(timing.total / 1000).toFixed(1)} s)`).join(', ')}` +
                    `${runningRows.length > 3 ? ` and ${runningRows.length - 3} more` : ''}`,
            ] : undefined,
            details: Audit.makeListDetails([
                Audit.makeListDetailSectionItem(
                    Audit.makeTableDetails([{ key: 'chart', valueType: 'thumbnail', label: '' }], [{ chart: svgToDataUri(svg) }]),
                    'Request waterfall',
                ),
                ...(slowest.length ? [Audit.makeListDetailSectionItem(Audit.makeTableDetails([
                    { key: 'url', valueType: 'url', label: 'URL' },
                    { key: 'startTime', valueType: 'ms', granularity: 1, label: 'Start' },
                    { key: 'total', valueType: 'ms', granularity: 1, label: 'Duration' },
                    { key: 'beforeSending', valueType: 'ms', granularity: 1, label: 'Queue + connect' },
                    { key: 'waiting', valueType: 'ms', granularity: 1, label: 'Server (TTFB)' },
                    { key: 'download', valueType: 'ms', granularity: 1, label: 'Download' },
                    { key: 'transferSize', valueType: 'bytes', displayUnit: 'kb', granularity: 0.1, label: 'Transfer' },
                    { key: 'notes', valueType: 'text', label: 'Notes' },
                ], slowest), slowest.length > 1 ? `The ${slowest.length} slowest requests: where the time went` : 'Where the time went')] : []),
            ]),
        };
    }
}

export default NetworkWaterfall;
