import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { functionHotspots, mainThreadProfiles } = await import('lh-pptr-framework/settings/audits/cpu-profile-analysis.js');

const APP = 'https://x.com/app.js';
const LIB = 'https://x.com/lib.js';
const TIME_ORIGIN = 1_000_000; // µs

// (root) → main → heavy → recurse → recurse;  (root) → (idle)
const profile = {
  startTime: TIME_ORIGIN,
  nodes: [
    { id: 1, callFrame: { functionName: '(root)', url: '' } },
    { id: 2, parent: 1, callFrame: { functionName: 'main', url: APP, lineNumber: 9, columnNumber: 0 } },
    { id: 3, parent: 2, callFrame: { functionName: 'heavy', url: APP, lineNumber: 19, columnNumber: 4 } },
    { id: 4, parent: 1, callFrame: { functionName: '(idle)', url: '' } },
    { id: 5, parent: 3, callFrame: { functionName: 'recurse', url: LIB, lineNumber: 3, columnNumber: 2 } },
    { id: 6, parent: 5, callFrame: { functionName: 'recurse', url: LIB, lineNumber: 3, columnNumber: 2 } },
  ],
  // Sample times (ms): 0, 1, 2, 3, 4, 5, 70, 71 — the 65 ms gap after 5 ms is capped at 10 ms.
  samples: [3, 3, 6, 6, 4, 2, 3, 2],
  timeDeltas: [0, 1000, 1000, 1000, 1000, 1000, 65000, 1000],
};

test('self and total time per function inside long tasks (Bottom-Up)', () => {
  const hotspots = functionHotspots([profile], TIME_ORIGIN, [[0, 60]]);
  const pick = (name: string) => {
    const h = hotspots.find(x => x.functionName === name)!;
    return [h.selfInLongTasks, h.totalInLongTasks, h.selfTime];
  };
  assert.deepEqual(hotspots.map(h => h.functionName), ['main', 'heavy', 'recurse']);
  assert.deepEqual(pick('main'), [10, 14, 10]);    // capped gap; total includes the callees
  assert.deepEqual(pick('heavy'), [2, 4, 3]);      // 1 ms more self time outside the long task
  assert.deepEqual(pick('recurse'), [2, 2, 2]);    // recursion counted once in the total
  const heavy = hotspots.find(h => h.functionName === 'heavy')!;
  assert.deepEqual([heavy.url, heavy.lineNumber, heavy.columnNumber], [APP, 19, 4]);
});

test('samples outside long tasks only count as overall self time; idle and root are ignored', () => {
  const hotspots = functionHotspots([profile], TIME_ORIGIN, []);
  assert.ok(hotspots.every(h => h.selfInLongTasks === 0 && h.totalInLongTasks === 0));
  assert.equal(hotspots.find(h => h.functionName === 'main')!.selfTime, 10);
  assert.ok(!hotspots.some(h => h.functionName === '(idle)' || h.functionName === '(root)'));
});

test('time in browser functions counts for the function that called them', () => {
  // (root) → render → insertRows → appendChild (browser);  (root) → (garbage collector);  insertRows → eval code
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '' } },
    { id: 2, parent: 1, callFrame: { functionName: 'render', url: APP, lineNumber: 0, columnNumber: 0 } },
    { id: 3, parent: 2, callFrame: { functionName: 'insertRows', url: APP, lineNumber: 9, columnNumber: 0 } },
    { id: 4, parent: 3, callFrame: { functionName: 'appendChild' } },
    { id: 5, parent: 1, callFrame: { functionName: '(garbage collector)' } },
    { id: 6, parent: 3, callFrame: { functionName: '', url: '', lineNumber: 0, columnNumber: 0 } },
  ];
  const hotspots = functionHotspots([{ startTime: TIME_ORIGIN, nodes, samples: [3, 4, 4, 4, 5, 6, 1], timeDeltas: [0, 1000, 1000, 1000, 1000, 1000, 1000] }], TIME_ORIGIN, [[0, 60]]);
  const of = (name: string) => hotspots.find(h => h.functionName === name)!;
  assert.deepEqual(hotspots.map(h => h.functionName), ['insertRows', '(garbage collector)', 'render']);
  assert.equal(of('insertRows').selfInLongTasks, 5);
  assert.deepEqual(of('insertRows').browserCalls, [{ name: 'appendChild', ms: 3 }, { name: 'eval code', ms: 1 }]);
  assert.deepEqual([of('render').selfInLongTasks, of('render').totalInLongTasks], [0, 5]);
  assert.deepEqual(of('insertRows').calledFrom.map(f => f.functionName), ['render']);
  assert.deepEqual([of('(garbage collector)').selfInLongTasks, of('(garbage collector)').calledFrom], [1, []]); // nobody to blame
});

test('the callers are those that led to most of the time', () => {
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '' } },
    ...['openPage', 'refresh'].map((functionName, i) => ({ id: 2 + i, parent: 1, callFrame: { functionName, url: APP, lineNumber: i, columnNumber: 0 } })),
    { id: 4, parent: 2, callFrame: { functionName: 'sort', url: LIB, lineNumber: 5, columnNumber: 0 } },
    { id: 5, parent: 3, callFrame: { functionName: 'sort', url: LIB, lineNumber: 5, columnNumber: 0 } },
  ];
  const [sort] = functionHotspots([{ startTime: TIME_ORIGIN, nodes, samples: [4, 5, 5, 5, 1], timeDeltas: [0, 1000, 1000, 1000, 1000] }], TIME_ORIGIN, [[0, 60]]);
  assert.deepEqual([sort!.functionName, sort!.selfInLongTasks, sort!.calledFrom.map(f => f.functionName)], ['sort', 4, ['refresh']]);
});

test("Puppeteer's and Lighthouse's own code is left out", () => {
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '' } },
    { id: 2, parent: 1, callFrame: { functionName: 'poll', url: 'pptr:internal', lineNumber: 3, columnNumber: 0 } },
    { id: 3, parent: 2, callFrame: { functionName: 'requestAnimationFrame' } },
    { id: 4, parent: 1, callFrame: { functionName: 'collect', url: '_lighthouse-eval.js', lineNumber: 3, columnNumber: 0 } },
    { id: 5, parent: 2, callFrame: { functionName: 'openMenu', url: APP, lineNumber: 7, columnNumber: 0 } }, // the page's code, started by the test
  ];
  const hotspots = functionHotspots([{ startTime: TIME_ORIGIN, nodes, samples: [2, 3, 4, 5, 1], timeDeltas: [0, 1000, 1000, 1000, 1000] }], TIME_ORIGIN, [[0, 60]]);
  assert.deepEqual(hotspots.map(h => [h.functionName, h.selfInLongTasks, h.calledFrom]), [['openMenu', 1, []]]);
});

test('profiles of cross-site frames are kept apart, although every process counts its ids from 0x1', () => {
  const PAGE = { pid: 10, tid: 11 }, AD = { pid: 20, tid: 21 };
  const start = (thread: { pid: number; tid: number }) => ({ name: 'Profile', id: '0x1', ...thread, ts: TIME_ORIGIN, args: { data: { startTime: TIME_ORIGIN } } });
  const chunk = (thread: { pid: number; tid: number }, functionName: string, samples: number) => ({
    name: 'ProfileChunk', id: '0x1', pid: thread.pid, tid: 99, ts: TIME_ORIGIN, // chunks come from V8's profiler thread
    args: { data: { cpuProfile: { nodes: [{ id: 1, callFrame: { functionName, url: APP, lineNumber: 0, columnNumber: 0 } }], samples: Array(samples).fill(1) }, timeDeltas: Array(samples).fill(1000) } },
  });
  const names = (events: unknown[]) => {
    const profiles = mainThreadProfiles(events as never, [{ ...PAGE, name: 'RunTask' }] as never);
    return functionHotspots(profiles, TIME_ORIGIN, [[0, 60]]).map(h => [h.functionName, h.selfInLongTasks]);
  };
  // The frame's profile starts last: Lighthouse alone would keep only that one, and the page would have no samples.
  assert.deepEqual(names([start(PAGE), chunk(PAGE, 'pageCode', 4), start(AD), chunk(AD, 'adCode', 9)]), [['pageCode', 3]]);
  // The page's profile starts last: Lighthouse alone would add the frame's samples to it.
  assert.deepEqual(names([start(AD), start(PAGE), chunk(PAGE, 'pageCode', 4), chunk(AD, 'adCode', 9)]), [['pageCode', 3]]);
  assert.deepEqual(names([start(AD), chunk(AD, 'adCode', 9)]), []);
});
