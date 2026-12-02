// Refuse source files with control characters (efficiency reviews 10-13): an escape such as
// "\u0000" or "\n" written through a shell or a Python string can land in a file as the
// real character. Typecheck does not always catch it (a NUL inside a string is valid
// TypeScript), so ship checks every staged text file before the gate.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';

const TEXT = new Set([
  '.ts',
  '.tsx',
  '.mjs',
  '.js',
  '.cjs',
  '.json',
  '.md',
  '.ps1',
  '.css',
  '.html',
  '.yaml',
  '.yml',
  '.sql',
]);
// Everything below space except tab, line feed and carriage return; and DEL.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** The first control character in `text` as { line, code }, or undefined. */
export function findControlChar(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = CONTROL.exec(lines[i]);
    if (m !== null) return { line: i + 1, code: m[0].charCodeAt(0) };
  }
  return undefined;
}

/** Problems in the given files: "path:line has control character 0xNN". */
export function controlCharProblems(paths) {
  const problems = [];
  for (const path of paths) {
    if (!TEXT.has(extname(path).toLowerCase()) || !existsSync(path) || !statSync(path).isFile())
      continue;
    const found = findControlChar(readFileSync(path, 'utf8'));
    if (found !== undefined)
      problems.push(
        `${path}:${String(found.line)} has control character 0x${found.code.toString(16).padStart(2, '0')}`,
      );
  }
  return problems;
}
