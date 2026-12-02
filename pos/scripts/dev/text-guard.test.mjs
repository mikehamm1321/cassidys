import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlCharProblems, findControlChar } from './text-guard.mjs';

test('finds a NUL or other control character, with its line', () => {
  assert.deepEqual(findControlChar('a\nconst k = `x' + String.fromCharCode(0) + 'y`;\n'), {
    line: 2,
    code: 0,
  });
  assert.deepEqual(findControlChar('ok\n\u001b[31m'), { line: 2, code: 27 });
});

test('allows tabs, line feeds and Windows line endings', () => {
  assert.equal(findControlChar('a\tb\r\nc\n'), undefined);
});

test('checks only text files that exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'text-guard-'));
  try {
    writeFileSync(join(dir, 'bad.ts'), `const s = 'a${String.fromCharCode(0)}b';\n`);
    writeFileSync(join(dir, 'good.ts'), "const s = 'a\\u0000b';\n");
    writeFileSync(join(dir, 'image.png'), Buffer.from([0, 1, 2]));
    assert.deepEqual(
      controlCharProblems([
        join(dir, 'bad.ts'),
        join(dir, 'good.ts'),
        join(dir, 'image.png'),
        join(dir, 'missing.ts'),
      ]),
      [`${join(dir, 'bad.ts')}:1 has control character 0x00`],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
