/**
 * Finds minified functions in their original source with the page's source maps, so that reports can say
 * `hashPasswords (src/crypto.ts:3)` instead of `t (bundle.min.js:1:17)`.
 */
import type * as LH from 'lighthouse/types/lh.js';
import type { ProfileCallFrame } from './cpu-profile-analysis.js';

export interface OriginalFunction {
    /** Original name, or the one in the script if the source map doesn't know it. */
    name: string;
    /** Source file, e.g. `src/crypto.ts`. */
    file: string;
    /** Zero-based. */
    line: number;
    /** Zero-based. */
    column: number;
}

/** How far before its parameters a function's name can be, e.g. `renderRows = async function (`. */
const MAX_NAME_DISTANCE = 100;

/** `webpack://shop/./src/cart.ts?1a2b` → `src/cart.ts`. */
export function shortSourcePath(file: string): string {
    return file
        .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, '')
        .replace(/\?[^/]*$/, '')
        .replace(/^(?:\.{0,2}\/)+/, '') || file;
}

const lineCache = new WeakMap<LH.Artifacts.Bundle, string[]>();

function lineText(bundle: LH.Artifacts.Bundle, line: number): string {
    let lines = lineCache.get(bundle);
    if (!lines) lineCache.set(bundle, lines = (bundle.script.content ?? '').split('\n'));
    return lines[line] ?? '';
}

/** Position of the last `identifier` in `text` that isn't part of a longer name or path, or -1. */
function lastIdentifier(text: string, identifier: string): number {
    for (let at = text.lastIndexOf(identifier); at >= 0; at = at > 0 ? text.lastIndexOf(identifier, at - 1) : -1) {
        if (!/[\w$.]/.test(text[at - 1] ?? '') && !/[\w$]/.test(text[at + identifier.length] ?? '')) return at;
    }
    return -1;
}

/** The function in its original source; `undefined` without a source map entry for it. */
export function originalFunction(bundle: LH.Artifacts.Bundle | undefined, frame: ProfileCallFrame): OriginalFunction | undefined {
    const { functionName, lineNumber = -1, columnNumber = -1 } = frame;
    if (!bundle || lineNumber < 0 || columnNumber < 0) return undefined;
    const entry = bundle.map.findEntry(lineNumber, columnNumber, 0);
    if (!entry?.sourceURL) return undefined;

    // V8 reports the position of the parameters, where a source map names the first parameter. The function's own name
    // is mapped at its identifier, which comes shortly before: `t(` or `t=e=>`.
    let name = functionName || '(anonymous)';
    const identifier = functionName.split('.').pop() ?? '';
    if (/^[\w$]+$/.test(identifier)) {
        const from = Math.max(0, columnNumber - MAX_NAME_DISTANCE);
        const at = lastIdentifier(lineText(bundle, lineNumber).slice(from, columnNumber), identifier);
        const original = at < 0 ? undefined : bundle.map.findEntry(lineNumber, from + at, 0);
        if (original?.name && original.sourceURL === entry.sourceURL) name = functionName.slice(0, -identifier.length) + original.name;
    }
    return { name, file: shortSourcePath(entry.sourceURL), line: entry.sourceLineNumber ?? 0, column: entry.sourceColumnNumber ?? 0 };
}
