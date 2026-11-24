import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeEscposStatus, queryEscposStatus } from '../src/status';
describe('ESC/POS status', () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server)
      await new Promise<void>((resolve) =>
        server?.close(() => {
          resolve();
        }),
      );
  });
  it.each([
    [[0x12, 0x12, 0x12], 'READY'],
    [[0x1a, 0x12, 0x12], 'OFFLINE'],
    [[0x12, 0x16, 0x12], 'COVER_OPEN'],
    [[0x12, 0x32, 0x72], 'PAPER_OUT'],
    [[0x12, 0x52, 0x12], 'ERROR'],
    [[0x12, 0x12, 0x1e], 'PAPER_LOW'],
    [[0, 0, 0], 'UNKNOWN'],
    [[0x12], 'UNKNOWN'],
    [[0x12, 0x12, 0x32], 'UNKNOWN'],
  ] as const)('decodes %j as %s', (bytes, result) => {
    expect(decodeEscposStatus(bytes)).toBe(result);
  });
  // The shop's POSBANK A11 Prime, its real answers to DLE EOT 1, 2 and 4 (2026-11-23). It never
  // sets the cover bit: cover open and no paper give the same bytes, both PAPER_OUT.
  it.each([
    ['ready', [0x16, 0x12, 0x12], 'READY'],
    ['cover open', [0x1e, 0x32, 0x72], 'PAPER_OUT'],
    ['no paper, cover closed', [0x1e, 0x32, 0x72], 'PAPER_OUT'],
  ] as const)('POSBANK A11 Prime, real answer when %s: %j is %s', (_case, bytes, result) => {
    expect(decodeEscposStatus(bytes)).toBe(result);
  });
  it('waits for each response before requesting the next status byte', async () => {
    const queries: number[][] = [];
    server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.on('data', (bytes: Buffer) => {
        queries.push([...bytes]);
        socket.write(Buffer.from([bytes[2] === 4 ? 0x72 : 0x12]));
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    expect(await queryEscposStatus('127.0.0.1', address.port)).toBe('PAPER_OUT');
    expect(queries).toEqual([
      [16, 4, 1],
      [16, 4, 2],
      [16, 4, 4],
    ]);
  });
  it('times out a silent printer without sending ticket data', async () => {
    server = createServer((socket) => {
      socket.on('data', () => undefined);
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    expect(await queryEscposStatus('127.0.0.1', address.port, 30)).toBe('UNKNOWN');
  });
});
