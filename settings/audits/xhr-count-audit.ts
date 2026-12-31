import { Audit } from 'lighthouse/core/audits/audit.js';
import { NetworkRecords } from 'lighthouse/core/computed/network-records.js';
import { EntityClassification } from 'lighthouse/core/computed/entity-classification.js';
import * as i18n from 'lighthouse/core/lib/i18n/i18n.js';
import type * as LH from 'lighthouse/types/lh.js';
import { isXHRRequest, type ClassifiableRequest } from '../network-filters.js';
import { groupRepeatedCalls, toApiCalls, type ApiCall, type CallFrame, type CallGroup } from './repeated-calls.js';

const UIStrings = {
    title: 'XHR Request Count',
    failureTitle: 'Too many XHR requests',
    description: 'Number of API calls (XHR / fetch) in the step. Up to 5 calls score 100; the sixth already lowers the score to 85, and 15 calls score 50. ' +
        'Start with the "Repeated call" rows: the server answered the same request more than once, so share one response ' +
        'between the components that need it, or cache it. Then look for endpoints with many calls that one call could replace.',
};

const str_ = i18n.createIcuMessageFn(import.meta.url, UIStrings);

const REPEATS_TITLE = 'Same call made more than once';
const REPEATS_DESCRIPTION = 'Same method, URL, body and headers. A "Repeated call" has no visible reason; the other rows name the reason.';
const ENDPOINTS_TITLE = 'All API calls by endpoint';

class XHRCountAudit extends Audit {
    static override get meta(): LH.Audit.Meta {
        return {
            id: 'xhr-count-audit',
            scoreDisplayMode: Audit.SCORING_MODES.NUMERIC,
            title: str_(UIStrings.title),
            failureTitle: str_(UIStrings.failureTitle),
            description: str_(UIStrings.description),
            requiredArtifacts: ['DevtoolsLog', 'URL'],
        };
    }

    static override get defaultOptions(): LH.Audit.ScoreOptions {
        return {
            // Up to p10 calls score 1 (see calculateScore), the curve starts after it: 6 calls score 0.85
            p10: 5,
            median: 15,
        };
    }

    /** Whether a network record is an XHR/Fetch API call (see {@link isXHRRequest}). */
    static isXHRRequest(record: ClassifiableRequest): boolean {
        return isXHRRequest(record);
    }

    static override async audit(artifacts: LH.Artifacts, context: LH.Audit.Context): Promise<LH.Audit.Product> {
        const devtoolsLog = artifacts.DevtoolsLog;
        const records = await NetworkRecords.request(devtoolsLog, context);
        const calls = toApiCalls(records.filter(record => XHRCountAudit.isXHRRequest(record)), devtoolsLog);
        const count = calls.length;

        if (!count) {
            // The value is still reported: 0 is true, and the time series of the step goes on.
            return { score: null, notApplicable: true, numericValue: 0, numericUnit: 'unitless', explanation: 'No API calls in this step.' };
        }

        const entities = await EntityClassification.request({ URL: artifacts.URL, devtoolsLog }, context);
        const isThirdParty = (url: string) => {
            const entity = entities.entityByUrl.get(url);
            return !!entity && !!entities.firstParty && entity !== entities.firstParty;
        };
        const pageOrigin = originOf(artifacts.URL.finalDisplayedUrl);
        const startedBy = starterNames(calls);
        const repeated = groupRepeatedCalls(calls);

        const repeats = repeated.reduce((sum, group) => sum + group.repeats, 0);
        const failed = calls.filter(call => call.failed).length;
        const displayValue = [
            `${count} API ${count === 1 ? 'call' : 'calls'}`,
            ...(repeats ? [`${repeats} repeated`] : []),
            ...(failed ? [`${failed} failed`] : []),
        ].join(' · ');

        return {
            score: XHRCountAudit.calculateScore(context.options as LH.Audit.ScoreOptions, count),
            numericValue: count,
            numericUnit: 'unitless',
            displayValue,
            details: Audit.makeListDetails([
                ...(repeated.length ? [Audit.makeListDetailSectionItem(repeatsTable(repeated, pageOrigin, startedBy), REPEATS_TITLE, REPEATS_DESCRIPTION)] : []),
                Audit.makeListDetailSectionItem(endpointsTable(calls, pageOrigin, startedBy, isThirdParty), ENDPOINTS_TITLE),
            ]),
        };
    }

    static calculateScore(options: LH.Audit.ScoreOptions, xhrCount: number): number {
        // Inverse log-normal scoring - fewer requests = better score
        if (xhrCount <= options.p10) {
            return 1; // Perfect score for low XHR count
        }

        // Use inverse scoring where higher count = lower score
        const score = Audit.computeLogNormalScore(
            {
                p10: options.p10,
                median: options.median,
            },
            xhrCount
        );

        return Math.max(0, Math.min(1, score));
    }
}

/**
 * One row per request that was made more than once. The issue report reads `category`, `name` ("METHOD url")
 * and `count` of the "Repeated call" rows.
 */
function repeatsTable(groups: CallGroup[], pageOrigin: string, startedBy: (calls: ApiCall[]) => string): LH.Audit.Details.Table {
    const headings: LH.Audit.Details.TableColumnHeading[] = [
        { key: 'category', valueType: 'text', label: 'What happened' },
        { key: 'call', valueType: 'text', label: 'Call' },
        { key: 'count', valueType: 'numeric', granularity: 1, label: 'Calls' },
        { key: 'status', valueType: 'text', label: 'Status' },
        { key: 'slowest', valueType: 'ms', granularity: 1, label: 'Slowest' },
        { key: 'transferSize', valueType: 'bytes', displayUnit: 'kb', granularity: 0.1, label: 'Transfer' },
        { key: 'startedBy', valueType: 'text', label: 'Started by' },
    ];
    return Audit.makeTableDetails(headings, groups.map(({ reason, calls }) => ({
        category: reason,
        name: `${calls[0].method} ${calls[0].url}`,
        call: callLabel(calls[0], pathAndQuery(calls[0].url), pageOrigin),
        count: calls.length,
        ...costOf(calls),
        startedBy: startedBy(calls),
    })));
}

function endpointsTable(calls: ApiCall[], pageOrigin: string, startedBy: (calls: ApiCall[]) => string,
    isThirdParty: (url: string) => boolean): LH.Audit.Details.Table {
    const byEndpoint = new Map<string, ApiCall[]>();
    for (const call of calls) {
        const key = endpointOf(call);
        const same = byEndpoint.get(key);
        if (same) same.push(call);
        else byEndpoint.set(key, [call]);
    }
    const headings: LH.Audit.Details.TableColumnHeading[] = [
        { key: 'endpoint', valueType: 'text', label: 'Endpoint' },
        { key: 'count', valueType: 'numeric', granularity: 1, label: 'Calls' },
        { key: 'status', valueType: 'text', label: 'Status' },
        { key: 'slowest', valueType: 'ms', granularity: 1, label: 'Slowest' },
        { key: 'transferSize', valueType: 'bytes', displayUnit: 'kb', granularity: 0.1, label: 'Transfer' },
        { key: 'party', valueType: 'text', label: 'Party' },
        { key: 'startedBy', valueType: 'text', label: 'Started by' },
    ];
    const items = [...byEndpoint.values()].map(same => {
        const paths = new Set(same.map(call => pathOf(call.url)));
        const path = pathOf(same[0].url);
        return {
            endpoint: callLabel(same[0], paths.size > 1 ? withoutIds(path) : path, pageOrigin),
            count: same.length,
            ...costOf(same),
            party: isThirdParty(same[0].url) ? '3rd party' : '1st party',
            startedBy: startedBy(same),
        };
    });
    items.sort((a, b) => b.count - a.count || (b.slowest ?? 0) - (a.slowest ?? 0));
    return Audit.makeTableDetails(headings, items);
}

/** Statuses with their number, the longest finished call and the bytes of all calls. Durations of parallel calls don't add up. */
function costOf(calls: ApiCall[]): { status: string; slowest: number | undefined; transferSize: number } {
    const statuses = new Map<string, number>();
    for (const call of calls) statuses.set(call.status, (statuses.get(call.status) ?? 0) + 1);
    const durations = calls.flatMap(call => (call.end === undefined ? [] : [call.end - call.start]));
    return {
        status: [...statuses].map(([status, n]) => (n > 1 ? `${status} ×${n}` : status)).join(', '),
        slowest: durations.length ? Math.round(Math.max(...durations)) : undefined,
        transferSize: calls.reduce((sum, call) => sum + call.transferSize, 0),
    };
}

/** Calls with one method, path (ids aside) and GraphQL operation; the query string isn't part of it. */
function endpointOf(call: ApiCall): string {
    return `${call.method} ${originOf(call.url)}${withoutIds(pathOf(call.url))} ${call.operation ?? ''}`;
}

/** "GET /api/items", with the host if it isn't the page's own, and the GraphQL operation. */
function callLabel(call: ApiCall, path: string, pageOrigin: string): string {
    const origin = originOf(call.url);
    const host = origin === pageOrigin ? '' : hostOf(call.url);
    return `${call.method} ${shorten(host + path)}${call.operation ? ` (${call.operation})` : ''}`;
}

function shorten(text: string): string {
    return text.length > 110 ? `${text.slice(0, 75)}…${text.slice(-30)}` : text;
}

/** `/items/42/notes` → `/items/{id}/notes` (numbers, UUIDs and long hexadecimal ids). */
function withoutIds(path: string): string {
    return path.replace(/\/(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,})(?=\/|$)/gi, '/{id}');
}

function pathOf(url: string): string {
    return URL.canParse(url) ? new URL(url).pathname : url;
}

function pathAndQuery(url: string): string {
    return URL.canParse(url) ? new URL(url).pathname + new URL(url).search : url;
}

function originOf(url: string): string {
    return URL.canParse(url) ? new URL(url).origin : '';
}

function hostOf(url: string): string {
    return URL.canParse(url) ? new URL(url).host : '';
}

/**
 * Names the places that started calls. Most apps call their API through a shared helper, which says nothing about
 * who needs the data: so the line that leads to the fewest endpoints is named, the innermost of several.
 */
function starterNames(calls: ApiCall[]): (calls: ApiCall[]) => string {
    const endpointsByFrame = new Map<string, Set<string>>();
    const endpoints = new Set(calls.map(endpointOf));
    for (const call of calls) {
        for (const frame of call.frames) {
            const id = frameId(frame);
            endpointsByFrame.set(id, (endpointsByFrame.get(id) ?? new Set()).add(endpointOf(call)));
        }
    }
    const reach = (frame: CallFrame) => endpointsByFrame.get(frameId(frame))!.size;

    const nameOf = ({ frames }: ApiCall): string | undefined => {
        if (!frames.length) return undefined;
        const least = Math.min(...frames.map(reach));
        const frame = frames.find(f => reach(f) === least)!;
        // Every line leads to all endpoints (e.g. there is only one): the innermost may be the helper, so name its caller too.
        const caller = least === endpoints.size ? frames[1] : undefined;
        if (caller) return `${label(caller)} → ${frame.name || '(anonymous)'}`;
        return label(frame);
    };
    return some => {
        const names = [...new Set(some.map(nameOf).filter(name => name !== undefined))];
        return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3} more` : names.join(', ');
    };
}

function frameId(frame: CallFrame): string {
    return `${frame.url}:${frame.line}:${frame.column}`;
}

function label(frame: CallFrame): string {
    const place = `${fileName(frame.url)}:${frame.line}:${frame.column}`;
    return frame.name ? `${frame.name} (${place})` : place;
}

/** The file of a script URL; with its folder if the name alone says little (`gtag/js`). */
function fileName(url: string): string {
    const parts = pathOf(url).split('/').filter(Boolean);
    const last = parts.pop();
    const name = last === undefined ? hostOf(url) : last.includes('.') || !parts.length ? last : `${parts.pop()}/${last}`;
    return name.length > 40 ? `${name.slice(0, 25)}…${name.slice(-12)}` : name;
}

export default XHRCountAudit;
