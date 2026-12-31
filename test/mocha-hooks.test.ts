import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIsolated } from './helpers.ts';

/** Runs the hooks with a fake browser. `calls` lists what afterHook did, `run()` returns the error message of a hook. */
const setup = `
const LB = (await fw('core/browser.js')).default;
const CreateReport = (await fw('reporting/createReport.js')).default;
const calls = [];
LB.prototype.init = async () => {};
LB.prototype.start = async function () { this.page = {}; this.flow = {}; };
LB.prototype.snapshot = async () => { calls.push('snapshot'); };
LB.prototype.closeBrowser = async () => { calls.push('close'); };
CreateReport.prototype.createReports = async () => { calls.push('report'); };
const { beforeHook, afterHook } = await fw('settings/mochaHooks.js');
const run = hook => hook.call({ timeout() {} }).then(() => null, error => error.message);
`;

test('afterHook fails the run when the report could not be created, after closing the browser', () => {
  const result = runIsolated(`${setup}
LB.prototype.snapshot = async () => { calls.push('snapshot'); throw new Error('page crashed'); };
LB.prototype.closeBrowser = async () => { calls.push('close'); throw new Error('Connection closed.'); };
await beforeHook();
print({ error: await run(afterHook), calls });
`);
  // An open browser would keep the Mocha process running forever.
  assert.deepEqual(result, { error: "The report couldn't be created: Error: page crashed", calls: ['snapshot', 'close'] });
});

test('afterHook creates one report, although every spec file registers it', () => {
  const result = runIsolated(`${setup}
await beforeHook();
await beforeHook();
print({ errors: [await run(afterHook), await run(afterHook)], calls });
`);
  assert.deepEqual(result, { errors: [null, null], calls: ['snapshot', 'report', 'close'] });
});

test('afterHook adds no second error when the browser could not be started', () => {
  const result = runIsolated(`${setup}
LB.prototype.init = async () => { throw new Error('no Chrome'); };
print({ errors: [await run(beforeHook), await run(afterHook)], calls });
`);
  assert.deepEqual(result, { errors: ['no Chrome', null], calls: [] });
});
