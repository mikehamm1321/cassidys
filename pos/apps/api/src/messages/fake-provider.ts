import type { MessageProvider, MessageSendResult } from '@cassidys/domain';

/** What the fake does with the next sends. */
type Behaviour =
  | { kind: 'fail'; code: string; retryable: boolean }
  | { kind: 'throw' }
  | { kind: 'hang' }
  | { kind: 'slow'; ms: number };

/**
 * M8-T07 a provider for tests and development: sends nothing anywhere. Records every call,
 * delivers each idempotency key at most once (so a test can see a repeat; the sender never
 * relies on it), and
 * can be told to fail, throw, time out (never answer) or answer slowly.
 */
export class FakeMessageProvider implements MessageProvider {
  /** Every send it was asked for, in order, repeats included. */
  readonly calls: { to: string; body: string; idempotencyKey: string }[] = [];
  /** What "reached the phone": one entry per key. */
  readonly delivered = new Map<string, { to: string; body: string; providerMessageId: string }>();
  private readonly queue: Behaviour[] = [];
  private counter = 0;
  private readonly waiters: (() => void)[] = [];

  /** The next `times` sends answer this failure. */
  failNext(code: string, options: { retryable: boolean; times?: number }): this {
    for (let i = 0; i < (options.times ?? 1); i++)
      this.queue.push({ kind: 'fail', code, retryable: options.retryable });
    return this;
  }

  /** The next send throws an error whose text holds the number (as a careless SDK's might). */
  throwNext(): this {
    this.queue.push({ kind: 'throw' });
    return this;
  }

  /** The next send never answers (the sender's timeout ends it). Nothing is delivered. */
  hangNext(): this {
    this.queue.push({ kind: 'hang' });
    return this;
  }

  /** The next send answers after `ms` real milliseconds (and is delivered). */
  slowNext(ms: number): this {
    this.queue.push({ kind: 'slow', ms });
    return this;
  }

  async send(message: {
    to: string;
    body: string;
    idempotencyKey: string;
  }): Promise<MessageSendResult> {
    this.calls.push({ ...message });
    const next = this.queue.shift();
    if (next?.kind === 'fail') return { ok: false, code: next.code, retryable: next.retryable };
    if (next?.kind === 'throw') throw new Error(`Could not reach ${message.to}: ${message.body}`);
    if (next?.kind === 'hang') return new Promise<MessageSendResult>(() => undefined);
    if (next?.kind === 'slow') await new Promise((resolve) => setTimeout(resolve, next.ms));
    const seen = this.delivered.get(message.idempotencyKey);
    if (seen !== undefined) return { ok: true, providerMessageId: seen.providerMessageId };
    const providerMessageId = `fake-${String(++this.counter)}`;
    this.delivered.set(message.idempotencyKey, {
      to: message.to,
      body: message.body,
      providerMessageId,
    });
    for (const waiter of this.waiters.splice(0)) waiter();
    return { ok: true, providerMessageId };
  }

  /**
   * Resolves once `count` texts have reached the phone. For a test that waits for a sender
   * running on its own: it goes on when the text is there, not when a clock says to look.
   */
  async whenDelivered(count: number): Promise<void> {
    while (this.delivered.size < count)
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
  }
}
