import { Audit } from 'lighthouse/core/audits/audit.js';
import UrlUtils from 'lighthouse/core/lib/url-utils.js';
import { EntityClassification } from 'lighthouse/core/computed/entity-classification.js';
import { NetworkRecords } from 'lighthouse/core/computed/network-records.js';
import { ProcessedTrace } from 'lighthouse/core/computed/processed-trace.js';
import type * as LH from 'lighthouse/types/lh.js';
import NetworkRequests from './network-requests.js';
import {
    diagnose, explainParts, fmtDuration, longestRequestsChart, requestDuration, requestParts, shortUrl, statusText, type RequestRecord,
} from './longest-request-analysis.js';
import * as params from '../testParams.js';

const CHART_ROWS = 5;
const MAX_WARNINGS = 3;

class LongestFirstPartyRequest extends NetworkRequests {
    static override get meta(): LH.Audit.Meta {
        return {
            id: 'longest-first-party-request',
            scoreDisplayMode: NetworkRequests.meta.scoreDisplayMode,
            title: 'Longest First-Party Network Request',
            description: 'The request to the site\'s own servers that took longest, from its start in the network until the ' +
                'last byte. First party is every address on the domain of the page, subdomains included, plus other domains that ' +
                'Lighthouse knows to belong to the same company. Up to 2 s scores 0.9 or better, 4 s scores 0.5. ' +
                'If it is slow, start with the largest part of its time below: the table says what caused it and who can change it. ' +
                'Answers from the browser cache, beacons, event streams and unfinished requests don\'t count.',
            requiredArtifacts: ['DevtoolsLog', 'URL', 'GatherContext', 'Trace'],
        };
    }

    static override async audit(artifacts: LH.Artifacts, context: LH.Audit.Context): Promise<LH.Audit.Product> {
        const records = await NetworkRecords.request(artifacts.DevtoolsLog, context);
        if (records.length === 0) return notApplicable('No network requests in this step.');

        // First party = the entity of the step's page (Lighthouse's classification, which also knows that e.g.
        // google.com and gstatic.com belong together); the --url root domain is the fallback.
        const entities = await EntityClassification.request({ URL: artifacts.URL, devtoolsLog: artifacts.DevtoolsLog }, context);
        const firstParty = entities.firstParty;
        const configuredUrl = params.url;
        const site = firstParty?.name ?? (configuredUrl ? new URL(configuredUrl).hostname : 'the site');
        const own = records.filter(record => {
            if (!/^https?:/i.test(record.url)) return false;
            if (firstParty) return entities.entityByUrl.get(record.url)?.name === firstParty.name;
            return configuredUrl ? UrlUtils.rootDomainsMatch(record.url, configuredUrl) : false;
        });
        if (own.length === 0) return notApplicable(`No requests to ${site} in this step.`);

        const { originMs, endMs } = await stepTimes(artifacts, context, records);
        const warnings = [...otherSiteWarnings(artifacts, records, entities, site), ...leftOutWarnings(own, endMs)];
        const candidates = own.filter(canWin).sort((a, b) => a.networkRequestTime - b.networkRequestTime);
        // Whole milliseconds, the first one on ties.
        const longest = [...candidates].sort((a, b) => Math.round(requestDuration(b)) - Math.round(requestDuration(a)));
        const record = longest[0];
        if (!record) {
            const cached = own.filter(isFromCache).length;
            return {
                ...notApplicable(cached === own.length
                    ? `No request went to ${site} in this step: ${cached === 1 ? 'the only one was' : `all ${cached} were`} answered by the browser cache.`
                    : `No request to ${site} was completed in this step.`),
                warnings,
            };
        }

        const duration = Math.round(requestDuration(record));
        const score = Audit.computeLogNormalScore({ p10: context.options.p10, median: context.options.median }, duration);
        const parts = requestParts(record);
        const throttling = context.settings?.throttlingMethod === 'devtools' ? context.settings.throttling : undefined;
        const limits = { latencyMs: throttling?.requestLatencyMs ?? 0, throughputKbps: throttling?.downloadThroughputKbps ?? 0 };
        const diagnosis = diagnose(record, records);
        const queued = Math.round(record.networkRequestTime - record.rendererStartTime);

        const sections = [
            Audit.makeListDetailSectionItem(Audit.makeTableDetails([
                { key: 'url', valueType: 'url', label: 'URL' },
                { key: 'networkRequestTime', valueType: 'ms', granularity: 1, label: 'Start' },
                { key: 'duration', valueType: 'ms', granularity: 1, label: 'Duration' },
                { key: 'transferSize', valueType: 'bytes', displayUnit: 'kb', granularity: 0.1, label: 'Transfer' },
                { key: 'status', valueType: 'text', label: 'Status' },
                { key: 'diagnosis', valueType: 'text', label: 'Where the time went' },
            ], [{
                url: UrlUtils.elideDataURI(record.url),
                networkRequestTime: Math.max(Math.round(record.networkRequestTime - originMs), 0),
                duration,
                transferSize: record.transferSize,
                status: statusText(record),
                diagnosis,
                // Not shown here, read by the frontend issues.
                statusCode: record.statusCode,
                setupTime: parts.stalled + parts.connect,
                serverTime: parts.server,
                downloadTime: parts.download,
            }]), `Longest of ${candidates.length} request${candidates.length === 1 ? '' : 's'} to ${siteLabel(firstParty, site)}`),
            Audit.makeListDetailSectionItem(Audit.makeTableDetails([
                { key: 'phase', valueType: 'text', label: 'Part' },
                { key: 'ms', valueType: 'ms', granularity: 1, label: 'Time' },
                { key: 'reason', valueType: 'text', label: 'What happened' },
                { key: 'action', valueType: 'text', label: 'Who can act' },
            ], explainParts(record, records, limits).map(({ phase, ms, reason, action }) => ({ phase, ms, reason, action }))),
            `How the ${fmtDuration(duration)} add up${queued >= 50 ? ` (the page had it queued for ${fmtDuration(queued)} before that, not included)` : ''}`),
        ];
        if (longest.length > 1) {
            const chart = longestRequestsChart(longest.slice(0, CHART_ROWS), originMs, artifacts.GatherContext.gatherMode === 'navigation');
            sections.push(Audit.makeListDetailSectionItem(Audit.makeTableDetails([{ key: 'chart', valueType: 'thumbnail', label: '' }], [{ chart }]), 'Compared with the next longest'));
        }

        return {
            score,
            numericValue: duration,
            numericUnit: 'millisecond',
            displayValue: `${fmtDuration(duration)} · ${diagnosis}`,
            warnings,
            details: Audit.makeListDetails(sections),
        };
    }
}

/** A step without anything to measure neither raises nor lowers the score. */
function notApplicable(explanation: string): LH.Audit.Product {
    return { score: null, notApplicable: true, explanation };
}

function isFromCache(record: RequestRecord): boolean {
    return Boolean(record.fromMemoryCache || record.fromDiskCache || record.fromPrefetchCache);
}

/** Streams stay open on purpose, whether they are read with EventSource or fetch(). */
function isEventStream(record: RequestRecord): boolean {
    return record.resourceType === 'EventSource' || record.mimeType === 'text/event-stream';
}

function canWin(record: RequestRecord): boolean {
    return record.finished && !isFromCache(record) && !isEventStream(record) && record.resourceType !== 'Ping' &&
        record.networkRequestTime > 0 && requestDuration(record) >= 0;
}

/** Start and end of the step on the clock of the network records; without a usable trace, of its requests. */
async function stepTimes(artifacts: LH.Artifacts, context: LH.Audit.Context, records: RequestRecord[]): Promise<{ originMs: number; endMs: number }> {
    const lastRequest = records.reduce((max, r) => Math.max(max, r.networkEndTime, r.networkRequestTime), 0);
    try {
        const { timestamps } = await ProcessedTrace.request(artifacts.Trace, context);
        return { originMs: timestamps.timeOrigin / 1000, endMs: Math.max(timestamps.traceEnd / 1000, lastRequest) };
    } catch {
        return { originMs: records.reduce((min, r) => Math.min(min, r.rendererStartTime), Infinity), endMs: lastRequest };
    }
}

/**
 * Names the requests without an end: they can be the real problem, but have no duration. Chrome doesn't report when a
 * page cancels a `fetch()` that has no response yet, so such a request looks like one that is still running.
 */
function leftOutWarnings(own: RequestRecord[], endMs: number): string[] {
    const open = own.filter(r => !r.finished && r.networkRequestTime > 0 && r.resourceType !== 'Ping');
    const warnings = open.slice(0, MAX_WARNINGS).map(r => {
        const age = fmtDuration(endMs - r.networkRequestTime);
        return isEventStream(r)
            ? `Not counted: the event stream ${shortUrl(r.url, 80)} was open for ${age} when the step ended.`
            : `Not counted: ${shortUrl(r.url, 80)} started ${age} before the step ended and has no recorded end: it was still running, or the page canceled it.`;
    });
    if (open.length > MAX_WARNINGS) warnings.push(`Not counted: ${open.length - MAX_WARNINGS} more unfinished requests.`);
    return warnings;
}

/** Says when the page moved between two sites, because only one of them is the first party of the step. */
function otherSiteWarnings(artifacts: LH.Artifacts, records: RequestRecord[], entities: LH.Artifacts.EntityClassification, site: string): string[] {
    const isOther = (url: string) => /^https?:/i.test(url) && !UrlUtils.rootDomainsMatch(url, artifacts.URL.finalDisplayedUrl) && !entities.isFirstParty(url);
    const { requestedUrl } = artifacts.URL;
    if (requestedUrl) {
        const hop = records.find(r => r.url === requestedUrl && r.redirectDestination);
        return hop && isOther(hop.url)
            ? [`The page was opened through a redirect from ${new URL(hop.url).hostname}, which took ${fmtDuration(requestDuration(hop))} and counts as another site.`] : [];
    }
    // An interaction that opened a page of another site: requests of the page before it have its address as document.
    const opened = records.find(r => r.resourceType === 'Document' && entities.isFirstParty(r.url));
    const before = opened && records.find(r => r.frameId === opened.frameId && r.resourceType !== 'Document' && isOther(r.documentURL));
    return before ? [`This step went from ${new URL(before.documentURL).hostname} to ${site}. Only ${site}, where it ended, counts as first party.`] : [];
}

function siteLabel(entity: LH.Artifacts.Entity | undefined, site: string): string {
    if (entity && !entity.isUnrecognized) return `${site} (first party: all its domains known to Lighthouse)`;
    return `${site} (first party, with its subdomains)`;
}

export default LongestFirstPartyRequest;
