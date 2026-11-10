import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/**
 * Ask for a secret (a PIN) on the console without showing it. From a pipe (the installer
 * script) the lines are read as they come, never echoed. Nothing is logged.
 */
export function readSecret(question: string, lines: AsyncIterator<string>): Promise<string> {
  process.stdout.write(question);
  return lines.next().then((r) => {
    process.stdout.write('\n');
    return typeof r.value === 'string' ? r.value.trim() : '';
  });
}

/** One reader over stdin for the whole command; typed characters are not shown on a console. */
export function secretLines(): { lines: AsyncIterator<string>; close: () => void } {
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output: muted,
    terminal: process.stdin.isTTY,
  });
  return {
    lines: rl[Symbol.asyncIterator](),
    close: () => {
      rl.close();
    },
  };
}
