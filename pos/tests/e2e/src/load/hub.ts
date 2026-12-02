/**
 * Starts, crashes and restarts the load test's hub (hub-process.ts) on a port the runner
 * chose, never the dev hub's 4000, against the load test's own database.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SimClock } from './sim-clock';

const E2E = fileURLToPath(new URL('../../', import.meta.url));

/** A port nothing listens on right now (the OS picks it). */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  await new Promise<void>((done) =>
    server.close(() => {
      done();
    }),
  );
  if (address === null || typeof address === 'string') throw new Error('no free port');
  if (address.port === 4000) return freePort();
  return address.port;
}

/** No Stripe keys, no dev database and no dev hub settings for the process we start. */
export function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!/STRIPE|DATABASE_URL|^PORT$|^HOST$|LOCATION_ID|MONITOR_|MAPBOX|TWILIO|ONLINE_/i.test(k))
      env[k] = v;
  return { ...env, ...extra };
}

export interface HubOptions {
  port: number;
  databaseUrl: string;
  location: string;
  onlineUrl: string;
  onlineKey: string;
  clock: SimClock;
}

export class Hub {
  private child: ChildProcess | undefined;
  private nextId = 1;
  private readonly waiting = new Map<number, (value: unknown) => void>();
  private tail = '';
  internetUp = true;
  starts = 0;

  constructor(private readonly options: HubOptions) {}

  get url(): string {
    return `http://127.0.0.1:${String(this.options.port)}`;
  }
  get port(): number {
    return this.options.port;
  }

  async start(): Promise<void> {
    const o = this.options;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join('src', 'load', 'hub-process.ts')],
      {
        cwd: E2E,
        env: cleanEnv({
          DATABASE_URL: o.databaseUrl,
          LOCATION_ID: o.location,
          PORT: String(o.port),
          LOAD_ONLINE_URL: o.onlineUrl,
          LOAD_ONLINE_KEY: o.onlineKey,
          LOAD_INTERNET: this.internetUp ? 'up' : 'down',
          NODE_ENV: 'development',
          ...o.clock.toEnv(),
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    this.child = child;
    this.starts += 1;
    const keep = (chunk: Buffer) => {
      this.tail = (this.tail + chunk.toString()).slice(-6000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => {
        fail(new Error(`The load hub did not start in 120 s:\n${this.tail}`));
      }, 120_000);
      child.on('message', (raw: unknown) => {
        const m = raw as { ready?: boolean; id?: number; result?: unknown };
        if (m.ready === true) {
          clearTimeout(timer);
          done();
          return;
        }
        if (m.id !== undefined) {
          this.waiting.get(m.id)?.(m.result);
          this.waiting.delete(m.id);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        fail(new Error(`The load hub exited (${String(code)}) before it was ready:\n${this.tail}`));
      });
    });
    child.removeAllListeners('exit');
  }

  /** A crash: the process is killed outright, mid-request if a request is in flight. */
  crash(): void {
    const child = this.child;
    this.child = undefined;
    if (child?.pid === undefined || child.exitCode !== null) return;
    if (process.platform === 'win32')
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
    for (const resolve of this.waiting.values()) resolve(undefined);
    this.waiting.clear();
  }

  /** The end of the run: ask it to close, then make sure it is gone. */
  async stop(): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    const exited = new Promise<void>((done) =>
      child.once('exit', () => {
        done();
      }),
    );
    child.disconnect();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    this.crash();
  }

  private rpc(message: Record<string, unknown>): Promise<unknown> {
    const child = this.child;
    if (child?.connected !== true) return Promise.resolve(undefined);
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      child.send({ id, ...message });
    });
  }

  async setInternet(up: boolean): Promise<void> {
    this.internetUp = up;
    await this.rpc({ cmd: 'internet', up });
  }
  async syncClock(): Promise<void> {
    await this.rpc({ cmd: 'clock', offsetMs: this.options.clock.snapshot().offsetMs });
  }
  async memory(): Promise<{ rss: number; heapUsed: number; lookups: number } | undefined> {
    return (await this.rpc({ cmd: 'memory' })) as
      { rss: number; heapUsed: number; lookups: number } | undefined;
  }
}
