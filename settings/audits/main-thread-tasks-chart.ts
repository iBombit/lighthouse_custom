import { esc, f, niceTickInterval, trunc } from '../../reporting/charts/format.js';
import { PARTY_COLOR, assignMarkerTiers, chartHeader, legend, svgOpen, type ChartMarker, type Party } from '../../reporting/charts/svg.js';

/** One script (or a group of them) with the times at which it ran. Times in ms from the start of the step. */
export interface ScriptLane {
    label: string;
    tooltip: string;
    party: Party;
    /** Main-thread time of the lane. */
    totalMs: number;
    segments: Array<{ start: number; end: number }>;
}

export interface TaskLanesInput {
    title: string;
    subtitle: string;
    startMs: number;
    endMs: number;
    lanes: ScriptLane[];
    longTasks: Array<{ start: number; end: number }>;
    markers: ChartMarker[];
}

const W = 900;
const PAD = 16;
const LABEL_W = 262;
const TOTAL_W = 66;
const X0 = PAD + LABEL_W;
const TL_W = W - X0 - TOTAL_W - PAD;
const ROW_H = 24;
const BAR_H = 14;
const TIER_H = 16;
const LONG_TASK_FILL = '#fde0dc';
/** The report shows the chart at about 790 px: the shared font sizes would be too small there. */
const STYLES = '<style>.subtitle,.ax,.lbl,.muted,.tm-lbl{font-size:12.5px} .ax,.muted{fill:#5f6368} .val{font-size:12.5px} .tm-lbl{fill:#3c4043}</style>';

/** Milliseconds as `340 ms` or `1.25 s`. */
export function formatMs(ms: number): string {
    if (Math.round(ms) >= 1000) return `${(ms / 1000).toFixed(ms >= 9995 ? 1 : 2)} s`;
    return `${ms > 0 && ms < 0.5 ? '< 1' : Math.round(ms)} ms`;
}

/** Joins segments that would be drawn on the same pixels, so the size of the chart doesn't grow with the number of tasks. */
function joinClose(segments: ScriptLane['segments'], gapMs: number) {
    const out: Array<{ start: number; end: number; ms: number }> = [];
    for (const s of [...segments].sort((a, b) => a.start - b.start)) {
        const last = out[out.length - 1];
        if (last && s.start - last.end < gapMs) {
            last.end = Math.max(last.end, s.end);
            last.ms += s.end - s.start;
        } else {
            out.push({ ...s, ms: s.end - s.start });
        }
    }
    return out;
}

/** "Which script ran when": one lane per script over a shared time axis, long tasks shaded across all lanes. */
export function buildTaskLanesChart(input: TaskLanesInput): string {
    const px = TL_W / Math.max(input.endMs - input.startMs, 1);
    const xOf = (t: number) => X0 + (t - input.startMs) * px;
    const markers = input.markers.filter(m => m.t >= input.startMs && m.t <= input.endMs).map(m => ({ ...m }));
    const tiers = markers.length ? assignMarkerTiers(markers, px, 92) + 1 : 0;

    const lanesTop = 58 + tiers * TIER_H;
    const lanesBottom = lanesTop + input.lanes.length * ROW_H;
    const legendY = lanesBottom + 32;
    const H = legendY + 24;
    const out: string[] = [svgOpen(W, H, STYLES), chartHeader(PAD, input.title, input.subtitle)];

    for (const task of input.longTasks) {
        const tip = `Long task: ${formatMs(task.end - task.start)} at ${formatMs(task.start)}`;
        out.push(`<rect x="${f(xOf(task.start))}" y="${lanesTop}" width="${f(Math.max((task.end - task.start) * px, 1.5))}" height="${lanesBottom - lanesTop}" fill="${LONG_TASK_FILL}"><title>${esc(tip)}</title></rect>`);
    }

    const step = niceTickInterval((input.endMs - input.startMs) * 1.5);
    for (let t = Math.ceil(input.startMs / step) * step; t <= input.endMs; t += step) {
        out.push(`<line x1="${f(xOf(t))}" y1="${lanesTop}" x2="${f(xOf(t))}" y2="${lanesBottom}" class="grid"/>`);
        out.push(`<text x="${f(xOf(t))}" y="${lanesBottom + 16}" text-anchor="middle" class="ax">${t < 1000 ? `${t} ms` : `${t / 1000} s`}</text>`);
    }

    input.lanes.forEach((lane, i) => {
        const y = lanesTop + i * ROW_H;
        out.push(`<line x1="${PAD}" y1="${y + ROW_H}" x2="${W - PAD}" y2="${y + ROW_H}" class="grid"/>`);
        out.push(`<text x="${PAD}" y="${y + 16}" class="lbl">${esc(trunc(lane.label, 38))}<title>${esc(lane.tooltip)}</title></text>`);
        for (const s of joinClose(lane.segments, 0.7 / px)) {
            // The label has the full URL: repeated for every bar it would be a third of the chart's size.
            const tip = `${lane.label}\n${formatMs(s.ms)} between ${formatMs(s.start)} and ${formatMs(s.end)}`;
            // Many short runs joined to one bar: paler, the less of the time the script ran.
            const share = s.ms / (s.end - s.start);
            const opacity = share < 0.95 ? ` fill-opacity="${Math.max(share, 0.35).toFixed(2)}"` : '';
            out.push(`<rect class="bar" x="${f(xOf(s.start))}" y="${y + (ROW_H - BAR_H) / 2}" width="${f(Math.max((s.end - s.start) * px, 1.5))}" height="${BAR_H}" fill="${PARTY_COLOR[lane.party]}"${opacity}><title>${esc(tip)}</title></rect>`);
        }
        out.push(`<text x="${W - PAD}" y="${y + 16}" text-anchor="end" class="val">${formatMs(lane.totalMs)}</text>`);
    });

    for (const mk of markers) {
        const x = xOf(mk.t);
        const y = 68 + (mk.tier ?? 0) * TIER_H;
        const atEnd = x > W - 110;
        out.push(`<line x1="${f(x)}" y1="${y - 10}" x2="${f(x)}" y2="${lanesBottom}" class="tm-line" stroke="${mk.color}"/>`);
        out.push(`<text x="${f(x + (atEnd ? -4 : 4))}" y="${y}"${atEnd ? ' text-anchor="end"' : ''} class="tm-lbl">${esc(mk.label)} ${formatMs(mk.t)}</text>`);
    }

    const parties = new Set(input.lanes.map(l => l.party));
    // The legend helper spaces its entries for a smaller font: trailing spaces make room.
    out.push(legend(PAD, legendY, [
        ...(parties.has('first') ? [{ label: '1st party   ', fill: PARTY_COLOR.first }] : []),
        ...(parties.has('third') ? [{ label: '3rd party   ', fill: PARTY_COLOR.third }] : []),
        ...(parties.has('other') ? [{ label: 'No script, test code or several scripts      ', fill: PARTY_COLOR.other }] : []),
        ...(input.longTasks.length ? [{ label: 'Long task (over 50 ms)', fill: LONG_TASK_FILL }] : []),
    ]));
    out.push('</svg>');
    return out.join('\n');
}
