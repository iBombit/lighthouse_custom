import { Audit } from 'lighthouse/core/audits/audit.js';
import type { TaskGroupIds } from 'lighthouse/core/lib/tracehouse/task-groups.js';
import type * as LH from 'lighthouse/types/lh.js';
import { ACTIVITY_CLASSES, buildActivityChart, spacedMs } from '../../reporting/charts/activityChart.js';
import { TASK_GROUP_STYLE, svgToDataUri } from '../../reporting/charts/svg.js';
import { DEEP_DIVE_ARTIFACTS, loadDeepDiveContext } from './deep-dive-context.js';
import {
    LONG_TASK_MS, TEST_CODE, activityBins, activityTotals, busyOutside, isTestCode, scriptBins, shortScriptName, sortedEntries, summarizeTask,
    type AnalysisTask,
} from './main-thread-analysis.js';

const PARTY_LABEL = { first: '1st party', third: '3rd party', other: 'Browser' } as const;
const SCRIPTING = ACTIVITY_CLASSES[0].groups;
/** Lighthouse's names for work that belongs to no script. */
const NO_SCRIPT_NAMES = new Set(['Browser', 'Browser GC', 'Unattributable']);
const NO_SCRIPT = 'Browser work without a known script';
const COLUMNS = 120;
const MAX_SCRIPTS = 15;
const MAX_LANES = 5;

type ScriptTime = Partial<Record<TaskGroupIds, number>> & { total: number };

/**
 * End of the chart. The deep-dive timeline ends shortly after the page became interactive; a page that keeps the
 * thread busy after that (e.g. an animation in small tasks) would look idle, so its whole recording is shown.
 */
export function chartEnd(topLevel: AnalysisTask[], timelineEnd: number, traceEnd: number): number {
    const busy = topLevel.reduce((sum, t) => sum + t.duration, 0);
    return busyOutside(topLevel, timelineEnd).after > busy * 0.1 ? Math.max(timelineEnd, traceEnd) : timelineEnd;
}

/** Says how much of the busy time the chart over `[0, endMs]` leaves out, if any. */
export function outsideNote(topLevel: AnalysisTask[], endMs: number): string | undefined {
    const { before, after } = busyOutside(topLevel, endMs);
    const parts = [
        before >= 0.5 ? `${spacedMs(before)} before 0` : '',
        after >= 0.5 ? `${spacedMs(after)} after ${spacedMs(endMs)}` : '',
    ].filter(Boolean);
    return parts.length ? `Busy time outside this chart: ${parts.join(', ')}` : undefined;
}

/** Table rows per script, largest first; what doesn't fit into `maxRows` is added up in a last row. */
export function scriptRows(byName: Map<string, ScriptTime>, partyOf: (name: string) => string, maxRows: number) {
    const sorted = [...byName.entries()].sort((a, b) => b[1].total - a[1].total);
    const shown = sorted.length > maxRows + 1 ? sorted.slice(0, maxRows) : sorted;
    const rest = sorted.slice(shown.length);
    const row = (url: string, party: string, times: ScriptTime[]) => {
        const sum = (...groups: TaskGroupIds[]) => times.reduce((s, e) => s + groups.reduce((g, id) => g + (e[id] ?? 0), 0), 0);
        return {
            url, party,
            scripting: sum('scriptEvaluation'),
            compile: sum('scriptParseCompile'),
            rendering: sum('styleLayout', 'paintCompositeRender'),
            other: sum('parseHTML', 'garbageCollection', 'other'),
            total: times.reduce((s, e) => s + e.total, 0),
        };
    };
    return [
        ...shown.map(([name, times]) => row(name, partyOf(name), [times])),
        ...(rest.length ? [row(`${rest.length} more scripts and pages`, '', rest.map(([, times]) => times))] : []),
    ];
}

/**
 * When the main thread was busy, with which activity and with which scripts: CPU activity over time (like the CPU track
 * of the DevTools Performance panel), lanes for the busiest scripts, time per activity and per script.
 */
class MainThreadTimeline extends Audit {
    static override get meta(): LH.Audit.Meta {
        return {
            id: 'main-thread-timeline',
            title: 'Main-thread activity',
            description: 'When the browser\'s main thread was busy, and with what. While it is busy, the page can\'t react to clicks and typing. ' +
                'Look for the time ranges with high columns, then for the scripts that ran there: load them later, split them up or remove them. ' +
                'Frames from other sites, such as ads, usually have a main thread of their own and aren\'t included. ' +
                '[Analyze runtime performance](https://developer.chrome.com/docs/devtools/performance).',
            scoreDisplayMode: Audit.SCORING_MODES.INFORMATIVE,
            supportedModes: ['navigation', 'timespan'],
            requiredArtifacts: DEEP_DIVE_ARTIFACTS,
        };
    }

    static override async audit(artifacts: LH.Artifacts, context: LH.Audit.Context): Promise<LH.Audit.Product> {
        const dd = await loadDeepDiveContext(artifacts, context);
        const totals = activityTotals(dd.topLevel);
        const busy = totals.reduce((s, t) => s + t.total, 0);
        if (!(busy > 0)) return { score: null, notApplicable: true, explanation: 'The main thread did nothing in this step.' };

        const nameOf = (task: AnalysisTask) => {
            const url = dd.urlOf(task);
            return isTestCode(url) ? TEST_CODE : NO_SCRIPT_NAMES.has(url) ? NO_SCRIPT : url;
        };
        const partyOf = (name: string) => (name === TEST_CODE ? 'Test' : PARTY_LABEL[dd.partyOf(name)]);

        const endMs = chartEnd(dd.topLevel, dd.timelineEnd, dd.processedTrace.timings.traceEnd);
        const { binMs, bins } = activityBins(dd.topLevel, endMs, COLUMNS);
        const perScript = scriptBins(dd.topLevel, endMs, COLUMNS, nameOf);
        const scripting = totals.filter(t => SCRIPTING.includes(t.group)).reduce((s, t) => s + t.total, 0);
        const jsShare = `${Math.round((scripting / busy) * 100)}% JavaScript`;
        const longTasks = dd.topLevel.filter(t => t.duration > LONG_TASK_MS);

        const byName = new Map<string, ScriptTime>();
        for (const task of dd.tasks) {
            const name = nameOf(task);
            const entry = byName.get(name) ?? { total: 0 };
            entry[task.group.id] = (entry[task.group.id] ?? 0) + task.selfTime;
            entry.total += task.selfTime;
            byName.set(name, entry);
        }
        const lanes = sortedEntries(new Map([...perScript].map(([name, ms]) => [name, ms.reduce((s, v) => s + v, 0)])))
            .filter(([name, ms]) => name !== NO_SCRIPT && name !== TEST_CODE && ms >= 1)
            .slice(0, MAX_LANES)
            .map(([name]) => {
                const [, file, host] = /^(.*) \((.*)\)$/.exec(shortScriptName(name)) ?? [undefined, name, partyOf(name)];
                return { label: file, sublabel: host, bins: perScript.get(name)! };
            });

        const chart = buildActivityChart({
            title: 'Main-thread activity',
            subtitle: `${spacedMs(busy)} busy · ${jsShare} · ${longTasks.length} long task${longTasks.length === 1 ? '' : 's'}`,
            note: outsideNote(dd.topLevel, endMs),
            endMs, binMs, bins, lanes,
            binNotes: bins.map((_, i) => [...perScript]
                .map(([name, ms]) => ({ name, ms: ms[i] }))
                .filter(e => e.ms >= 0.5 && e.name !== NO_SCRIPT)
                .sort((a, b) => b.ms - a.ms)
                .slice(0, 3)
                .map(e => `${shortScriptName(e.name)}: ${spacedMs(e.ms)}`)
                .join('\n')),
            longTasks: longTasks.map(t => {
                const main = summarizeTask(t, nameOf).urls[0];
                return { start: t.startTime, duration: t.duration, label: main && `Mostly ${shortScriptName(main.url)}: ${spacedMs(main.ms)}` };
            }),
            markers: dd.markers,
        });

        return {
            score: 1,
            displayValue: `${spacedMs(busy)} main-thread time · ${jsShare}`,
            details: Audit.makeListDetails([
                Audit.makeListDetailSectionItem(
                    Audit.makeTableDetails([{ key: 'chart', valueType: 'thumbnail', label: '' }], [{ chart: svgToDataUri(chart) }]),
                    'Activity over time',
                    'The height of a column is the share of that time in which the main thread was busy. ' +
                    'The gray lanes use the same scale for one script each. Point at a column to see its activities and scripts.'),
                Audit.makeListDetailSectionItem(Audit.makeTableDetails([
                    { key: 'activity', valueType: 'text', label: 'Activity' },
                    { key: 'total', valueType: 'ms', granularity: 1, label: 'Main-thread time' },
                    { key: 'share', valueType: 'text', label: 'Share' },
                    { key: 'inLongTasks', valueType: 'ms', granularity: 1, label: 'In long tasks' },
                ], totals.map(t => ({
                    activity: TASK_GROUP_STYLE[t.group].label,
                    total: t.total,
                    share: `${Math.round((t.total / busy) * 100)}%`,
                    inLongTasks: t.inLongTasks,
                }))), 'Time per activity',
                    'JavaScript is script evaluation, parse & compile and garbage collection together. "Other" is mostly work of the browser itself. ' +
                    (context.settings.throttlingMethod === 'simulate'
                        ? 'These are measured times; Lighthouse\'s own main-thread audits multiply them by the simulated CPU slowdown.'
                        : 'The total is the same as in Lighthouse\'s "Minimize main-thread work".')),
                Audit.makeListDetailSectionItem(Audit.makeTableDetails([
                    { key: 'url', valueType: 'url', label: 'Script or page' },
                    { key: 'party', valueType: 'text', label: 'Party' },
                    { key: 'scripting', valueType: 'ms', granularity: 1, label: 'Script evaluation' },
                    { key: 'compile', valueType: 'ms', granularity: 1, label: 'Parse & compile' },
                    { key: 'rendering', valueType: 'ms', granularity: 1, label: 'Style, layout & paint' },
                    { key: 'other', valueType: 'ms', granularity: 1, label: 'Other' },
                    { key: 'total', valueType: 'ms', granularity: 1, label: 'Total' },
                ], scriptRows(byName, partyOf, MAX_SCRIPTS)), 'Time per script',
                    'The work that the trace connects with each script. When one script calls a function of another, the time can count for the ' +
                    'caller. A page\'s address stands for its inline scripts and its HTML. Lighthouse\'s "JavaScript execution time" can be much lower: it leaves out ' +
                    'every script with less than 50 ms in total, and garbage collection.'),
            ]),
        };
    }
}

export default MainThreadTimeline;
