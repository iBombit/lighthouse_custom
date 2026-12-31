import { Audit } from 'lighthouse/core/audits/audit.js';
import { JSBundles } from 'lighthouse/core/computed/js-bundles.js';
import type * as LH from 'lighthouse/types/lh.js';
import { buildBarChart } from '../../reporting/charts/barChart.js';
import { fmtMs } from '../../reporting/charts/format.js';
import { PARTY_COLOR, svgToDataUri } from '../../reporting/charts/svg.js';
import { functionHotspots, mainThreadProfiles, type FunctionHotspot, type ProfileCallFrame } from './cpu-profile-analysis.js';
import { DEEP_DIVE_ARTIFACTS, loadDeepDiveContext } from './deep-dive-context.js';
import { LONG_TASK_MS, shortScriptName } from './main-thread-analysis.js';
import { originalFunction } from './original-source.js';

const PARTY_LABEL = { first: '1st party', third: '3rd party', other: 'Browser / unattributed' } as const;

/** Formats a zero-based `line:column` as the one-based position editors and DevTools show. */
const position = (line: number, column: number) => (line >= 0 ? `${line + 1}:${column + 1}` : '');

/** Callers and browser functions shown per function. */
const MAX_CALLERS = 3;
const MAX_BROWSER_CALLS = 3;
/** Functions listed at most; after the first `ALWAYS_SHOWN` only those with a relevant share of the time. */
const MAX_FUNCTIONS = 25;
const ALWAYS_SHOWN = 10;
const RELEVANT_SHARE = 0.02;
/** Below this self time (ms) a function isn't worth optimizing. */
const HOT_MS = 5;

/**
 * JavaScript functions with the most self time inside long tasks ("Bottom-Up" view), from the V8 CPU
 * samples that `--jsProfiling=true` adds to the trace. Not applicable without samples.
 */
class JsHotspots extends Audit {
    static override get meta(): LH.Audit.Meta {
        return {
            id: 'js-hotspots',
            title: 'JavaScript hot spots in long tasks',
            description: 'The JavaScript functions that kept the main thread busy during long tasks, from the V8 CPU ' +
                'profile — like the Bottom-Up tab of the DevTools Performance panel. "Self time" is time spent in the ' +
                'function itself and in the browser functions it called; "total time" includes the other functions it called. ' +
                'Minified functions are shown with their original name and file if the page has source maps. Requires `--jsProfiling=true` ' +
                '(JavaScript sampling adds overhead, so compare metrics only between runs with the same setting). ' +
                '[Find slow functions with the Bottom-Up tab](https://developer.chrome.com/docs/devtools/performance/reference#bottom-up).',
            scoreDisplayMode: Audit.SCORING_MODES.INFORMATIVE,
            supportedModes: ['navigation', 'timespan'],
            requiredArtifacts: [...DEEP_DIVE_ARTIFACTS, 'Scripts'],
        };
    }

    static override async audit(artifacts: LH.Artifacts, context: LH.Audit.Context): Promise<LH.Audit.Product> {
        if (!artifacts.Trace.traceEvents.some(e => e.name === 'Profile')) {
            return {
                score: null,
                notApplicable: true,
                explanation: 'No JavaScript samples in the trace. Run with --jsProfiling=true to see the slowest functions.',
            };
        }

        const dd = await loadDeepDiveContext(artifacts, context);
        const profiles = mainThreadProfiles(artifacts.Trace.traceEvents, dd.processedTrace.mainThreadEvents);
        const longTaskRanges = dd.topLevel
            .filter(t => t.duration > LONG_TASK_MS)
            .map((t): [number, number] => [t.startTime, t.endTime])
            .sort((a, b) => a[0] - b[0]);
        const hotspots = functionHotspots(profiles, dd.processedTrace.timestamps.timeOrigin, longTaskRanges)
            .filter(h => h.selfInLongTasks >= 0.5 || h.selfTime >= 1);
        const inLongTasks = hotspots.filter(h => h.selfInLongTasks >= 0.5);
        const metric = inLongTasks.length ? 'selfInLongTasks' : 'selfTime';
        const candidates = inLongTasks.length ? inLongTasks : hotspots;
        const totalMs = candidates.reduce((sum, h) => sum + h[metric], 0);
        const shown = candidates.slice(0, MAX_FUNCTIONS).filter((h, i) => i < ALWAYS_SHOWN || h[metric] >= totalMs * RELEVANT_SHARE);
        const partyOf = (url: string) => (url ? dd.partyOf(url) : 'other');

        // Source maps are a bonus: a broken one must not cost the audit.
        const bundles = new Map((await JSBundles.request(artifacts, context).catch(() => [])).map(b => [b.script.url, b]));
        const originalOf = (frame: ProfileCallFrame) => {
            try {
                return originalFunction(bundles.get(frame.url ?? ''), frame);
            } catch {
                return undefined;
            }
        };
        /** Where to look: the original file if there is a source map, otherwise the script. */
        const placeOf = (frame: ProfileCallFrame) => {
            const original = originalOf(frame);
            if (original) return `${original.file}:${original.line + 1}`;
            return frame.url ? `${shortScriptName(frame.url)}:${position(frame.lineNumber ?? -1, frame.columnNumber ?? -1)}` : '';
        };
        // Callers a developer of the page can change: its own code, without libraries if source maps tell them apart.
        const ownCallers = (h: FunctionHotspot) => h.calledFrom
            .filter(f => partyOf(f.url ?? '') === 'first' && !/(^|\/)node_modules\//.test(originalOf(f)?.file ?? ''))
            .map(f => {
                const name = originalOf(f)?.name ?? f.functionName;
                const place = placeOf(f).replace(/ \([^)]*\)/, ''); // without the host
                return !f.functionName ? `a function at ${place}` : name.length <= 3 ? `${name} (${place})` : name; // `t` alone can't be found
            });
        const functions = shown.map(h => {
            const original = originalOf(h);
            return {
                ...h,
                name: original?.name ?? h.functionName,
                place: placeOf(h),
                original,
                notes: hotspotNotes(h, metric, ownCallers(h)),
            };
        });

        const chart = buildBarChart({
            title: inLongTasks.length ? 'JavaScript functions with the most self time in long tasks' : 'JavaScript functions with the most self time',
            subtitle: inLongTasks.length
                ? `${longTaskRanges.length} long tasks · ${fmtMs(inLongTasks.reduce((s, h) => s + h.selfInLongTasks, 0))} of JavaScript self time sampled inside them`
                : 'No JavaScript ran inside long tasks in this step; showing the busiest functions overall',
            rows: functions.slice(0, 15).map(h => ({
                label: h.name,
                sublabel: h.place || 'native / browser',
                tooltip: [
                    `${h.name} ${h.place}`,
                    ...(h.original ? [`in the script: ${h.functionName} ${h.url}:${position(h.lineNumber, h.columnNumber)}`] : []),
                    `self in long tasks ${fmtMs(h.selfInLongTasks)} · total in long tasks ${fmtMs(h.totalInLongTasks)} · self overall ${fmtMs(h.selfTime)}`,
                    ...h.notes,
                ].join('\n'),
                value: h[metric],
                color: PARTY_COLOR[partyOf(h.url)],
                valueLabel: fmtMs(h[metric]),
            })),
            legend: [{ label: '1st party', fill: PARTY_COLOR.first }, { label: '3rd party', fill: PARTY_COLOR.third }, { label: 'Browser / unattributed', fill: PARTY_COLOR.other }],
            emptyText: 'No JavaScript samples on the main thread in this step.',
        });

        const top = functions[0];
        return {
            score: 1,
            displayValue: !top ? 'No JavaScript ran in this step'
                : top[metric] < HOT_MS ? `No hot spots: every function took less than ${HOT_MS} ms`
                : `Top: ${top.name} (${fmtMs(top[metric])} self time${inLongTasks.length ? ' in long tasks' : ''})`,
            details: Audit.makeListDetails([
                Audit.makeListDetailSectionItem(
                    Audit.makeTableDetails([{ key: 'chart', valueType: 'thumbnail', label: '' }], [{ chart: svgToDataUri(chart) }]),
                    'Hot spots', 'Hover the chart for details; "Open full size" opens it in a new tab.'),
                Audit.makeListDetailSectionItem(Audit.makeTableDetails([
                    { key: 'functionName', valueType: 'code', label: 'Function' },
                    { key: 'location', valueType: 'source-location', label: 'Location', subItemsHeading: { key: 'note', valueType: 'text' } },
                    { key: 'party', valueType: 'text', label: 'Party' },
                    { key: 'selfInLongTasks', valueType: 'ms', granularity: 0.1, label: 'Self time in long tasks' },
                    { key: 'totalInLongTasks', valueType: 'ms', granularity: 0.1, label: 'Total time in long tasks' },
                    { key: 'selfTime', valueType: 'ms', granularity: 0.1, label: 'Self time (whole step)' },
                ], functions.map(h => ({
                    functionName: h.name,
                    // The report prints lines one-based, but columns as they are.
                    location: h.url ? {
                        ...Audit.makeSourceLocation(h.url, h.lineNumber, h.columnNumber + 1),
                        ...(h.original ? { original: { file: h.original.file, line: h.original.line, column: h.original.column + 1 } } : {}),
                    } : '(browser)',
                    subItems: { type: 'subitems' as const, items: h.notes.map(note => ({ note })) },
                    // For the issues for developers (reporting/frontendIssues.ts)
                    url: h.url,
                    position: position(h.lineNumber, h.columnNumber),
                    source: h.original ? h.place : '',
                    party: PARTY_LABEL[partyOf(h.url)],
                    selfInLongTasks: h.selfInLongTasks,
                    totalInLongTasks: h.totalInLongTasks,
                    selfTime: h.selfTime,
                }))), 'Functions', 'Bottom-Up by function. Hover a location for its place in the script; positions are 1-based, as in DevTools Sources.'),
            ]),
        };
    }
}

/** What a developer needs besides the time: who calls the function, and which browser functions it waits for. */
function hotspotNotes(h: FunctionHotspot, metric: 'selfInLongTasks' | 'selfTime', callers: string[]): string[] {
    const browser = h.browserCalls.filter(c => c.ms >= 1 && c.ms >= h[metric] * 0.1).slice(0, MAX_BROWSER_CALLS);
    return [
        ...(callers.length ? [`called from ${callers.length > MAX_CALLERS ? '… → ' : ''}${callers.slice(-MAX_CALLERS).join(' → ')}`] : []),
        ...(browser.length ? [`${browser.map(c => `${fmtMs(c.ms)} in ${c.name}`).join(', ')}`] : []),
    ];
}

export default JsHotspots;
