import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { buildWebVitalsAudit, injectReportEnhancements, CHART_AUDITS } = await import('lh-pptr-framework/reporting/deepDive.js');
const { formatVitalLimit, vitalValueText, buildVitalsChart } = await import('lh-pptr-framework/reporting/charts/vitalsChart.js');

const DESKTOP: Record<string, { p10: number; median: number }> = {
  'largest-contentful-paint': { p10: 1200, median: 2400 }, 'total-blocking-time': { p10: 150, median: 350 },
  'cumulative-layout-shift': { p10: 0.1, median: 0.25 }, 'first-contentful-paint': { p10: 934, median: 1600 },
  'speed-index': { p10: 1311, median: 2300 },
};
const measured = (id: string, numericValue: number, score: number) => ({ id, score, scoreDisplayMode: 'numeric', numericValue, scoringOptions: DESKTOP[id] });
const lhr = (gatherMode: string, audits: Array<{ id: string }>, extra = {}) => ({
  gatherMode, configSettings: { formFactor: 'desktop', throttlingMethod: 'devtools' }, categories: {},
  audits: Object.fromEntries(audits.map(a => [a.id, a])), ...extra,
});
const build = (...args: Parameters<typeof lhr>) => buildWebVitalsAudit(lhr(...args) as never) as any;
const chartOf = (audit: any) => Buffer.from(audit.details.items[0].value.items[0].chart.split(',')[1], 'base64').toString('utf8');

test('a value never reads as being on the other side of a limit than its status', () => {
  const ms = (value: number, good: number, poor: number) => vitalValueText({ value, good, poor, unit: 'ms' });
  assert.equal(ms(1317, 1311, 2300), '1.32 s');
  assert.equal(formatVitalLimit(1311, 'ms'), '1.311 s');
  assert.equal(ms(1590, 1200, 2400), '1.6 s', 'no more decimals than needed');
  assert.equal(ms(150.3, 150, 350), '150.3 ms');
  assert.equal(ms(2401, 1200, 2400), '2.401 s');
  assert.equal(ms(999.7, 934, 1600), '1.0 s');
  assert.equal(vitalValueText({ value: 0.1004, good: 0.1, poor: 0.25, unit: 'unitless' }), '0.1004');
  const read = (text: string) => parseFloat(text) * (text.endsWith(' s') ? 1000 : 1);
  for (let value = 1; value < 3000; value += 0.7) {
    for (const limit of [1311, 2300]) assert.equal(read(ms(value, 1311, 2300)) > limit, value > limit, `${value} against ${limit}`);
  }
});

test('a small layout shift differs from none', () => {
  const cls = (value: number) => vitalValueText({ value, good: 0.1, poor: 0.25, unit: 'unitless' });
  assert.deepEqual([0, 0.0024, 0.0001].map(cls), ['0', '0.002', '< 0.001']);
});

test('an interaction without input says that and why INP is missing', () => {
  const audit = build('timespan', [measured('total-blocking-time', 54, 1), measured('cumulative-layout-shift', 0, 1),
    { id: 'interaction-to-next-paint', score: null, scoreDisplayMode: 'notApplicable' } as never]);
  assert.equal(audit.displayValue, '2 good · Not measured: INP');
  const svg = chartOf(audit);
  assert.ok(svg.includes('Not measured') && svg.includes('Chrome recorded no click, tap or key press'));
  assert.ok(svg.includes('Only measured in page loads: LCP, FCP, SI.'));
});

test('one metric without a value keeps its row, with Lighthouse\'s reason', () => {
  const audit = build('navigation', [measured('first-contentful-paint', 500, 1),
    { id: 'largest-contentful-paint', score: null, scoreDisplayMode: 'error', errorMessage: 'No LCP <here>' } as never]);
  assert.equal(audit.displayValue, '1 good · Not measured: LCP');
  assert.ok(chartOf(audit).includes('No LCP &lt;here&gt;'));
  assert.ok(chartOf(audit).includes('Left out by the configuration of this run: TBT, CLS, SI.'));
});

test('a failed page load gives the reason once and no empty chart', () => {
  const audit = build('navigation', Object.keys(DESKTOP).map(id => ({ id, score: null, scoreDisplayMode: 'error', errorMessage: 'Status code: 500' })));
  assert.equal(audit.displayValue, 'Not measured: LCP, TBT, CLS, FCP, SI');
  assert.equal(audit.explanation, 'Status code: 500');
  assert.equal(audit.details, undefined);
  assert.equal(build('snapshot', []), undefined);
});

test('the table compares with Google\'s limits and gives the share of the performance score', () => {
  const performance = { auditRefs: [{ id: 'largest-contentful-paint', weight: 25 }, { id: 'cumulative-layout-shift', weight: 25 }, { id: 'speed-index', weight: 50 }] };
  const audit = build('navigation', [measured('largest-contentful-paint', 2900, 0.36), measured('cumulative-layout-shift', 0.01, 1),
    measured('speed-index', 900, 0.98)], { categories: { performance } });
  assert.deepEqual(audit.details.items[1].value.items.map((r: any) => [r.weight, r.official]), [
    ['25%', 'Good up to 2.5 s, poor above 4.0 s'], ['25%', 'Same as here'], ['50%', 'None, a lab metric'],
  ]);
  assert.ok(audit.description.includes('stricter than Google\'s limits'));
  assert.equal(audit.numericValue, undefined);
});

test('zones have the same place in every row and the mark is in the zone of the status', () => {
  const svg = buildVitalsChart('t', 's', [
    { label: 'a', value: 10, good: 100, poor: 200, unit: 'ms', status: 'good' },
    { label: 'b', value: 150, good: 100, poor: 200, unit: 'ms', status: 'average' },
    { label: 'c', value: 90000, good: 100, poor: 200, unit: 'ms', status: 'poor' },
  ]);
  const zones = [...svg.matchAll(/<rect x="(\d{3})" y="\d+" width="(\d+)" height="16"/g)].map(m => [Number(m[1]), Number(m[1]) + Number(m[2])]);
  const marks = [...svg.matchAll(/<rect x="([\d.]+)"[^>]*rx="2" fill="#202124"/g)].map(m => Number(m[1]) + 2.5);
  assert.equal(marks.length, 3);
  assert.deepEqual(zones.slice(0, 3), zones.slice(3, 6));
  marks.forEach((x, row) => { const [from, to] = zones[row * 3 + row]!; assert.ok(x >= from! && x <= to!, `row ${row}`); });
  assert.ok(!/font-size:(\d|1[01])(\.\d+)?px/.test(svg.slice(svg.lastIndexOf('<style>'), svg.lastIndexOf('</style>'))));
});

test('the report script is valid and never turns chart markup into live HTML', () => {
  const html = injectReportEnhancements('<html><head></head><body></body></html>');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  assert.doesNotThrow(() => new Function(script));
  assert.ok(!/innerHTML|document\.write|insertAdjacentHTML/.test(script));
  for (const id of CHART_AUDITS) assert.ok(script.includes(`[id=\\"${id}\\"] .lh-thumbnail`), id);
});
