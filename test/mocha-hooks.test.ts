import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIsolated } from './helpers.ts';

test('afterHook closes the browser even when the report fails, and survives a failing close', () => {
  const calls = runIsolated<string[]>(`
const LB = (await fw('core/browser.js')).default;
const calls = [];
LB.prototype.init = async () => {};
LB.prototype.start = async function () { this.page = {}; this.flow = {}; };
LB.prototype.snapshot = async () => { calls.push('snapshot'); throw new Error('page crashed'); };
LB.prototype.closeBrowser = async () => { calls.push('close'); throw new Error('Connection closed.'); };
const { beforeHook, afterHook } = await fw('settings/mochaHooks.js');
await beforeHook();
await afterHook.call({ timeout() {} });
print(calls);
`);
  // An open browser would keep the Mocha process running forever.
  assert.deepEqual(calls, ['snapshot', 'close']);
});
