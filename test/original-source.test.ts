import { test } from 'node:test';
import assert from 'node:assert/strict';
import SDK from 'lighthouse/core/lib/cdt/SDK.js';
import { chdirToTemp } from './helpers.ts';

chdirToTemp();
const { originalFunction, shortSourcePath } = await import('lh-pptr-framework/settings/audits/original-source.js');

// Two modules bundled and minified by esbuild 0.2x: `function hashPasswords(ms)` and `const rankItems = (ms) =>`.
const code = '(()=>{function t(r){let o=0;for(;o<r;)o++;return o}var m=r=>{let o=r;return o*2};t(1);m(2);})();';
const map = {
  version: 3,
  sources: ['webpack://shop/./src/crypto.ts', '../src/rank.ts'],
  names: ['hashPasswords', 'ms', 'rankItems'],
  // Segments: `t` → hashPasswords, `r` → ms;  `m` → rankItems, `r` → ms
  mappings: '',
};

/** Encodes [generatedColumn, source, line, column, name] segments of the first line. */
function encode(segments: number[][]): string {
  const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const vlq = (n: number) => { let v = n < 0 ? (-n << 1) | 1 : n << 1, s = ''; do { const d = v & 31; v >>>= 5; s += digits[v ? d | 32 : d]; } while (v); return s; };
  const last = [0, 0, 0, 0, 0];
  return segments.map(segment => segment.map((value, i) => { const s = vlq(value - last[i]!); last[i] = value; return s; }).join('')).join(',');
}
const at = (text: string) => code.indexOf(text);
map.mappings = encode([
  [at('t(r)'), 0, 2, 16, 0], [at('t(r)') + 1, 0, 2, 29], [at('r){'), 0, 2, 30, 1],
  [at('m=r=>'), 1, 6, 13, 2], [at('r=>{'), 1, 6, 26, 1], [at('t(1)'), 1, 9, 0],
]);
const bundle = { rawMap: map, map: new SDK.SourceMap('https://x.com/b.js', 'https://x.com/b.js.map', map as never), script: { url: 'https://x.com/b.js', content: code } } as never;

test('minified functions are found in their original source', () => {
  // V8 reports the position of the parameters: "(" of a function, the parameter of an arrow function.
  const declared = originalFunction(bundle, { functionName: 't', url: 'https://x.com/b.js', lineNumber: 0, columnNumber: at('t(r)') + 1 });
  assert.deepEqual([declared!.name, declared!.file, declared!.line], ['hashPasswords', 'src/crypto.ts', 2]);
  const arrow = originalFunction(bundle, { functionName: 'm', url: 'https://x.com/b.js', lineNumber: 0, columnNumber: at('r=>{') });
  assert.deepEqual([arrow!.name, arrow!.file, arrow!.line], ['rankItems', 'src/rank.ts', 6], 'not "ms", the name at the reported position');
});

test('without a name in the source map the function keeps its name, without a map there is no result', () => {
  const position = { url: 'https://x.com/b.js', lineNumber: 0, columnNumber: at('r=>{') };
  assert.equal(originalFunction(bundle, { functionName: 'Store.load', ...position })!.name, 'Store.load');
  assert.equal(originalFunction(bundle, { functionName: '', ...position })!.name, '(anonymous)');
  assert.equal(originalFunction(undefined, { functionName: 'm', ...position }), undefined);
  assert.equal(originalFunction(bundle, { functionName: 'appendChild' }), undefined);
});

test('only the whole identifier counts as the name of the function', () => {
  const nameOf = (content: string, functionName: string, names: Record<string, number>) => {
    const findEntry = (_: number, column: number) => ({ sourceURL: 'a.ts', sourceLineNumber: 0, sourceColumnNumber: 0, name: Object.keys(names).find(n => names[n] === column) });
    return originalFunction({ map: { findEntry }, script: { content } } as never, { functionName, lineNumber: 0, columnNumber: content.indexOf('=>') - 1 })!.name;
  };
  assert.equal(nameOf('var $t=1,t=e=>e.t(at)', 't', { load: 9 }), 'load', 'not $t');
  assert.equal(nameOf('x.t=1,at=e=>e', 't', { load: 2 }), 't', 'neither x.t nor at');
  assert.equal(nameOf('$=e=>e', '$', { select: 0 }), 'select');
});

test('source paths are shortened to what is found in the project', () => {
  assert.deepEqual(['webpack://shop/./src/cart.ts?1a2b', 'webpack:///./src/cart.ts', '../../src/cart.ts', 'src/cart.ts', 'webpack://shop/./node_modules/lib/index.js', 'https://x.com/src/cart.ts'].map(shortSourcePath),
    ['src/cart.ts', 'src/cart.ts', 'src/cart.ts', 'src/cart.ts', 'node_modules/lib/index.js', 'src/cart.ts']);
});
