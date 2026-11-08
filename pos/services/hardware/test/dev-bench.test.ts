import { expect, it } from 'vitest';
import { benchStatusReply } from '../src/dev-bench-protocol';
import { decodeEscposStatus } from '../src/status';
it.each([
  ['ready', 'READY'],
  ['paper-out', 'PAPER_OUT'],
  ['paper-low', 'PAPER_LOW'],
  ['cover-open', 'COVER_OPEN'],
  ['offline', 'OFFLINE'],
] as const)('injects %s through real status replies', (mode, expected) => {
  const bytes = [1, 2, 4].map((n) => benchStatusReply(mode, [16, 4, n]));
  expect(bytes.every((b) => b !== undefined)).toBe(true);
  expect(decodeEscposStatus(bytes as number[])).toBe(expected);
});
it('does not answer print data or invalid status commands', () => {
  expect(benchStatusReply('ready', [27, 64, 1])).toBeUndefined();
  expect(benchStatusReply('ready', [16, 4, 3])).toBeUndefined();
  expect(benchStatusReply('ready', [16, 4])).toBeUndefined();
});
