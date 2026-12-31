import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const analysis = await import('lh-pptr-framework/settings/audits/main-thread-analysis.js');
const { chartEnd, outsideNote, scriptRows } = await import('lh-pptr-framework/settings/audits/main-thread-timeline.js');
const { ACTIVITY_CLASSES, buildActivityChart } = await import('lh-pptr-framework/reporting/charts/activityChart.js');
const { TASK_GROUP_ORDER } = await import('lh-pptr-framework/reporting/charts/svg.js');

type Task = Parameters<typeof analysis.summarizeTask>[0];
const APP = 'https://x.com/app.js';

function task(start: number, end: number, extra: Partial<Task> = {}): Task {
  return { startTime: start, endTime: end, duration: end - start, selfTime: end - start, group: { id: 'scriptEvaluation' }, children: [], attributableURLs: [APP], event: {}, ...extra };
}

test('the chart covers the whole recording when the page stays busy in small tasks', () => {
  // 8 ms of work in every frame of 16 ms, for 6 s. The deep-dive timeline ends at 500 ms.
  const animation = Array.from({ length: 375 }, (_, i) => task(i * 16, i * 16 + 8));
  assert.equal(chartEnd(animation, 500, 6000), 6000);
  assert.equal(outsideNote(animation, 6000), undefined);
  // A page that is done: the few late tasks don't stretch the chart.
  const done = [task(100, 300), task(4000, 4008)];
  assert.equal(chartEnd(done, 500, 6000), 500);
});

test('busy time outside the chart is stated', () => {
  const tasks = [task(-20, 5), task(100, 300), task(490, 510), task(4000, 4060)];
  assert.deepEqual(analysis.busyOutside(tasks, 500), { before: 20, after: 70 });
  assert.equal(outsideNote(tasks, 500), 'Busy time outside this chart: 20 ms before 0, 70 ms after 500 ms');
});

test('script rows and columns add up to the total, with a row for the scripts that are cut off', () => {
  const byName = new Map(Array.from({ length: 20 }, (_, i) => [`https://x.com/${i}.js`, {
    scriptEvaluation: 100 - i, scriptParseCompile: 1, garbageCollection: 2, styleLayout: 3, paintCompositeRender: 4, parseHTML: 5, other: 6, total: 121 - i,
  }] as const));
  const rows = scriptRows(byName, () => '1st party', 15);
  assert.equal(rows.length, 16);
  assert.equal(rows[15]!.url, '5 more scripts and pages');
  assert.equal(rows.reduce((s, r) => s + r.total, 0), [...byName.values()].reduce((s, e) => s + e.total, 0));
  for (const r of rows) assert.equal(r.scripting + r.compile + r.rendering + r.other, r.total);
  assert.equal(scriptRows(new Map([...byName].slice(0, 16)), () => '', 15).length, 16, 'a rest of one script is shown as itself');
});

test('time per script and bin: the innermost task counts, nothing is lost', () => {
  const child = task(30, 50, { attributableURLs: ['https://x.com/lib.js'] });
  const top = task(0, 100, { children: [child], selfTime: 80 });
  child.parent = top;
  const bins = analysis.scriptBins([top], 100, 4, t => t.attributableURLs[0]!);
  assert.deepEqual([...bins], [[APP, [25, 5, 25, 25]], ['https://x.com/lib.js', [0, 20, 0, 0]]]);
  assert.equal(analysis.scriptBins([top], Infinity, 4, () => APP).size, 0);
});

test('code of the test is named without the path of the test file', () => {
  const evaluated = 'pptr:evaluate;file%3A%2F%2F%2FC%3A%2FUsers%2Fjane%2Fsuite.js%3A12%3A3';
  assert.equal(analysis.shortScriptName(evaluated), analysis.TEST_CODE);
  assert.ok(analysis.isTestCode(evaluated) && analysis.isTestCode('pptr:internal') && analysis.isTestCode('_lighthouse-eval.js'));
  assert.ok(analysis.isTestCode(analysis.TEST_CODE));
  assert.ok(!analysis.isTestCode('https://x.com/puppeteer/lighthouse.js') && !analysis.isTestCode('Unattributable'));
});

test('activity chart: every activity has a class, columns are to scale, tooltips and labels are complete', () => {
  assert.deepEqual(ACTIVITY_CLASSES.flatMap(c => c.groups).sort(), [...TASK_GROUP_ORDER].sort());
  const svg = buildActivityChart({
    title: 'Main <thread>', subtitle: 's', note: 'n', endMs: 100, binMs: 50,
    bins: [{ scriptEvaluation: 15, scriptParseCompile: 10, styleLayout: 25 }, { parseHTML: 10 }],
    binNotes: ['<app>.js: 25 ms', ''],
    longTasks: [{ start: 0, duration: 60, label: 'Mostly app.js: 60 ms' }],
    lanes: [{ label: '<app>.js', sublabel: 'x.com', bins: [25, 0] }],
    markers: [{ t: 20, label: 'FCP', color: '#1a73e8' }, { t: 20, label: 'LCP', color: '#0cce6b' }, { t: 99, label: 'TTI', color: '#f5a623' }],
  });
  const count = (needle: string) => svg.split(needle).length - 1;
  assert.ok(!svg.includes('<thread>') && !svg.includes('<app>'), 'text is escaped');
  assert.equal(count('<g'), count('</g>'));
  assert.match(svg, /<path d="M214\.0 \d+\.0v-65\.0h[\d.]+v65\.0z" fill="#f4b400"\/>/, 'JavaScript fills half of the first column (130 high)');
  assert.ok(svg.includes('0 ms – 50 ms: 100% busy (50 ms)\nJavaScript 25 ms · Style &amp; layout 25 ms\n&lt;app&gt;.js: 25 ms'));
  assert.ok(svg.includes('50 ms – 100 ms: 20% busy (10 ms)\nParse HTML &amp; CSS 10 ms'));
  assert.equal(count('fill="url(#blocking)"'), 1);
  assert.ok(svg.includes('>FCP, LCP 20 ms<'), 'markers at the same time share a label');
  assert.match(svg, /text-anchor="end" class="lbl halo">TTI 99 ms</, 'a label at the right edge stays inside the chart');
});
