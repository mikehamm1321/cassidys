import { describe, expect, it } from 'vitest';
import { createWindowsSender, queryWindowsStatus, type WindowsRunner } from '../src/windows';
import type { ClaimedPrintJob } from '@cassidys/database';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const printer = {
  transport: 'WINDOWS',
  queue_name: 'Kitchen "$(test)"',
} as ClaimedPrintJob['printer'];
describe('Windows RAW boundary', () => {
  it.skipIf(process.platform !== 'win32')(
    'compiles the fixed native helper without contacting a printer',
    async () => {
      await promisify(execFile)(
        process.execPath,
        [fileURLToPath(new URL('../scripts/build-native.mjs', import.meta.url))],
        { windowsHide: true, timeout: 15000 },
      );
      const result = await promisify(execFile)(
        fileURLToPath(new URL('../dist/native/RawPrinter.exe', import.meta.url)),
        ['--check'],
        { windowsHide: true, timeout: 15000 },
      );
      expect(JSON.parse(result.stdout)).toEqual({ ok: true });
      const root = fileURLToPath(new URL('../', import.meta.url));
      await promisify(execFile)(
        join(
          process.env['SystemRoot'] ?? 'C:\\Windows',
          'Microsoft.NET/Framework64/v4.0.30319/csc.exe',
        ),
        [
          '/nologo',
          '/target:exe',
          `/reference:${join(root, 'dist/native/RawPrinter.exe')}`,
          `/out:${join(root, 'dist/native/NativePrinterTest.exe')}`,
          join(root, 'test/NativePrinterTest.cs'),
        ],
        { windowsHide: true, timeout: 15000 },
      );
      const native = await promisify(execFile)(
        join(root, 'dist/native/NativePrinterTest.exe'),
        [],
        { windowsHide: true, timeout: 15000 },
      );
      expect(native.stdout.trim()).toBe('8 native scenarios passed');
    },
    // Two compiler runs and two programs, each allowed 15 s above: the default 5 s for the
    // whole test timed out when the full check loaded the PC.
    60_000,
  );
  it('passes bytes, queue and durable job ID as data', async () => {
    const requests: unknown[] = [];
    const run: WindowsRunner = (request) => {
      requests.push(request);
      return Promise.resolve({ ok: true, jobId: 41 });
    };
    await createWindowsSender(run)(printer, Uint8Array.from([0, 27, 255]), 'job-1');
    expect(requests).toEqual([
      { mode: 'send', queue: printer.queue_name, bytes: 'ABv/', jobId: 'job-1' },
    ]);
  });
  it.each(['before-write', 'after-write'] as const)(
    'preserves the %s failure boundary',
    async (phase) => {
      const send = createWindowsSender(() =>
        Promise.resolve({ ok: false, phase, code: 'WIN32_5' }),
      );
      await expect(send(printer, new Uint8Array([1]), 'job')).rejects.toMatchObject({
        phase,
        code: 'WIN32_5',
      });
    },
  );
  it('treats malformed responses or unexpected helper failure as uncertain', async () => {
    for (const run of [
      () => Promise.resolve({ ok: true }),
      () => Promise.reject(new Error('lost helper')),
    ]) {
      await expect(
        createWindowsSender(run)(printer, new Uint8Array([1]), 'job'),
      ).rejects.toMatchObject({ phase: 'after-write' });
    }
  });
  it('rejects a missing destination before invoking the helper', async () => {
    let calls = 0;
    await expect(
      createWindowsSender(() => {
        calls++;
        return Promise.resolve({});
      })({ ...printer, queue_name: null }, new Uint8Array([1]), 'job'),
    ).rejects.toMatchObject({ phase: 'before-write' });
    expect(calls).toBe(0);
  });
  it.each([
    [0, 'QUEUE_READY'],
    [16, 'PAPER_OUT'],
    [128, 'OFFLINE'],
    [0x400000, 'COVER_OPEN'],
    [1, 'PAUSED'],
    [2, 'ERROR'],
    [0x800000, 'UNKNOWN'],
  ] as const)(
    'maps queue flags %s to %s without claiming physical success',
    async (flags, state) => {
      expect(
        await queryWindowsStatus(printer, () => Promise.resolve({ ok: true, status: flags })),
      ).toBe(state);
    },
  );
});
