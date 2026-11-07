import { createConnection } from 'node:net';
export type PrinterHealth =
  | 'READY'
  | 'QUEUE_READY'
  | 'PAPER_LOW'
  | 'PAPER_OUT'
  | 'COVER_OPEN'
  | 'OFFLINE'
  | 'PAUSED'
  | 'ERROR'
  | 'UNKNOWN';

/** Epson DLE EOT replies to n=1,2,4; invalid/reserved patterns never mean healthy. */
export function decodeEscposStatus(bytes: readonly number[]): PrinterHealth {
  if (
    bytes.length !== 3 ||
    bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255 || (b & 0x93) !== 0x12)
  )
    return 'UNKNOWN';
  const [printer = 0, cause = 0, paper = 0] = bytes;
  if (cause & 4) return 'COVER_OPEN';
  if (cause & 0x20 || (paper & 0x60) === 0x60) return 'PAPER_OUT';
  if (cause & 0x40) return 'ERROR';
  if (printer & 0x28) return 'OFFLINE';
  if (![0, 0x60].includes(paper & 0x60) || ![0, 0x0c].includes(paper & 0x0c)) return 'UNKNOWN';
  if (paper & 0x0c) return 'PAPER_LOW';
  return 'READY';
}

/** Only use for explicitly confirmed ESC/POS realtime-compatible TCP devices. */
export function queryEscposStatus(
  host: string,
  port: number,
  timeoutMs = 2000,
): Promise<PrinterHealth> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const replies: number[] = [];
    const requests = [1, 2, 4];
    let done = false;
    const finish = (state: PrinterHealth) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };
    const timer = setTimeout(() => {
      finish('UNKNOWN');
    }, timeoutMs);
    socket.on('error', () => {
      finish('OFFLINE');
    });
    socket.on('close', () => {
      finish('UNKNOWN');
    });
    socket.on('connect', () => socket.write(Buffer.from([16, 4, 1])));
    socket.on('data', (bytes: Buffer) => {
      if (done) return;
      if (bytes.length !== 1 || bytes[0] === undefined || (bytes[0] & 0x93) !== 0x12) {
        finish('UNKNOWN');
        return;
      }
      replies.push(bytes[0]);
      const next = requests[replies.length];
      if (next === undefined) finish(decodeEscposStatus(replies));
      else socket.write(Buffer.from([16, 4, next]));
    });
  });
}
