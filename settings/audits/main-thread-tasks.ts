import { Audit } from 'lighthouse/core/audits/audit.js';
import type * as LH from 'lighthouse/types/lh.js';
import { TASK_GROUP_STYLE, svgToDataUri, type Party } from '../../reporting/charts/svg.js';
import { DEEP_DIVE_ARTIFACTS, loadDeepDiveContext, type DeepDiveContext } from './deep-dive-context.js';
import { LONG_TASK_MS, shortScriptName, summarizeTask, type AnalysisTask, type UrlOf } from './main-thread-analysis.js';
import { buildTaskLanesChart, formatMs, type ScriptLane } from './main-thread-tasks-chart.js';

/** Tasks shorter than this are left out (as in Lighthouse's own `main-thread-tasks`). */
const MIN_TASK_MS = 5;
/** More rows than this can't be read as a sequence: the longest tasks are listed, the chart shows all. */
const MAX_ROWS = 50;
/** Scripts below this time in a task aren't listed. */
const MIN_SCRIPT_MS = 1;
const MAX_LANES = 8;
/** With fewer tasks the table alone shows the sequence. */
const MIN_CHART_TASKS = 3;

const TEST_CODE = 'Started by the test (Puppeteer or Lighthouse)';
const NON_SCRIPT_LABEL: Record<string, string> = {
    'Unattributable': 'Not attributed to a script',
    'Browser': 'Browser',
    'Browser GC': 'Browser (garbage collection)',
};
const PARTY_LABEL = { first: '1st party', third: '3rd party', other: '' } as const;

/** Scripts of Puppeteer and Lighthouse get one name: Puppeteer's contain the path of the test file on the tester's machine. */
function withoutTestPaths(urlOf: UrlOf): UrlOf {
    return task => {
        const url = urlOf(task);
        return url.startsWith('pptr:') || url.includes('_lighthouse-eval.js') ? TEST_CODE : url;
    };
}

/** Name of a script for the reader. `blob:` and `data:` URLs have no file name. */
export function scriptLabel(url: string): string {
    if (NON_SCRIPT_LABEL[url]) return NON_SCRIPT_LABEL[url];
    if (url.startsWith('data:')) return 'Script in a data: URL';
    if (url.startsWith('blob:')) {
        try {
            return `Script in a blob: URL (${new URL(url.slice('blob:'.length)).hostname})`;
        } catch {
            return 'Script in a blob: URL';
        }
    }
    return shortScriptName(url);
}

/** Ad scripts can have URLs of several KB, which would be repeated in every row. */
const linkUrl = (url: string) => (url.length > 300 ? url.replace(/[?#].*$/s, '').slice(0, 300) : url);

const scriptCell = (url: string): string | LH.Audit.Details.LinkValue =>
    (/^https?:\/\//.test(url) ? { type: 'link', text: scriptLabel(url), url: linkUrl(url) } : scriptLabel(url));

/** Without an end in the trace: Lighthouse lets such a task end with the step and leaves it out of Total Blocking Time. */
const isCutOff = (task: object) => (task as Partial<LH.Artifacts.TaskNode>).unbounded === true;

const plural = (count: number, noun: string) => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
const sumDuration = (tasks: AnalysisTask[]) => tasks.reduce((sum, t) => sum + t.duration, 0);

/** Adds the times at which each script ran in the task to `into`; together they are the task's duration. */
function collectSegments(task: AnalysisTask, urlOf: UrlOf, into: Map<string, ScriptLane['segments']>): void {
    const url = urlOf(task);
    const add = (start: number, end: number) => {
        const segments = into.get(url) ?? [];
        segments.push({ start, end });
        into.set(url, segments);
    };
    let cursor = task.startTime;
    for (const child of [...task.children].sort((a, b) => a.startTime - b.startTime)) {
        if (child.startTime > cursor) add(cursor, child.startTime);
        collectSegments(child, urlOf, into);
        cursor = Math.max(cursor, child.endTime);
    }
    if (task.endTime > cursor) add(cursor, task.endTime);
}

/** One lane per script, most main-thread time first; the scripts after `MAX_LANES` share the last lane. */
export function scriptLanes(tasks: AnalysisTask[], urlOf: UrlOf, partyOf: (url: string) => Party): ScriptLane[] {
    const byUrl = new Map<string, ScriptLane['segments']>();
    for (const task of tasks) collectSegments(task, urlOf, byUrl);
    const total = (segments: ScriptLane['segments']) => segments.reduce((sum, s) => sum + s.end - s.start, 0);
    const sorted = [...byUrl].map(([url, segments]) => ({ url, segments, totalMs: total(segments) })).sort((a, b) => b.totalMs - a.totalMs);
    // One script too many gets a lane of its own rather than a lane "1 other script".
    const shown = sorted.length > MAX_LANES + 1 ? sorted.slice(0, MAX_LANES) : sorted;
    const rest = sorted.slice(shown.length);
    const lanes = shown.map(({ url, segments, totalMs }): ScriptLane => {
        const party = partyOf(url.replace(/^blob:/, ''));
        const name = /^https?:/.test(url) ? url.slice(0, 200) : scriptLabel(url);
        return { label: scriptLabel(url), tooltip: PARTY_LABEL[party] ? `${name} (${PARTY_LABEL[party]})` : name, party, totalMs, segments };
    });
    if (rest.length) {
        lanes.push({
            label: `${rest.length} other scripts`,
            tooltip: rest.slice(0, 10).map(r => `${scriptLabel(r.url)}: ${formatMs(r.totalMs)}`).join('\n') + (rest.length > 10 ? `\nand ${rest.length - 10} more` : ''),
            party: 'other',
            totalMs: rest.reduce((sum, r) => sum + r.totalMs, 0),
            segments: rest.flatMap(r => r.segments),
        });
    }
    return lanes;
}

/** Table row of a task, with a sub-row per script if several ran in it. */
function taskRow(task: DeepDiveContext['topLevel'][number], urlOf: UrlOf, hasWindow: boolean): LH.Audit.Details.TableItem {
    const summary = summarizeTask(task, urlOf);
    const main = summary.groups[0];
    const scripts = summary.urls.filter(u => u.ms >= MIN_SCRIPT_MS);
    const long = task.duration > LONG_TASK_MS;
    return {
        startTime: task.startTime,
        endTime: task.endTime,
        duration: task.duration,
        ...(long ? { blockingTime: summary.blockingTime } : {}),
        ...(long && hasWindow ? { tbtImpact: isCutOff(task) ? 0 : summary.tbtImpact } : {}),
        activity: `${TASK_GROUP_STYLE[summary.mainGroup].label} (${Math.round((main.ms / task.duration) * 100)}%)`,
        script: scriptCell(summary.urls[0].url),
        ...(scripts.length > 1 ? { subItems: { type: 'subitems' as const, items: scripts.map(u => ({ scriptMs: u.ms, script: scriptCell(u.url) })) } } : {}),
    };
}

/**
 * The sequence of main-thread work: every top-level task over 5 ms in start order, with what it was
 * doing and the scripts that ran in it.
 */
class CustomMainThreadTasks extends Audit {
    static override get meta(): LH.Audit.Meta {
        return {
            id: 'main-thread-tasks',
            scoreDisplayMode: Audit.SCORING_MODES.INFORMATIVE,
            title: 'Main-thread tasks over 5 ms',
            description: 'The order in which the main thread worked: which script ran when, and what ran right before a slow moment. A task is ' +
                'one "Task" bar of the DevTools Performance panel; while it runs, the page can\'t react to the user. Tasks over ' +
                `${LONG_TASK_MS} ms are long tasks and should be split up. "Total Blocking Time breakdown" ranks the scripts to fix first, and ` +
                '"Main-thread activity" shows what kind of work took the time.',
            requiredArtifacts: DEEP_DIVE_ARTIFACTS,
        };
    }

    static override async audit(artifacts: LH.Artifacts, context: LH.Audit.Context): Promise<LH.Audit.Product> {
        const dd = await loadDeepDiveContext(artifacts, context);
        const urlOf = withoutTestPaths(dd.urlOf);
        const tasks = dd.topLevel.filter(task => task.duration > MIN_TASK_MS).sort((a, b) => a.startTime - b.startTime);
        const short = dd.topLevel.filter(task => task.duration <= MIN_TASK_MS);
        const shortNote = short.length
            ? `${plural(short.length, 'task')} of ${MIN_TASK_MS} ms or less ${short.length === 1 ? 'is' : 'are'} left out: ${formatMs(sumDuration(short))} in total.`
            : '';

        if (!tasks.length) {
            return { score: null, notApplicable: true, explanation: `No main-thread task took longer than ${MIN_TASK_MS} ms. ${shortNote}`.trim() };
        }

        const longTasks = tasks.filter(task => task.duration > LONG_TASK_MS);
        const listed = tasks.length > MAX_ROWS
            ? [...tasks].sort((a, b) => b.duration - a.duration).slice(0, MAX_ROWS).sort((a, b) => a.startTime - b.startTime)
            : tasks;
        const unlisted = tasks.filter(task => !listed.includes(task));
        const unlistedLong = unlisted.filter(task => task.duration > LONG_TASK_MS).length;
        const hasWindow = !dd.windowNote;

        const sections: LH.Audit.Details.ListSectionItem[] = [];
        if (tasks.length >= MIN_CHART_TASKS) {
            const chart = buildTaskLanesChart({
                title: 'Which script ran when',
                subtitle: `${plural(tasks.length, 'task')} over ${MIN_TASK_MS} ms, ${formatMs(sumDuration(tasks))} in total · right: main-thread time per script`,
                startMs: Math.min(0, tasks[0].startTime),
                endMs: Math.max(...tasks.map(task => task.endTime)),
                lanes: scriptLanes(tasks, urlOf, dd.partyOf),
                longTasks: longTasks.map(task => ({ start: task.startTime, end: task.endTime })),
                markers: dd.markers.filter(marker => marker.label === 'FCP' || marker.label === 'LCP'),
            });
            sections.push(Audit.makeListDetailSectionItem(
                Audit.makeTableDetails([{ key: 'chart', valueType: 'thumbnail', label: '' }], [{ chart: svgToDataUri(chart) }]),
                'Sequence of work',
                'One lane per script. Bars in the same shaded column ran in the same long task. A paler bar is several short runs with pauses between them. Hover a bar for its times.'));
        }

        const tableNotes = [
            unlisted.length
                ? `The ${MAX_ROWS} longest of ${tasks.length} tasks in start order. The other ${unlisted.length}${unlistedLong ? ` (${unlistedLong} long)` : ''} took up to ` +
                  `${formatMs(Math.max(...unlisted.map(task => task.duration)))} each, ${formatMs(sumDuration(unlisted))} in total.`
                : (tasks.length > 1 ? 'Every task in start order.' : ''),
            shortNote,
            ...(tasks[0].startTime < 0 ? ['A negative start is work from before the navigation, such as unload handlers of the previous page.'] : []),
            ...(dd.gatherMode === 'timespan' ? ['A task that was already running when the step started isn\'t in the trace.'] : []),
            `Rows below a task are the scripts that ran in it for ${MIN_SCRIPT_MS} ms or more. The trace doesn't show every call from one script ` +
            'into another, so the time of a called script can be part of its caller\'s. A page address stands for the page\'s inline scripts and its layout.',
        ];
        sections.push(Audit.makeListDetailSectionItem(Audit.makeTableDetails([
            { key: 'startTime', valueType: 'ms', granularity: 1, label: 'Start' },
            { key: 'duration', valueType: 'ms', granularity: 1, label: 'Duration', subItemsHeading: { key: 'scriptMs', valueType: 'ms', granularity: 1 } },
            ...(longTasks.length ? [{ key: 'blockingTime', valueType: 'ms' as const, granularity: 1, label: `Blocking (> ${LONG_TASK_MS} ms)` }] : []),
            ...(longTasks.length && hasWindow ? [{ key: 'tbtImpact', valueType: 'ms' as const, granularity: 1, label: 'Counted in TBT' }] : []),
            { key: 'activity', valueType: 'text', label: 'Mostly' },
            { key: 'script', valueType: 'text', label: 'Main script', subItemsHeading: { key: 'script', valueType: 'text' } },
        ], listed.map(task => taskRow(task, urlOf, hasWindow))), 'Tasks', tableNotes.filter(Boolean).join(' ')));

        const cutOff = tasks.find(isCutOff);
        return {
            score: 1,
            displayValue: `${plural(tasks.length, 'task')} · ${longTasks.length} long`,
            explanation: dd.windowNote,
            warnings: cutOff
                ? [`The step ended while a task was running (since ${formatMs(cutOff.startTime)}). Only its first ${formatMs(cutOff.duration)} are listed, and Lighthouse doesn't count it in TBT.`]
                : undefined,
            details: Audit.makeListDetails(sections),
        };
    }
}

export default CustomMainThreadTasks;
