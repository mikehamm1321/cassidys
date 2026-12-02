import type { ClaimedCustomerMessage, CustomerMessageStore } from '@cassidys/database';
import {
  customerMessageBackoffMs,
  safeMessageErrorCode,
  safeProviderMessageId,
  type Clock,
  type MessageProvider,
  type MessageSendResult,
} from '@cassidys/domain';

/**
 * Where the sender writes. Only ids, kinds, statuses, counts and error codes are ever passed:
 * never the phone number or the text (pino's redaction is the second line, not the first).
 */
export interface MessageLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface CustomerMessageSenderOptions {
  store: CustomerMessageStore;
  provider: MessageProvider;
  clock: Clock;
  /** Unique per process (e.g. hub id + pid): claims and marks are fenced on it. */
  workerId: string;
  log: MessageLog;
  batchSize?: number;
  /** A claim older than this is a crashed sender's: the row is FAILED as OUTCOME_UNKNOWN. */
  lockTimeoutMs?: number;
  /** A send that has not answered by then is given up for good (OUTCOME_UNKNOWN). */
  sendTimeoutMs?: number;
  /** Idle poll interval. */
  pollMs?: number;
  /** Checked before each pass: false means another hub process runs the sender (a HubLease). */
  gate?: () => Promise<boolean>;
}

export interface SenderPass {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  expired: number;
  /** Marks that found the claim gone (another sender took the row, or the customer was erased). */
  lost: number;
}

/**
 * M8-T07 the order-text sender. Claims due rows (`FOR UPDATE SKIP LOCKED`), sends each (the
 * row id is passed as `idempotencyKey`; no provider is relied on to drop a repeat), and
 * marks the result on the claim. At most once (lead's decision, 2026-11-11): a crash between
 * the send and the mark leaves the row SENDING until the lock times out, then it becomes
 * FAILED as OUTCOME_UNKNOWN and is never sent again; so does a send with no answer within
 * `sendTimeoutMs`. Only a provider's clear "not taken, try again" (e.g. 429, 5xx) is retried.
 * Two hubs running this never hold one row at once. Off until someone starts it with a real
 * provider.
 */
export class CustomerMessageSender {
  private readonly batchSize: number;
  private readonly lockTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly pollMs: number;
  private running = false;
  private current: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  /** A poke since the pass now running began: that pass may have looked too early. */
  private poked = false;

  constructor(private readonly o: CustomerMessageSenderOptions) {
    this.batchSize = o.batchSize ?? 20;
    this.lockTimeoutMs = o.lockTimeoutMs ?? 120_000;
    this.sendTimeoutMs = o.sendTimeoutMs ?? 20_000;
    this.pollMs = o.pollMs ?? 1_000;
    // A claim must outlive any send, or a slow send could be claimed and sent by another.
    if (this.lockTimeoutMs <= this.sendTimeoutMs)
      throw new Error('lockTimeoutMs must be longer than sendTimeoutMs');
  }

  /** One pass: expire what is too late, then claim and send what is due. */
  async runOnce(): Promise<SenderPass> {
    const pass: SenderPass = { claimed: 0, sent: 0, retried: 0, failed: 0, expired: 0, lost: 0 };
    if (this.o.gate !== undefined && !(await this.o.gate())) return pass;
    // A crashed sender's rows: dropped as OUTCOME_UNKNOWN, never sent again.
    pass.failed += await this.o.store.failStale(this.o.clock.now(), this.lockTimeoutMs);
    pass.expired += await this.o.store.expireDue(this.o.clock.now(), this.lockTimeoutMs);
    const claims = await this.o.store.claimDue({
      workerId: this.o.workerId,
      now: this.o.clock.now(),
      batchSize: this.batchSize,
      lockTimeoutMs: this.lockTimeoutMs,
    });
    pass.claimed = claims.length;
    for (const claim of claims) await this.process(claim, pass);
    if (pass.claimed > 0 || pass.expired > 0 || pass.failed > 0)
      this.o.log.info({ ...pass }, 'customer messages pass');
    return pass;
  }

  private async process(claim: ClaimedCustomerMessage, pass: SenderPass): Promise<void> {
    const result = await this.send(claim);
    const now = this.o.clock.now();
    const ref = { messageId: claim.id, orderId: claim.orderId, kind: claim.kind };
    if (result.ok) {
      const kept = await this.o.store.markSent(claim, {
        now,
        providerMessageId: safeProviderMessageId(result.providerMessageId),
      });
      if (kept) pass.sent += 1;
      else pass.lost += 1;
      return;
    }
    const code = safeMessageErrorCode(result.code);
    const outcome = await this.o.store.markFailed(claim, {
      now,
      code,
      retryable: result.retryable,
      retryDelayMs: customerMessageBackoffMs(claim.attempts),
    });
    if (outcome === 'RETRY') pass.retried += 1;
    else if (outcome === 'FAILED') pass.failed += 1;
    else if (outcome === 'EXPIRED') pass.expired += 1;
    else pass.lost += 1;
    this.o.log.warn(
      { ...ref, attempts: claim.attempts, code, outcome },
      'customer message not sent',
    );
  }

  /** The provider's answer, OUTCOME_UNKNOWN when it gave none in time, or PROVIDER_ERROR for anything it threw. */
  private async send(claim: ClaimedCustomerMessage): Promise<MessageSendResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<MessageSendResult>((resolve) => {
      timer = setTimeout(() => {
        // Final: the provider may have taken the text, so it is never sent again.
        resolve({ ok: false, code: 'OUTCOME_UNKNOWN', retryable: false });
      }, this.sendTimeoutMs);
    });
    try {
      return await Promise.race([
        this.o.provider.send({ to: claim.phone, body: claim.body, idempotencyKey: claim.id }),
        timeout,
      ]);
    } catch (error) {
      // The provider's message can hold the number: only a plain code it carries is kept.
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      return { ok: false, code: safeMessageErrorCode(code), retryable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Run until stop(). */
  start(): Promise<void> {
    if (this.current !== undefined) return this.current;
    this.running = true;
    this.current = this.loop().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.current;
  }

  /** True from start() until the loop has ended; a stopped sender sends nothing more. */
  get looping(): boolean {
    return this.current !== undefined;
  }

  /**
   * Look now instead of at the next poll (e.g. right after an enqueue). Never lost: a poke
   * that lands while a pass is running, after that pass has read the queue, makes the loop
   * run one more pass before it idles. A sender that was never started ignores it.
   */
  poke(): void {
    this.poked = true;
    this.wake?.();
  }

  private stopRequested(): boolean {
    return !this.running;
  }

  /** Read through a method: a poke can land during any of the pass's waits. */
  private pokedSincePass(): boolean {
    return this.poked;
  }

  private async loop(): Promise<void> {
    while (!this.stopRequested()) {
      this.poked = false;
      let claimed = 0;
      try {
        claimed = (await this.runOnce()).claimed;
      } catch (error) {
        // The database is away, etc. The error's class only: a query error can quote values.
        this.o.log.error(
          { error: error instanceof Error ? error.name : 'unknown' },
          'customer messages pass failed',
        );
      }
      if (this.stopRequested()) break;
      if (claimed === 0 && !this.pokedSincePass())
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.wake = undefined;
            resolve();
          }, this.pollMs);
          this.wake = () => {
            clearTimeout(timer);
            this.wake = undefined;
            resolve();
          };
        });
    }
  }
}
