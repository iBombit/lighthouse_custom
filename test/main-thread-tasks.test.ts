import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { default: MainThreadTasksAudit, scriptLabel, scriptLanes } = await import('lh-pptr-framework/settings/audits/main-thread-tasks.js');
const { buildTaskLanesChart, formatMs } = await import('lh-pptr-framework/settings/audits/main-thread-tasks-chart.js');

const APP = 'https://shop.example/static/app.js';
const VENDOR = 'https://cdn.vendor.example/v.js';
/** What Puppeteer names the scripts of a test on Windows. */
const PPTR = 'pptr:evaluate;file%3A%2F%2F%2FC%3A%2FUsers%2Fsomebody%2Ftests%2Fshop.test.js%3A10%3A5';

const FRAME = 'MAIN';
const PID = 1, TID = 1;
type Work = [name: string, startMs: number, durationMs: number, url?: string];

/** Artifacts of a timespan with one `RunTask` per entry of `tasks` and the given script events in it. */
function timespan(tasks: Array<{ start: number; duration: number; work?: Work[]; unfinished?: boolean }>, gatherMode = 'timespan') {
  const us = (ms: number) => 1_000_000 + Math.round(ms * 1000);
  const base = { pid: PID, tid: TID, cat: 'devtools.timeline' };
  const end = Math.max(0, ...tasks.map(t => t.start + t.duration)) + 100;
  const traceEvents = [
    { ...base, cat: '__metadata', ph: 'M', name: 'thread_name', ts: 0, args: { name: 'CrRendererMain' } },
    { ...base, ph: 'I', name: 'TracingStartedInBrowser', ts: us(-50), args: { data: { frameTreeNodeId: 1, persistentIds: true, frames: [{ frame: FRAME, url: 'https://shop.example/', name: '', processId: PID }] } } },
    { ...base, ph: 'R', cat: 'blink.user_timing', name: 'navigationStart', ts: us(0), args: { frame: FRAME, data: { documentLoaderURL: 'https://shop.example/', isLoadingMainFrame: true, navigationId: 'N1' } } },
    ...tasks.flatMap(t => [
      t.unfinished
        ? { ...base, ph: 'B', name: 'RunTask', ts: us(t.start), args: {} }
        : { ...base, ph: 'X', name: 'RunTask', ts: us(t.start), dur: t.duration * 1000, args: {} },
      ...(t.work ?? []).map(([name, start, duration, url]) => ({ ...base, ph: 'X', name, ts: us(start), dur: duration * 1000, args: { data: url ? { url, frame: FRAME } : {} } })),
    ]),
    { ...base, ph: 'I', name: 'end', ts: us(end), args: {} },
  ];
  return {
    Trace: { traceEvents }, DevtoolsLog: [], SourceMaps: [], HostDPR: 1,
    URL: { finalDisplayedUrl: 'https://shop.example/', requestedUrl: 'https://shop.example/', mainDocumentUrl: 'https://shop.example/' },
    GatherContext: { gatherMode },
  };
}

interface Row { startTime: number; duration: number; blockingTime?: number; tbtImpact?: number; activity: string; script: string | { text: string; url: string }; subItems?: { items: Array<{ scriptMs: number; script: Row['script'] }> } }
interface Section { title: string; description: string; value: { headings: Array<{ key: string }>; items: Row[] } }

async function audit(artifacts: object) {
  const settings = { formFactor: 'desktop', throttlingMethod: 'provided', throttling: { cpuSlowdownMultiplier: 1 }, screenEmulation: {} };
  const product = await MainThreadTasksAudit.audit(artifacts as never, { settings, options: {}, computedCache: new Map() } as never);
  const sections = (product.details as unknown as { items: Section[] } | undefined)?.items ?? [];
  const table = sections.find(s => s.title === 'Tasks');
  return { product, sections, table, rows: table?.value.items ?? [], columns: table?.value.headings.map(h => h.key) ?? [] };
}
const nameOf = (script: Row['script']) => (typeof script === 'string' ? script : script.text);

test('a task in which several scripts ran lists each with its time', async () => {
  const { product, rows } = await audit(timespan([{ start: 10, duration: 100, work: [['EvaluateScript', 10, 70, APP], ['EvaluateScript', 80, 28, VENDOR]] }]));
  assert.equal(product.displayValue, '1 task · 1 long');
  assert.equal(nameOf(rows[0].script), 'app.js (shop.example)');
  // Lighthouse gives the 2 ms of the task around the scripts to the first one.
  const parts = rows[0].subItems!.items.map(i => [nameOf(i.script), Math.round(i.scriptMs)]);
  assert.deepEqual(parts, [['app.js (shop.example)', 72], ['v.js (cdn.vendor.example)', 28]]);
  assert.equal(rows[0].blockingTime, 50);
  assert.equal(rows[0].tbtImpact, 50);
  assert.equal(rows[0].activity, 'Script evaluation (98%)');
});

test('scripts of Puppeteer and Lighthouse are named without the path of the test file', async () => {
  const { product, rows } = await audit(timespan([
    { start: 10, duration: 20, work: [['EvaluateScript', 10, 12, PPTR], ['EvaluateScript', 22, 8, 'pptr:internal']] },
    { start: 40, duration: 10, work: [['EvaluateScript', 40, 10, '_lighthouse-eval.js']] },
    { start: 60, duration: 10, work: [['EvaluateScript', 60, 10, APP]] },
  ]));
  assert.deepEqual(rows.map(r => nameOf(r.script)), ['Started by the test (Puppeteer or Lighthouse)', 'Started by the test (Puppeteer or Lighthouse)', 'app.js (shop.example)']);
  assert.equal(rows[0].subItems, undefined, 'both names are the test');
  const chart = (product.details as unknown as { items: Array<{ value: { items: Array<{ chart?: string }> } }> }).items[0].value.items[0].chart!;
  const text = JSON.stringify(product) + Buffer.from(chart.split(',')[1], 'base64').toString();
  assert.doesNotMatch(text, /somebody|pptr:|_lighthouse-eval/);
});

test('blob: and data: scripts get a readable name', () => {
  assert.equal(scriptLabel('blob:https://shop.example/0b9ff1a6-5a31-4a6e-9b0f-0123456789ab'), 'Script in a blob: URL (shop.example)');
  assert.equal(scriptLabel('blob:null/0b9ff1a6'), 'Script in a blob: URL');
  assert.equal(scriptLabel(`data:text/javascript,${'x'.repeat(5000)}`), 'Script in a data: URL');
});

test('short tasks are left out with their number and time, and columns that would be empty too', async () => {
  const { product, table, rows, columns } = await audit(timespan([{ start: 0, duration: 20 }, { start: 30, duration: 4 }, { start: 40, duration: 3 }]));
  assert.equal(product.displayValue, '1 task · 0 long');
  assert.equal(rows.length, 1);
  assert.match(table!.description, /2 tasks of 5 ms or less are left out: 7 ms in total\./);
  assert.deepEqual(columns, ['startTime', 'duration', 'activity', 'script']);
});

test('of hundreds of tasks the longest are listed in start order, and the rest is stated', async () => {
  const tasks = Array.from({ length: 200 }, (_, i) => ({ start: i * 100, duration: i % 10 === 0 ? 60 : 10 }));
  const { product, table, rows, sections } = await audit(timespan(tasks));
  assert.equal(product.displayValue, '200 tasks · 20 long');
  assert.equal(rows.length, 50);
  assert.equal(rows.filter(r => r.duration > 50).length, 20);
  assert.ok(rows.every((r, i) => i === 0 || r.startTime > rows[i - 1].startTime));
  assert.match(table!.description, /^The 50 longest of 200 tasks in start order\. The other 150 took up to 10 ms each, 1\.50 s in total\./);
  assert.match(sections[0].title, /Sequence/);
});

test('without a TBT window the audit says so and claims nothing about TBT', async () => {
  // No first contentful paint in the trace.
  const { product, rows, columns } = await audit(timespan([{ start: 10, duration: 90 }], 'navigation'));
  assert.match(String(product.explanation), /TBT window could not be computed/);
  assert.ok(!columns.includes('tbtImpact'));
  assert.equal(rows[0].tbtImpact, undefined);
  assert.equal(rows[0].blockingTime, 40);
});

test('a task that the end of the step cut off is named and not counted in TBT, as in Lighthouse', async () => {
  // The trace ends 100 ms after the last task's 90 ms.
  const { product, rows } = await audit(timespan([{ start: 10, duration: 80 }, { start: 200, duration: 90, unfinished: true }]));
  assert.deepEqual(rows.map(r => [Math.round(r.duration), Math.round(r.blockingTime!), Math.round(r.tbtImpact!)]), [[80, 30, 30], [190, 140, 0]]);
  assert.match(String(product.warnings), /ended while a task was running \(since 200 ms\)\. Only its first 190 ms/);
});

test('work from before the navigation is explained', async () => {
  const { table, rows } = await audit(timespan([{ start: -30, duration: 20 }, { start: 10, duration: 20 }], 'navigation'));
  assert.equal(Math.round(rows[0].startTime), -30);
  assert.match(table!.description, /A negative start is work from before the navigation/);
});

test('a step without a task over 5 ms is not applicable', async () => {
  const { product } = await audit(timespan([{ start: 10, duration: 3 }]));
  assert.equal(product.notApplicable, true);
  assert.equal(product.score, null);
  assert.equal(product.explanation, 'No main-thread task took longer than 5 ms. 1 task of 5 ms or less is left out: 3 ms in total.');
});

type LaneTask = Parameters<typeof scriptLanes>[0][number];
const laneTask = (start: number, end: number, url: string, children: LaneTask[] = []): LaneTask => ({
  startTime: start, endTime: end, duration: end - start, selfTime: end - start - children.reduce((s, c) => s + c.duration, 0),
  group: { id: 'scriptEvaluation' }, children, attributableURLs: [url], event: {},
});
const partyOf = (url: string) => (url === APP ? 'first' as const : 'third' as const);

test('lanes have the times at which each script ran, without the scripts it called', () => {
  const lanes = scriptLanes([laneTask(0, 100, APP, [laneTask(20, 60, VENDOR)])], t => t.attributableURLs[0], partyOf);
  assert.deepEqual(lanes.map(l => [l.party, l.totalMs, l.segments]), [
    ['first', 60, [{ start: 0, end: 20 }, { start: 60, end: 100 }]],
    ['third', 40, [{ start: 20, end: 60 }]],
  ]);
});

test('scripts after the eighth share a lane, and no time is lost', () => {
  const tasks = Array.from({ length: 12 }, (_, i) => laneTask(i * 100, i * 100 + 50 - i, `https://cdn.example/${i}.js`));
  const lanes = scriptLanes(tasks, t => t.attributableURLs[0], partyOf);
  assert.equal(lanes.length, 9);
  assert.equal(lanes[8].label, '4 other scripts');
  assert.equal(lanes.reduce((s, l) => s + l.totalMs, 0), tasks.reduce((s, t) => s + t.duration, 0));
  assert.equal(scriptLanes(tasks.slice(0, 9), t => t.attributableURLs[0], partyOf).length, 9);
});

test('the chart escapes script names and stays small with thousands of tasks', () => {
  const segments = Array.from({ length: 20000 }, (_, i) => ({ start: i * 10, end: i * 10 + 6 }));
  const svg = buildTaskLanesChart({
    title: 'T', subtitle: 'S', startMs: 0, endMs: 200000,
    lanes: [{ label: '<b>&', tooltip: '"><script>', party: 'third', totalMs: 120000, segments }],
    longTasks: [{ start: 100, end: 200 }], markers: [{ t: 500, label: 'FCP', color: '#1a73e8' }, { t: 300000, label: 'LCP', color: '#0cce6b' }],
  });
  assert.ok(svg.length < 20000, `${svg.length} characters`);
  assert.ok(['<b>', '"><script', 'LCP', 'NaN'].every(text => !svg.includes(text)));
  assert.match(svg, /FCP 500 ms/);
  // The script ran for 60 % of the time that the joined bar covers.
  assert.match(svg, /fill-opacity="0\.60"/);
});

test('milliseconds are written with a space and a readable unit', () => {
  assert.deepEqual([0, 0.2, 7.4, 999.7, 1250, 12340].map(formatMs), ['0 ms', '< 1 ms', '7 ms', '1.00 s', '1.25 s', '12.3 s']);
});
