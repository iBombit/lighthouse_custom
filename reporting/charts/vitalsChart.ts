import { esc, f, trunc } from './format.js';
import { STATUS_COLOR, chartHeader, svgOpen } from './svg.js';

export type VitalStatus = keyof typeof STATUS_COLOR;

/** One measured metric. `good`/`poor` are the values scoring 0.9 / 0.5 (Lighthouse's p10 / median). */
export interface VitalRow {
    label: string;
    value: number;
    good: number;
    poor: number;
    unit: 'ms' | 'unitless';
    status: VitalStatus;
    /** What the metric tells, in a few words. */
    meaning?: string;
    /** One of the Core Web Vitals: these are listed first, under their own heading. */
    core?: boolean;
}

/** A metric that belongs to this kind of step but has no value. */
export interface MissingVital {
    label: string;
    reason: string;
    meaning?: string;
    core?: boolean;
}

export interface VitalsChartExtras {
    missing?: MissingVital[];
    /** Lines below the rows. */
    notes?: string[];
}

export const STATUS_TEXT: Record<VitalStatus, string> = { good: 'Good', average: 'Needs improvement', poor: 'Poor' };

const STATUSES: VitalStatus[] = ['good', 'average', 'poor'];
const ZONE_COLOR: Record<VitalStatus, string> = { good: '#d7f5e3', average: '#fff0d1', poor: '#ffe1de' };

const W = 900;
const PAD = 20;
const TEXT_X = PAD + 30;
const VALUE_X = 340;
const BAR_X = 464;
const ZONE_W = 138;
const BAR_H = 16;
const ROW_H = 58;
const HEADING_H = 28;
const NOTE_H = 18;
/** Characters of 12-unit text that fit into the bar column. */
const REASON_CHARS = 66;
const REASON_LINES = 3;

const STYLE = '<style>.subtitle{font-size:13px} .name{font-size:14px;font-weight:600;fill:#202124} .note{font-size:12px;fill:#5f6368} ' +
    '.group{font-size:13px;font-weight:700;fill:#202124} .value{font-size:18px;font-weight:700;fill:#202124} ' +
    '.status{font-size:12px;font-weight:600;fill:#202124} .sep{stroke:#dadce0;stroke-width:1}</style>';

/** A value or limit as text: `582 ms`, `1.6 s`, `0.002`. `extraDigits` adds decimals; needless zeros are left out. */
export function formatVitalValue(value: number, unit: VitalRow['unit'], extraDigits = 0): string {
    if (unit === 'unitless') {
        const digits = 3 + extraDigits;
        return value > 0 && value < 0.5 * 10 ** -digits ? `< ${10 ** -digits}` : String(Number(value.toFixed(digits)));
    }
    if (Math.round(value) >= 1000) return `${(value / 1000).toFixed(1 + extraDigits).replace(/(\.\d+?)0+$/, '$1')} s`;
    return value > 0 && value < 0.5 * 10 ** -extraDigits ? `< ${10 ** -extraDigits} ms` : `${Number(value.toFixed(extraDigits))} ms`;
}

/** Limits are always shown exactly: a rounded one (1311 ms as "1.3 s") can equal a value that is over it. */
export function formatVitalLimit(limit: number, unit: VitalRow['unit']): string {
    return formatVitalValue(limit, unit, 2);
}

const numberOf = (text: string) => parseFloat(text.replace('< ', '')) * (text.endsWith(' s') ? 1000 : 1);

/** The measured value with as many decimals as it takes to be on the same side of both limits as the exact value. */
export function vitalValueText({ value, good, poor, unit }: Pick<VitalRow, 'value' | 'good' | 'poor' | 'unit'>): string {
    const agrees = (text: string) => [good, poor].every(limit => (numberOf(text) > numberOf(formatVitalLimit(limit, unit))) === (value > limit));
    for (let extraDigits = 0; extraDigits < 3; extraDigits++) {
        const text = formatVitalValue(value, unit, extraDigits);
        if (agrees(text)) return text;
    }
    return formatVitalValue(value, unit, 3);
}

/** Position of a value in the bar (0-3): a third per zone. The poor zone has no end, so it is approached but never left. */
function position({ value, good, poor, status }: VitalRow): number {
    const within = { good: value / good, average: (value - good) / (poor - good), poor: 1 - poor / value }[status];
    return STATUSES.indexOf(status) + (Number.isFinite(within) ? Math.min(Math.max(within, 0), 1) : 0);
}

/** Status by shape and sign, with the shapes of Lighthouse's report: circle, square, triangle. */
function statusIcon(x: number, y: number, status: VitalStatus): string {
    const color = STATUS_COLOR[status];
    const sign = (d: string) => `<path d="${d}" transform="translate(${x} ${y})" fill="none" stroke="#202124" stroke-width="2" stroke-linecap="round"/>`;
    if (status === 'good') return `<circle cx="${x + 9}" cy="${y + 9}" r="9" fill="${color}"/>${sign('M5 9.5l3 3l5.5 -6.5')}`;
    if (status === 'average') return `<rect x="${x + 1}" y="${y + 1}" width="16" height="16" rx="2" fill="${color}"/>${sign('M9 5v4.5M9 13v.1')}`;
    return `<path d="M${x + 9} ${y - 1}l10 18h-20z" fill="${color}"/>${sign('M9 6v4M9 13.5v.1')}`;
}

function wrap(text: string): string[] {
    const lines = [''];
    for (const word of text.split(/\s+/)) {
        const last = lines[lines.length - 1];
        if (last && last.length + word.length + 1 > REASON_CHARS) lines.push(word);
        else lines[lines.length - 1] = last ? `${last} ${word}` : word;
    }
    if (lines.length > REASON_LINES) lines[REASON_LINES - 1] += ` ${lines.slice(REASON_LINES).join(' ')}`;
    return lines.slice(0, REASON_LINES).map(line => trunc(line, REASON_CHARS));
}

function nameLines(y: number, row: VitalRow | MissingVital): string {
    return `<text x="${TEXT_X}" y="${y + 20}" class="name">${esc(row.label)}</text>` +
        (row.meaning ? `<text x="${TEXT_X}" y="${y + 38}" class="note">${esc(row.meaning)}</text>` : '');
}

function measuredRow(y: number, r: VitalRow): string {
    const value = vitalValueText(r), good = formatVitalLimit(r.good, r.unit), poor = formatVitalLimit(r.poor, r.unit);
    const barY = y + 10;
    const x = Math.min(Math.max(BAR_X + position(r) * ZONE_W, BAR_X + 2), BAR_X + 3 * ZONE_W - 2);
    const zones = STATUSES.map((status, i) =>
        `<rect x="${BAR_X + i * ZONE_W + (i ? 1 : 0)}" y="${barY}" width="${ZONE_W - (i ? 1 : 0)}" height="${BAR_H}" fill="${(status === r.status ? STATUS_COLOR : ZONE_COLOR)[status]}"/>`);
    return `<g><title>${esc(`${r.label}: ${value}, ${STATUS_TEXT[r.status].toLowerCase()} (good up to ${good}, poor above ${poor})`)}</title>` +
        `<rect x="${PAD}" y="${y}" width="${W - 2 * PAD}" height="${ROW_H - 2}" fill="#fff"/>` +
        statusIcon(PAD, y + 7, r.status) + nameLines(y, r) +
        `<text x="${VALUE_X}" y="${y + 22}" class="value">${esc(value)}</text>` +
        `<text x="${VALUE_X}" y="${y + 40}" class="status">${STATUS_TEXT[r.status]}</text>` +
        zones.join('') +
        `<text x="${BAR_X + ZONE_W}" y="${y + 41}" text-anchor="middle" class="note">${esc(good)}</text>` +
        `<text x="${BAR_X + 2 * ZONE_W}" y="${y + 41}" text-anchor="middle" class="note">${esc(poor)}</text>` +
        `<rect x="${f(x - 2.5)}" y="${barY - 5}" width="5" height="${BAR_H + 10}" rx="2" fill="#202124" stroke="#fff"/></g>`;
}

function missingRow(y: number, r: MissingVital): string {
    const lines = wrap(r.reason);
    const top = y + 24 - (lines.length - 1) * 8;
    return `<g><title>${esc(`${r.label}: not measured. ${r.reason}`)}</title>` +
        `<rect x="${PAD}" y="${y}" width="${W - 2 * PAD}" height="${ROW_H - 2}" fill="#fff"/>` +
        `<circle cx="${PAD + 9}" cy="${y + 16}" r="8" fill="none" stroke="#5f6368" stroke-width="1.5" stroke-dasharray="3,2"/>` + nameLines(y, r) +
        `<text x="${VALUE_X}" y="${y + 22}" class="status">Not measured</text>` +
        lines.map((line, i) => `<text x="${BAR_X}" y="${top + i * 16}" class="note">${esc(line)}</text>`).join('') + '</g>';
}

/**
 * One row per metric: status, value, and where the value lies between good and poor. The three zones have the same
 * place in every row, so that rows can be compared although the metrics have different units and limits.
 */
export function buildVitalsChart(title: string, subtitle: string, rows: VitalRow[], { missing = [], notes = [] }: VitalsChartExtras = {}): string {
    const out: string[] = [];
    let y = 56;
    const groups = [{ core: true, heading: 'Core Web Vitals' }, { core: false, heading: 'Other Lighthouse metrics' }];
    let zoneNames = rows.length > 0;
    for (const { core, heading } of groups) {
        const measured = rows.filter(r => !!r.core === core), absent = missing.filter(r => !!r.core === core);
        if (!measured.length && !absent.length) continue;
        out.push(`<text x="${PAD}" y="${y + 17}" class="group">${heading}</text>`);
        if (zoneNames) {
            STATUSES.forEach((status, i) => out.push(`<text x="${BAR_X + (i + 0.5) * ZONE_W}" y="${y + 17}" text-anchor="middle" class="status">${STATUS_TEXT[status]}</text>`));
            zoneNames = false;
        }
        y += HEADING_H;
        for (const [i, row] of [...measured, ...absent].entries()) {
            if (i) out.push(`<line x1="${PAD}" x2="${W - PAD}" y1="${y - 3}" y2="${y - 3}" class="grid"/>`);
            out.push('reason' in row ? missingRow(y, row) : measuredRow(y, row));
            y += ROW_H;
        }
    }
    if (notes.length) out.push(`<line x1="${PAD}" x2="${W - PAD}" y1="${y}" y2="${y}" class="sep"/>`);
    notes.forEach((note, i) => out.push(`<text x="${PAD}" y="${y + 20 + i * NOTE_H}" class="note">${esc(note)}</text>`));
    y += notes.length * NOTE_H + 14;
    return [svgOpen(W, y, STYLE), chartHeader(PAD, title, subtitle), ...out, '</svg>'].join('\n');
}
