import { expect, it } from 'vitest';
import { benchStatusReply, BenchDrawerCommand } from '../src/dev-bench-protocol';
import { decodeEscposStatus } from '../src/status';
it('counts only a complete standalone drawer command, independent of TCP chunk boundaries', () => {
  for (let split = 1; split < 5; split++) {
    const command = new BenchDrawerCommand();
    const bytes = [27, 112, 0, 25, 250];
    command.receive(bytes.slice(0, split));
    expect(command.isKick()).toBe(false);
    command.receive(bytes.slice(split));
    expect(command.isKick()).toBe(true);
    command.receive([10]);
    expect(command.isKick()).toBe(false);
  }
  const ticket = new BenchDrawerCommand();
  ticket.receive([27, 64, 65, 66, 67, 10]);
  expect(ticket.isKick()).toBe(false);
  expect(new BenchDrawerCommand().isKick()).toBe(false);
});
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
