import { createConnection } from 'node:net';
import type { ClaimedPrintJob } from '@cassidys/database';
export class DeliveryError extends Error {
  constructor(
    readonly phase: 'before-write' | 'after-write',
    readonly code: string,
  ) {
    super(code);
    this.name = 'DeliveryError';
  }
}
export type PrintSender = (
  printer: ClaimedPrintJob['printer'],
  bytes: Uint8Array,
  jobId: string,
) => Promise<void>;

/** Completion means the socket accepted the bytes, not verified physical printing. */
export const sendTcp: PrintSender = (printer, bytes) =>
  new Promise((resolve, reject) => {
    if (printer.transport !== 'TCP' || !printer.host) {
      reject(new DeliveryError('before-write', 'TCP_DESTINATION_REQUIRED'));
      return;
    }
    let writing = false,
      finished = false;
    const socket = createConnection({ host: printer.host, port: printer.port });
    const finish = (error?: DeliveryError) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(new DeliveryError(writing ? 'after-write' : 'before-write', 'TCP_TIMEOUT'));
    }, 5000);
    socket.on('error', (error: NodeJS.ErrnoException) => {
      finish(
        new DeliveryError(writing ? 'after-write' : 'before-write', error.code ?? 'TCP_ERROR'),
      );
    });
    socket.on('close', () => {
      if (!finished)
        finish(new DeliveryError(writing ? 'after-write' : 'before-write', 'TCP_CLOSED'));
    });
    socket.on('connect', () => {
      writing = true;
      socket.end(bytes, () => {
        finish();
      });
    });
  });
