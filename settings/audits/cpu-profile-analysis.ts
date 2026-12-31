/**
 * Function-level ("Bottom-Up") attribution of main-thread JavaScript from the V8 CPU profile
 * recorded in the trace (`disabled-by-default-v8.cpu_profiler`, enabled with `--jsProfiling=true`).
 */
import { CpuProfileModel } from 'lighthouse/core/lib/tracehouse/cpu-profile-model.js';
import type * as LH from 'lighthouse/types/lh.js';

export interface ProfileCallFrame {
    functionName: string;
    url?: string;
    /** Zero-based. */
    lineNumber?: number;
    /** Zero-based. */
    columnNumber?: number;
}

export interface ProfileNodeData {
    id: number;
    parent?: number;
    callFrame: ProfileCallFrame;
}

/** CPU profile merged from `Profile` / `ProfileChunk` trace events (times in µs, trace clock). */
export interface CpuProfileData {
    startTime: number;
    nodes: ProfileNodeData[];
    samples: number[];
    timeDeltas: number[];
}

export interface FunctionHotspot {
    functionName: string;
    url: string;
    /** Zero-based. */
    lineNumber: number;
    /** Zero-based. */
    columnNumber: number;
    /** Time spent in the function itself and in the browser functions it called, inside long tasks (ms). */
    selfInLongTasks: number;
    /** Time the function was anywhere on the stack inside long tasks (ms), recursion counted once. */
    totalInLongTasks: number;
    /** Self time over the whole profile (ms). */
    selfTime: number;
    /** Browser functions (`appendChild`, `JSON.parse`, ...) with their part of the self time (ms), longest first. */
    browserCalls: Array<{ name: string; ms: number }>;
    /** The callers that led to most of the self time, from the outermost to the direct one. */
    calledFrom: ProfileCallFrame[];
}

/** Frames that aren't JavaScript functions. */
const IGNORED_FRAMES = new Set(['(root)', '(idle)', '(program)']);
/** Upper bound for the time attributed to one sample (guards against profiler gaps). */
const MAX_SAMPLE_MS = 10;

const frameKey = (f: ProfileCallFrame) => `${f.functionName}\u0000${f.url ?? ''}\u0000${f.lineNumber ?? -1}\u0000${f.columnNumber ?? -1}`;

/** Code that Puppeteer and Lighthouse run in the page (e.g. to wait for an element): not part of the measured page. */
const isTestCode = (f: ProfileCallFrame) => /^pptr:|^__puppeteer_|_lighthouse-eval\.js$/.test(f.url ?? '');

/** Time in ms, inside long tasks and overall. */
interface SampledTime {
    inLongTasks: number;
    overall: number;
}

/**
 * CPU profiles of the page's main thread.
 *
 * Lighthouse's `collectProfileEvents()` tells profiles apart by their id only, but every process counts its ids from
 * `0x1`. Cross-site frames (ads, videos, payment forms) run in their own processes, so all their profiles would end up
 * in one: the page's samples got lost or mixed with those of the frames. Each process is therefore collected on its own.
 *
 * @param traceEvents All events of the trace.
 * @param mainThreadEvents Lighthouse's events of the page's main thread (several processes after a cross-site redirect).
 */
export function mainThreadProfiles(traceEvents: LH.TraceEvent[], mainThreadEvents: LH.TraceEvent[]): CpuProfileData[] {
    const threadOf = new Map(mainThreadEvents.map(e => [e.pid, e.tid]));
    return [...threadOf].flatMap(([pid, tid]) =>
        CpuProfileModel.collectProfileEvents(traceEvents.filter(e => e.pid === pid)).filter(p => p.tid === tid),
    ) as unknown as CpuProfileData[];
}

/** Adds up the samples per call-tree node. */
function timeByNode(profile: CpuProfileData, timeOriginUs: number, longTaskRanges: Array<[number, number]>): Map<number, SampledTime> {
    const times = new Map<number, SampledTime>();
    const timestamps: number[] = [];
    let t = profile.startTime;
    for (let i = 0; i < profile.samples.length; i++) {
        t += profile.timeDeltas[i] ?? 0;
        timestamps.push(t);
    }
    let range = 0;
    for (let i = 0; i < profile.samples.length; i++) {
        const next = timestamps[i + 1] ?? timestamps[i];
        const durationMs = Math.min(Math.max(next - timestamps[i], 0) / 1000, MAX_SAMPLE_MS);
        if (durationMs <= 0) continue;
        const atMs = (timestamps[i] - timeOriginUs) / 1000;
        while (range < longTaskRanges.length && longTaskRanges[range][1] < atMs) range++;
        const inLongTask = range < longTaskRanges.length && longTaskRanges[range][0] <= atMs;

        const time = times.get(profile.samples[i]) ?? { inLongTasks: 0, overall: 0 };
        time.overall += durationMs;
        if (inLongTask) time.inLongTasks += durationMs;
        times.set(profile.samples[i], time);
    }
    return times;
}

/**
 * Self / total time per JavaScript function, inside long tasks and overall.
 *
 * Time in browser functions belongs to the script function that called them: "`appendChild` took 30 ms" doesn't tell
 * what to change, "`renderRows` spent 30 ms in `appendChild`" does. Browser work without a caller (e.g. garbage
 * collection) keeps its own entry.
 *
 * @param profiles CPU profiles of the main thread.
 * @param timeOriginUs Trace time origin (µs); task ranges are relative to it.
 * @param longTaskRanges `[start, end]` of long tasks in ms from the time origin, sorted by start.
 */
export function functionHotspots(profiles: CpuProfileData[], timeOriginUs: number, longTaskRanges: Array<[number, number]>): FunctionHotspot[] {
    interface Entry extends FunctionHotspot {
        browserTime: Map<string, SampledTime>;
        paths: Map<string, SampledTime & { frames: ProfileCallFrame[] }>;
    }
    const byKey = new Map<string, Entry>();
    const entryFor = (frame: ProfileCallFrame): Entry => {
        const key = frameKey(frame);
        let entry = byKey.get(key);
        if (!entry) {
            entry = {
                functionName: frame.functionName || '(anonymous)',
                url: frame.url ?? '',
                lineNumber: frame.lineNumber ?? -1,
                columnNumber: frame.columnNumber ?? -1,
                selfInLongTasks: 0, totalInLongTasks: 0, selfTime: 0,
                browserCalls: [], calledFrom: [],
                browserTime: new Map(), paths: new Map(),
            };
            byKey.set(key, entry);
        }
        return entry;
    };
    const add = <T extends SampledTime>(times: Map<string, T>, key: string, time: SampledTime, initial: () => T) => {
        const sum = times.get(key) ?? initial();
        sum.inLongTasks += time.inLongTasks;
        sum.overall += time.overall;
        times.set(key, sum);
    };

    for (const profile of profiles) {
        const nodes = new Map(profile.nodes.map(n => [n.id, n]));
        for (const [id, time] of timeByNode(profile, timeOriginUs, longTaskRanges)) {
            const leaf = nodes.get(id)?.callFrame;
            if (!leaf || IGNORED_FRAMES.has(leaf.functionName)) continue;

            // Script functions on the stack, from the running one up to the outermost; recursion counts once.
            const stack: ProfileCallFrame[] = [];
            const seen = new Set<string>();
            for (let node = nodes.get(id); node; node = node.parent !== undefined ? nodes.get(node.parent) : undefined) {
                const key = frameKey(node.callFrame);
                if (!node.callFrame.url || seen.has(key)) continue;
                seen.add(key);
                stack.push(node.callFrame);
            }
            if (stack.length && isTestCode(stack[0])) continue;

            const self = entryFor(stack[0] ?? leaf);
            self.selfTime += time.overall;
            self.selfInLongTasks += time.inLongTasks;
            if (stack.length && !leaf.url) {
                // Browser functions have no position; code from `eval()` or `new Function()` has one, but no file.
                const name = (leaf.lineNumber ?? -1) >= 0 ? 'eval code' : leaf.functionName || '(anonymous)';
                add(self.browserTime, name, time, () => ({ inLongTasks: 0, overall: 0 }));
            }
            const callers = stack.slice(1).filter(f => !isTestCode(f)).reverse();
            add(self.paths, callers.map(frameKey).join('\u0001'), time, () => ({ inLongTasks: 0, overall: 0, frames: callers }));
            for (const frame of stack.length ? stack : [leaf]) {
                if (!isTestCode(frame)) entryFor(frame).totalInLongTasks += time.inLongTasks;
            }
        }
    }

    return [...byKey.values()].map(({ browserTime, paths, ...hotspot }): FunctionHotspot => {
        const relevant = (time: SampledTime) => (hotspot.selfInLongTasks > 0 ? time.inLongTasks : time.overall);
        return {
            ...hotspot,
            browserCalls: [...browserTime].map(([name, time]) => ({ name, ms: relevant(time) })).filter(c => c.ms > 0).sort((a, b) => b.ms - a.ms),
            calledFrom: [...paths.values()].sort((a, b) => relevant(b) - relevant(a))[0]?.frames ?? [],
        };
    }).sort((a, b) => b.selfInLongTasks - a.selfInLongTasks || b.selfTime - a.selfTime);
}
