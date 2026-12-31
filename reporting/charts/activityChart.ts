import type { TaskGroupIds } from 'lighthouse/core/lib/tracehouse/task-groups.js';
import { esc, f, fmtMs, niceTickInterval, trunc } from './format.js';
import { BLOCKING_PATTERN, TASK_GROUP_STYLE, chartHeader, svgOpen, type ChartMarker } from './svg.js';

/**
 * Activities as the chart shows them, in stacking order. Seven colors can't be told apart in columns this small, so
 * the three JavaScript activities share one. This order keeps neighbors distinct for color-blind readers too.
 */
export const ACTIVITY_CLASSES: Array<{ label: string; color: string; groups: TaskGroupIds[] }> = [
    { label: 'JavaScript', color: TASK_GROUP_STYLE.scriptEvaluation.color, groups: ['scriptEvaluation', 'scriptParseCompile', 'garbageCollection'] },
    { label: 'Style & layout', color: TASK_GROUP_STYLE.styleLayout.color, groups: ['styleLayout'] },
    { label: 'Paint & composite', color: TASK_GROUP_STYLE.paintCompositeRender.color, groups: ['paintCompositeRender'] },
    { label: 'Parse HTML & CSS', color: TASK_GROUP_STYLE.parseHTML.color, groups: ['parseHTML'] },
    { label: 'Other browser work', color: TASK_GROUP_STYLE.other.color, groups: ['other'] },
];

/** When one script kept the main thread busy. */
export interface ScriptLane {
    label: string;
    sublabel: string;
    /** Busy time (ms) in each bin. */
    bins: number[];
}

export interface ActivityChartInput {
    title: string;
    subtitle: string;
    /** Second line under the title, e.g. what the chart doesn't show. */
    note?: string;
    endMs: number;
    /** Width of each column (ms). */
    binMs: number;
    /** Busy time (ms) per activity in each bin; bin `i` covers `[i * binMs, (i + 1) * binMs)`. */
    bins: Array<Partial<Record<TaskGroupIds, number>>>;
    /** Extra tooltip line per bin, e.g. the scripts that ran. */
    binNotes?: string[];
    longTasks: Array<{ start: number; duration: number; label?: string }>;
    lanes?: ScriptLane[];
    markers: ChartMarker[];
}

const W = 900;
const PAD = 16;
const X0 = 214;
const TL_W = W - X0 - PAD;
const CPU_H = 130;
const LONG_H = 14;
const LANE_H = 30;
const LANE_GAP = 8;
const TIER_H = 16;
/** The report shows the chart at up to 0.87 of its size, so nothing is smaller than 12 units. */
const STYLES = '<style>.subtitle,.section,.ax,.lbl,.muted{font-size:12px} .ax,.muted{fill:#5f6368} .halo{paint-order:stroke;stroke:#fff;stroke-width:4px} .col{fill:#202124;opacity:0} .col:hover{opacity:.12}</style>';

/** Milliseconds with a space before the unit, as in the report's tables. */
export function spacedMs(ms: number): string {
    return fmtMs(ms).replace(/(m?s)$/, ' $1');
}

/**
 * Rows for the marker labels. A label stands to the right of its line, one row below the previous label if they would
 * touch: that way no line runs through the label of another marker. Markers at the same time share a label.
 */
function placeMarkers(markers: ChartMarker[], px: number): Array<{ t: number; text: string; color: string; tier: number; width: number }> {
    const names = new Map<string, { t: number; color: string; labels: string[] }>();
    for (const m of [...markers].sort((a, b) => a.t - b.t)) {
        const same = names.get(spacedMs(m.t));
        if (same) same.labels.push(m.label);
        else names.set(spacedMs(m.t), { t: m.t, color: m.color, labels: [m.label] });
    }
    let end = -Infinity, tier = 0;
    return [...names].map(([time, { t, color, labels }]) => {
        const text = `${labels.join(', ')} ${time}`;
        const width = text.length * 6.6 + 8;
        tier = t * px < end ? tier + 1 : 0;
        end = Math.max(end, t * px + width);
        return { t, text, color, tier, width };
    });
}

/** Main thread over time: how busy it was and with what, its long tasks, and when the busiest scripts ran. */
export function buildActivityChart(input: ActivityChartInput): string {
    const endMs = Number.isFinite(input.endMs) && input.endMs > 0 ? input.endMs : 1;
    const px = TL_W / endMs;
    const lanes = input.lanes ?? [];
    const markers = placeMarkers(input.markers.filter(m => m.t >= 0 && m.t <= endMs), px);
    const tiers = Math.max(...markers.map(m => m.tier + 1), 0);

    const legendY = input.note ? 72 : 56;
    const markerTop = legendY + 30;
    const cpuTop = markerTop + tiers * TIER_H;
    const cpuBottom = cpuTop + CPU_H;
    const longTop = cpuBottom + 8;
    const axisY = longTop + LONG_H + 16;
    const lanesTitleY = axisY + 24;
    const lanesTop = lanesTitleY + 10;
    const lanesBottom = lanesTop + lanes.length * (LANE_H + LANE_GAP);
    const plotBottom = lanes.length ? lanesBottom - LANE_GAP : longTop + LONG_H;
    const H = (lanes.length ? plotBottom : axisY) + 14;

    const out: string[] = [svgOpen(W, H, STYLES + BLOCKING_PATTERN), chartHeader(PAD, input.title, input.subtitle)];
    if (input.note) out.push(`<text x="${PAD}" y="58" class="subtitle">${esc(input.note)}</text>`);

    let lx = PAD;
    for (const c of ACTIVITY_CLASSES) {
        out.push(`<rect x="${lx}" y="${legendY}" width="12" height="12" rx="2" fill="${c.color}"/><text x="${lx + 17}" y="${legendY + 10}" class="lbl">${esc(c.label)}</text>`);
        lx += 17 + c.label.length * 6.6 + 18;
    }

    // Axes. The labels say what a full column means.
    out.push(`<text x="${PAD}" y="${cpuTop + 14}" class="section">Main thread busy</text>`);
    out.push(`<text x="${PAD}" y="${cpuTop + 31}" class="muted">100% = no idle moment in</text>`);
    out.push(`<text x="${PAD}" y="${cpuTop + 46}" class="muted">that part of the time</text>`);
    for (const pct of [0, 50, 100]) {
        const y = cpuBottom - (pct / 100) * CPU_H;
        out.push(`<line x1="${X0}" y1="${f(y)}" x2="${X0 + TL_W}" y2="${f(y)}" class="grid"/>`);
        out.push(`<text x="${X0 - 6}" y="${f(y + 4)}" text-anchor="end" class="ax">${pct}%</text>`);
    }
    const ticks: string[] = [];
    const step = niceTickInterval(endMs);
    for (let t = 0; t <= endMs * 1.0001; t += step) {
        const x = X0 + t * px;
        out.push(`<line x1="${f(x)}" y1="${cpuTop}" x2="${f(x)}" y2="${plotBottom}" class="grid"/>`);
        ticks.push(`<text x="${f(Math.min(x, W - PAD - 14))}" y="${axisY}" text-anchor="middle" class="ax halo">${spacedMs(t)}</text>`);
    }

    // Stacked columns: one path per activity keeps the report small.
    const binW = input.binMs * px;
    const colW = Math.max(binW - 0.6, 0.6);
    const share = (ms: number) => Math.min(ms / input.binMs, 1);
    const classMs = input.bins.map(bin => ACTIVITY_CLASSES.map(c => c.groups.reduce((sum, g) => sum + (bin[g] ?? 0), 0)));
    const bar = (i: number, bottom: number, h: number) => `M${f(X0 + i * binW)} ${f(bottom)}v${f(-h)}h${f(colW)}v${f(h)}z`;
    const base = input.bins.map(() => cpuBottom);
    ACTIVITY_CLASSES.forEach((c, k) => {
        let d = '';
        classMs.forEach((byClass, i) => {
            const h = byClass[k] > 0 ? share(byClass[k]) * CPU_H : 0;
            if (h < 0.05) return;
            d += bar(i, base[i], h);
            base[i] -= h;
        });
        if (d) out.push(`<path d="${d}" fill="${c.color}"/>`);
    });

    out.push(`<text x="${PAD}" y="${longTop + 11}" class="section">Long tasks (&gt; 50 ms)</text>`);
    out.push(`<rect x="${X0}" y="${longTop}" width="${TL_W}" height="${LONG_H}" fill="#f1f3f4" rx="2"/>`);

    if (lanes.length) out.push(`<text x="${PAD}" y="${lanesTitleY}" class="section">Busiest scripts in this time</text>`);
    lanes.forEach((lane, n) => {
        const top = lanesTop + n * (LANE_H + LANE_GAP);
        const bottom = top + LANE_H;
        out.push(`<text x="${PAD}" y="${top + 12}" class="lbl">${esc(trunc(lane.label, 27))}</text>`);
        out.push(`<text x="${PAD}" y="${top + 27}" class="muted">${esc(trunc(lane.sublabel, 27))}</text>`);
        out.push(`<line x1="${X0}" y1="${bottom}" x2="${X0 + TL_W}" y2="${bottom}" stroke="#80868b"/>`);
        const d = lane.bins.map((ms, i) => (ms > 0 ? bar(i, bottom, Math.max(share(ms) * LANE_H, 1)) : '')).join('');
        if (d) out.push(`<path d="${d}" fill="#5f6368"/>`);
    });

    const markerLabels = markers.map(mk => {
        const x = X0 + mk.t * px;
        const y = markerTop + mk.tier * TIER_H;
        out.push(`<line x1="${f(x)}" y1="${y - 10}" x2="${f(x)}" y2="${plotBottom}" class="tm-line" stroke="${mk.color}"/>`);
        return x + mk.width > W
            ? `<text x="${f(x - 4)}" y="${y}" text-anchor="end" class="lbl halo">${esc(mk.text)}</text>`
            : `<text x="${f(x + 4)}" y="${y}" class="lbl halo">${esc(mk.text)}</text>`;
    });
    out.push(...ticks, ...markerLabels);

    // Tooltips: the whole height of a column reacts, not only its colored part.
    classMs.forEach((byClass, i) => {
        const busy = byClass.reduce((sum, ms) => sum + ms, 0);
        if (busy < 0.05) return;
        const parts = ACTIVITY_CLASSES.map((c, k) => ({ label: c.label, ms: byClass[k] })).filter(p => p.ms >= 0.5).sort((a, b) => b.ms - a.ms);
        const tip = [
            `${spacedMs(i * input.binMs)} – ${spacedMs((i + 1) * input.binMs)}: ${Math.round(share(busy) * 100)}% busy (${spacedMs(busy)})`,
            parts.map(p => `${p.label} ${spacedMs(p.ms)}`).join(' · '),
            input.binNotes?.[i],
        ].filter(Boolean).join('\n');
        out.push(`<rect class="col" x="${f(X0 + i * binW)}" y="${cpuTop}" width="${f(binW)}" height="${plotBottom - cpuTop}"><title>${esc(tip)}</title></rect>`);
    });
    // Above the columns, so that they keep their own tooltip.
    for (const task of input.longTasks) {
        const start = Math.max(task.start, 0), end = Math.min(task.start + task.duration, endMs);
        if (!(end > start)) continue;
        out.push(`<g class="task"><title>${esc(`Long task ${spacedMs(task.duration)}, starts at ${spacedMs(task.start)}${task.label ? `\n${task.label}` : ''}`)}</title>` +
            `<rect x="${f(X0 + start * px)}" y="${longTop}" width="${f(Math.max((end - start) * px, 2))}" height="${LONG_H}" fill="url(#blocking)"/></g>`);
    }

    out.push('</svg>');
    return out.join('\n');
}
