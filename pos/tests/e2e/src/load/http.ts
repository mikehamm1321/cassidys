/**
 * How the rush talks to the hub: one HTTP call, timed, with the terminal's own replay rule.
 * A command that gets no answer (the hub is down or restarting) or a retryable refusal is
 * sent again with the same idempotency key until the hub answers, as the POS's on-terminal
 * queue does; each command that needed this is counted as replayed. Every answer the
 * caller did not say it expects is recorded as an unexpected failure, which fails the run.
 */
import { randomUUID } from 'node:crypto';

export interface ApiError {
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
    details?: Record<string, unknown>;
  };
}

export interface Session {
  name: string;
  deviceToken: string;
  bearer: string;
  employeeId: string;
  pin: string;
}

export class Recorder {
  samples: Record<string, number[]> = {};
  unexpected: string[] = [];
  replayed = 0;
  /** Of those, commands that got no answer at all (the hub was down) before they went through. */
  unanswered = 0;
  /** Writes among them (POST/PUT): the terminal commands the restart made a terminal hold and resend. */
  unansweredWrites = 0;
  requests = 0;
  add(metric: string, ms: number): void {
    (this.samples[metric] ??= []).push(ms);
  }
}

export interface CallOptions {
  body?: unknown;
  /** Idempotency key; a fresh one when absent on a POST/PUT. */
  key?: string;
  metric?: string;
  /** Statuses that are an expected answer (default: any 2xx). */
  expect?: number[];
  headers?: Record<string, string>;
  /** Integration calls authenticate with a key instead of a staff session. */
  apiKey?: string;
  /** Do not replay on 503 (the caller handles it). */
  noRetry?: boolean;
}

export interface Answer<T> {
  status: number;
  body: T & ApiError;
  replayed: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Api {
  constructor(
    private readonly hubUrl: () => string,
    readonly rec: Recorder,
  ) {}

  // Each caller names the answer's shape it expects (a typed fetch, not a real generic).

  async call<T = Record<string, unknown>>(
    session: Session | undefined,
    method: string,
    path: string,
    options: CallOptions = {},
  ): Promise<Answer<T>> {
    const write = method !== 'GET';
    const key = options.key ?? (write ? randomUUID() : undefined);
    const headers: Record<string, string> = {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(session === undefined
        ? {}
        : { authorization: `Bearer ${session.bearer}`, 'x-device-token': session.deviceToken }),
      ...(options.apiKey === undefined ? {} : { 'x-api-key': options.apiKey }),
      ...(key === undefined ? {} : { 'idempotency-key': key }),
      ...options.headers,
    };
    const deadline = Date.now() + 180_000;
    let replayed = false;
    let noAnswer = false;
    for (;;) {
      const started = performance.now();
      let status: number;
      let body: T & ApiError;
      try {
        const res = await fetch(`${this.hubUrl()}/v1${path}`, {
          method,
          headers,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          signal: AbortSignal.timeout(30_000),
        });
        status = res.status;
        body = (await res.json().catch(() => ({}))) as T & ApiError;
      } catch {
        // No answer: the hub is away. Keep the command and send it again, same key.
        if (Date.now() > deadline) throw new Error(`${method} ${path}: the hub never answered`);
        replayed = true;
        noAnswer = true;
        await sleep(250);
        continue;
      }
      this.rec.requests += 1;
      const retryable =
        status === 503 ||
        (status === 409 && body.error?.code === 'IDEMPOTENCY_IN_PROGRESS') ||
        (status >= 500 && body.error?.retryable === true);
      if (retryable && options.noRetry !== true && Date.now() < deadline) {
        replayed = true;
        await sleep(250);
        continue;
      }
      if (options.metric !== undefined && !replayed)
        this.rec.add(options.metric, performance.now() - started);
      if (replayed) this.rec.replayed += 1;
      if (noAnswer) this.rec.unanswered += 1;
      if (noAnswer && write) this.rec.unansweredWrites += 1;
      const expected = options.expect ?? [];
      const ok = expected.length === 0 ? status >= 200 && status < 300 : expected.includes(status);
      if (!ok)
        this.rec.unexpected.push(
          `${method} ${path} -> ${String(status)} ${body.error?.code ?? ''} ${body.error?.message ?? ''} ${JSON.stringify(body.error?.details ?? {}).slice(0, 300)}`.trim(),
        );
      return { status, body, replayed };
    }
  }
}
