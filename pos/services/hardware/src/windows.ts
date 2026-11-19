import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ClaimedPrintJob } from '@cassidys/database';
import { DeliveryError, type PrintSender } from './transport';
import type { PrinterHealth } from './status';
export interface WindowsRequest {
  mode: 'send' | 'status';
  queue: string;
  bytes?: string;
  jobId?: string;
}
/** `timeoutMs` (default 15 s) is when a hung helper is killed. */
export type WindowsRunner = (request: WindowsRequest, timeoutMs?: number) => Promise<unknown>;
/** A status check gives up long before a send would (A3-04: a hung spooler held all printing). */
export const WINDOWS_STATUS_TIMEOUT_MS = 5000;
/** Fixed code path, payload on stdin. No command string, shell or execution-policy override. */
export const runWindowsHelper: WindowsRunner = (request, timeoutMs = 15000) =>
  new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new DeliveryError('before-write', 'WINDOWS_REQUIRED'));
      return;
    }
    const child = spawn(
      fileURLToPath(new URL('../dist/native/RawPrinter.exe', import.meta.url)),
      [],
      { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let finished = false,
      started = false,
      output = '';
    const finish = (error?: DeliveryError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(output) as unknown);
      } catch {
        reject(new DeliveryError('after-write', 'WINDOWS_INVALID_RESPONSE'));
      }
    };
    const timer = setTimeout(() => {
      finish(new DeliveryError('after-write', 'WINDOWS_TIMEOUT'));
    }, timeoutMs);
    child.on('spawn', () => {
      started = true;
    });
    child.on('error', () => {
      finish(new DeliveryError(started ? 'after-write' : 'before-write', 'WINDOWS_HELPER_ERROR'));
    });
    child.stdin.on('error', () => {
      finish(new DeliveryError('after-write', 'WINDOWS_STDIN_ERROR'));
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      output += data;
      if (output.length > 4096) finish(new DeliveryError('after-write', 'WINDOWS_RESPONSE_LIMIT'));
    });
    // Drain diagnostics; never log queue contents or document data.
    child.stderr.resume();
    child.on('close', (code) => {
      finish(code === 0 ? undefined : new DeliveryError('after-write', 'WINDOWS_HELPER_EXIT'));
    });
    child.stdin.end(JSON.stringify(request));
  });
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}
export function createWindowsSender(run: WindowsRunner = runWindowsHelper): PrintSender {
  return async (printer, bytes, jobId) => {
    if (printer.transport !== 'WINDOWS' || !printer.queue_name || printer.queue_name.includes('\0'))
      throw new DeliveryError('before-write', 'WINDOWS_QUEUE_REQUIRED');
    try {
      const result = record(
        await run({
          mode: 'send',
          queue: printer.queue_name,
          bytes: Buffer.from(bytes).toString('base64'),
          jobId,
        }),
      );
      if (
        result['ok'] === true &&
        Number.isSafeInteger(result['jobId']) &&
        Number(result['jobId']) > 0
      )
        return;
      if (
        result['ok'] === false &&
        ['before-write', 'after-write'].includes(String(result['phase'])) &&
        typeof result['code'] === 'string' &&
        /^[A-Z0-9_]{1,64}$/.test(result['code'])
      )
        throw new DeliveryError(result['phase'] as 'before-write' | 'after-write', result['code']);
      throw new DeliveryError('after-write', 'WINDOWS_INVALID_RESPONSE');
    } catch (error) {
      if (error instanceof DeliveryError) throw error;
      throw new DeliveryError('after-write', 'WINDOWS_HELPER_FAILURE');
    }
  };
}
export async function queryWindowsStatus(
  printer: ClaimedPrintJob['printer'],
  run: WindowsRunner = runWindowsHelper,
  timeoutMs = WINDOWS_STATUS_TIMEOUT_MS,
): Promise<PrinterHealth> {
  if (printer.transport !== 'WINDOWS' || !printer.queue_name) return 'UNKNOWN';
  try {
    const result = record(await run({ mode: 'status', queue: printer.queue_name }, timeoutMs));
    const flags = result['status'];
    if (
      result['ok'] !== true ||
      typeof flags !== 'number' ||
      !Number.isSafeInteger(flags) ||
      flags < 0 ||
      flags > 0xffffffff
    )
      return 'UNKNOWN';
    if (flags & 0x400000) return 'COVER_OPEN';
    if (flags & 16) return 'PAPER_OUT';
    if (flags & 128) return 'OFFLINE';
    if (flags & 1) return 'PAUSED';
    if (flags & (2 | 4 | 8 | 32 | 0x800 | 0x1000 | 0x40000 | 0x100000 | 0x200000)) return 'ERROR';
    if (flags & 0x800000) return 'UNKNOWN';
    return 'QUEUE_READY'; // Windows/driver view only, not a physical sensor assertion.
  } catch {
    return 'UNKNOWN';
  }
}
