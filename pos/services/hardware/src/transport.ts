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
  deadline?: SendDeadline,
) => Promise<void>;

/** Drawer commands expire; ticket printing does not use this optional deadline. */
export interface SendDeadline {
  atMs: number;
  nowMs: () => number;
}
export function checkSendDeadline(deadline?: SendDeadline): void {
  if (deadline && deadline.nowMs() >= deadline.atMs)
    throw new DeliveryError('before-write', 'NOT_SENT_IN_TIME');
}

/** Completion means the socket accepted the bytes, not verified physical printing. */
export const sendTcp: PrintSender = (printer, bytes, _jobId, deadline) =>
  new Promise((resolve, reject) => {
    checkSendDeadline(deadline);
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
    const timer = setTimeout(
      () => {
        finish(
          new DeliveryError(
            writing ? 'after-write' : 'before-write',
            deadline && deadline.nowMs() >= deadline.atMs ? 'NOT_SENT_IN_TIME' : 'TCP_TIMEOUT',
          ),
        );
      },
      Math.min(5000, deadline ? deadline.atMs - deadline.nowMs() : 5000),
    );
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
      if (finished) return;
      try {
        checkSendDeadline(deadline);
      } catch {
        finish(new DeliveryError('before-write', 'NOT_SENT_IN_TIME'));
        return;
      }
      writing = true;
      socket.end(bytes, () => {
        finish();
      });
    });
  });
