import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  AI_RELAY_CREATE_WAIT_MS,
  AiOrderForHubSchema,
  AiRelayPullQuerySchema,
  AiRelayResultSchema,
  type AiOrderForHub,
  type AiRelayResult,
  type AiRelayStatus,
} from '@cassidys/contracts';

/**
 * M7-T13 tests: a fake of the ordering service's hub-facing phone-order routes (frozen
 * contract `packages/contracts/src/ai-relay.ts`), served over real HTTP in this process so the
 * hub's own HTTP client is under test too. The agent's side is `agentCreate`: it stores the
 * order RECEIVED, waits for the hub's result as the real service does, and answers what the
 * agent would hear (201, 422/400 with the hub's code, 409 AI_ORDER_NOT_PLACED, 504
 * AI_ORDER_UNCONFIRMED).
 *
 * It behaves as the real service does (R1): at most four pulls held at once (a fifth is
 * answered at once, empty), orders listed only until the agent's wait plus 5 s, a claim with
 * no body (409 AI_ORDER_WITHDRAWN / AI_ORDER_SETTLED, 404), a result answered `{ id, status }`
 * (the same again is fine; 409 AI_ORDER_SETTLED for a different one, 422 AI_RESULT_MISMATCH
 * when a PLACED order's ids are not the relay's), and HUB_CANNOT_TAKE_IT passed to the agent
 * as 503 AI_STORE_OFFLINE with the hub's message.
 *
 * Switches: `down` (every request's connection is cut), `slowMs` (each answer waits),
 * `dropClaimReplies` / `dropResultReplies` (the claim or result is recorded, then the
 * connection is cut before the answer), `withdrawOnClaim` (the agent's wait ran out first),
 * `settleOnClaim` / `settleOnResult` (a result is already stored), `holdCapMs` (holds shorter
 * than asked, to make pulls cycle in a test).
 */
export interface FakeRelayOrder {
  order: AiOrderForHub;
  status: AiRelayStatus;
  claims: number;
  /** Every result the hub posted, in order (a repeat or a refused one included). */
  results: AiRelayResult[];
  /** The result the service keeps (the first it accepted), as the agent hears it. */
  stored?: AiRelayResult;
  /** performance.now() when the agent's create arrived, and when the hub's result did. */
  appearedAt: number;
  resultAt?: number;
}

export interface FakePull {
  hub: string;
  hold: number;
  startedAt: number;
  endedAt?: number;
  /** The hub ended it (aborted) before the service answered. */
  abandoned: boolean;
  /** Answered at once, empty, because four pulls were already held. */
  overflow: boolean;
}

export interface AgentAnswer {
  status: number;
  body: unknown;
}

export class FakeOrderingService {
  readonly orders = new Map<string, FakeRelayOrder>();
  readonly pulls: FakePull[] = [];
  /** Bodies that broke the contract (the test fails on any). */
  readonly violations: string[] = [];
  switches = {
    down: false,
    slowMs: 0,
    dropClaimReplies: 0,
    dropResultReplies: 0,
    withdrawOnClaim: false,
    /** A result is stored by the time the hub claims (409 AI_ORDER_SETTLED). */
    settleOnClaim: false,
    /** Another result is already stored when the hub's arrives (409 AI_ORDER_SETTLED). */
    settleOnResult: false,
    holdCapMs: undefined as number | undefined,
  };
  /** Pulls being held right now; at most four, as the real service. */
  private held = 0;
  private readonly wakers = new Set<() => void>();
  private app: FastifyInstance | undefined;
  url = '';

  constructor(readonly key: string) {}

  async start(): Promise<string> {
    const app = Fastify({ logger: false });
    this.app = app;
    app.addHook('onRequest', async (request, reply) => {
      if (request.headers.authorization !== `Bearer ${this.key}`) {
        await reply.status(401).send({ error: { code: 'UNAUTHORIZED' } });
        return reply;
      }
      if (this.switches.down) {
        cut(request, reply);
        return reply;
      }
      if (this.switches.slowMs > 0) await sleep(this.switches.slowMs);
      return undefined;
    });
    app.get('/v1/hub/ai-orders', async (request, reply) => {
      const query = AiRelayPullQuerySchema.safeParse(request.query);
      if (!query.success) {
        this.violations.push(`pull query ${JSON.stringify(request.query)}`);
        return reply.status(400).send({ error: { code: 'VALIDATION_FAILED' } });
      }
      const pull: FakePull = {
        hub: String(request.headers['x-test-hub'] ?? 'hub'),
        hold: query.data.hold,
        startedAt: performance.now(),
        abandoned: false,
        overflow: false,
      };
      this.pulls.push(pull);
      if (this.held >= 4 && this.waiting().length === 0) {
        pull.overflow = true;
        pull.endedAt = performance.now();
        return { orders: [] };
      }
      const state = { closed: false };
      reply.raw.on('close', () => {
        if (!reply.raw.writableFinished) {
          state.closed = true;
          pull.abandoned = true;
          pull.endedAt ??= performance.now();
          this.wake();
        }
      });
      const holdMs = Math.min(query.data.hold * 1_000, this.switches.holdCapMs ?? Infinity);
      const until = performance.now() + holdMs;
      this.held += 1;
      try {
        while (this.waiting().length === 0 && !state.closed && performance.now() < until)
          await this.nextChange(until - performance.now());
      } finally {
        this.held -= 1;
      }
      if (state.closed) return reply;
      pull.endedAt = performance.now();
      return { orders: this.waiting() };
    });
    app.post('/v1/hub/ai-orders/:id/claim', async (request, reply) => {
      // The claim takes no body.
      if ((request.headers['content-length'] ?? '0') !== '0' || request.body !== undefined)
        this.violations.push('claim with a body');
      const entry = this.orders.get((request.params as { id: string }).id);
      if (entry === undefined)
        return reply.status(404).send({ error: { code: 'AI_ORDER_NOT_FOUND' } });
      if (this.switches.settleOnClaim && entry.stored === undefined) {
        entry.stored = {
          outcome: 'REFUSED',
          code: 'HUB_CANNOT_TAKE_IT',
          message: 'settled elsewhere',
        };
        entry.status = 'REFUSED';
      }
      if (entry.stored !== undefined)
        return reply.status(409).send({ error: { code: 'AI_ORDER_SETTLED' } });
      if (this.switches.withdrawOnClaim && entry.status === 'RECEIVED') entry.status = 'WITHDRAWN';
      if (entry.status === 'WITHDRAWN')
        return reply.status(409).send({ error: { code: 'AI_ORDER_WITHDRAWN' } });
      if (entry.status === 'RECEIVED') entry.status = 'CLAIMED';
      entry.claims += 1;
      this.wake();
      if (this.switches.dropClaimReplies > 0) {
        this.switches.dropClaimReplies -= 1;
        cut(request, reply);
        return reply;
      }
      return { claimed: true };
    });
    app.post('/v1/hub/ai-orders/:id/result', async (request, reply) => {
      const entry = this.orders.get((request.params as { id: string }).id);
      if (entry === undefined)
        return reply.status(404).send({ error: { code: 'AI_ORDER_NOT_FOUND' } });
      const parsed = AiRelayResultSchema.safeParse(request.body);
      if (!parsed.success) {
        this.violations.push(`result ${JSON.stringify(request.body)}`);
        return reply.status(400).send({ error: { code: 'VALIDATION_FAILED' } });
      }
      if (entry.status === 'RECEIVED') {
        this.violations.push('result for an order not claimed');
        return reply.status(409).send({ error: { code: 'AI_ORDER_NOT_CLAIMED' } });
      }
      if (entry.status === 'WITHDRAWN') {
        this.violations.push('result for a withdrawn order');
        return reply.status(409).send({ error: { code: 'AI_ORDER_WITHDRAWN' } });
      }
      entry.results.push(parsed.data);
      const result = parsed.data;
      if (
        result.outcome === 'PLACED' &&
        (result.order.orderId !== entry.order.id ||
          result.order.externalOrderId !== entry.order.externalOrderId)
      ) {
        this.violations.push(`AI_RESULT_MISMATCH for ${entry.order.id}`);
        return reply.status(422).send({ error: { code: 'AI_RESULT_MISMATCH' } });
      }
      if (this.switches.settleOnResult && entry.stored === undefined)
        entry.stored = { outcome: 'REFUSED', code: 'HUB_CANNOT_TAKE_IT', message: 'other' };
      if (entry.stored !== undefined && JSON.stringify(entry.stored) !== JSON.stringify(result))
        return reply.status(409).send({ error: { code: 'AI_ORDER_SETTLED' } });
      if (entry.stored === undefined) {
        entry.stored = result;
        entry.status = result.outcome === 'PLACED' ? 'PLACED' : 'REFUSED';
        entry.resultAt = performance.now();
      }
      this.wake();
      if (this.switches.dropResultReplies > 0) {
        this.switches.dropResultReplies -= 1;
        cut(request, reply);
        return reply;
      }
      return { id: entry.order.id, status: entry.status };
    });
    this.url = await app.listen({ host: '127.0.0.1', port: 0 });
    return this.url;
  }

  async close(): Promise<void> {
    this.wake();
    await this.app?.close();
  }

  /** Puts an order in as the ordering service would after the agent's create. */
  receive(
    input: Omit<AiOrderForHub, 'id' | 'receivedAt'> & { id?: string },
    status: AiRelayStatus = 'RECEIVED',
  ): FakeRelayOrder {
    const order = AiOrderForHubSchema.parse({
      ...input,
      id: input.id ?? randomUUID(),
      receivedAt: new Date().toISOString(),
    });
    const entry: FakeRelayOrder = {
      order,
      status,
      claims: 0,
      results: [],
      appearedAt: performance.now(),
    };
    this.orders.set(order.id, entry);
    this.wake();
    return entry;
  }

  /**
   * The agent's create on the ordering service: the order waits for the hub's result up to
   * `waitMs`. Unclaimed by then: withdrawn (nothing placed, certain). Claimed but unanswered:
   * "could not be confirmed".
   */
  async agentCreate(
    input: Omit<AiOrderForHub, 'id' | 'receivedAt'> & { id?: string },
    waitMs = AI_RELAY_CREATE_WAIT_MS,
  ): Promise<AgentAnswer & { entry: FakeRelayOrder }> {
    const entry = this.receive(input);
    const until = performance.now() + waitMs;
    while (entry.stored === undefined && performance.now() < until)
      await this.nextChange(until - performance.now());
    const result = entry.stored;
    if (result === undefined) {
      if (entry.status === 'RECEIVED' || entry.status === 'WITHDRAWN') {
        entry.status = 'WITHDRAWN';
        return { entry, status: 409, body: { error: { code: 'AI_ORDER_NOT_PLACED' } } };
      }
      return { entry, status: 504, body: { error: { code: 'AI_ORDER_UNCONFIRMED' } } };
    }
    if (result.outcome === 'PLACED') return { entry, status: 201, body: result.order };
    // The hub cannot take it: to the agent, the store is offline, in the hub's words.
    if (result.code === 'HUB_CANNOT_TAKE_IT')
      return {
        entry,
        status: 503,
        body: { error: { code: 'AI_STORE_OFFLINE', message: result.message } },
      };
    return {
      entry,
      status: result.code === 'AI_NOTE_TOO_LONG' ? 400 : 422,
      body: {
        error: {
          code: result.code,
          message: result.message,
          ...(result.details === undefined ? {} : { details: result.details }),
        },
      },
    };
  }

  /** RECEIVED orders still worth listing (not older than the agent's wait plus 5 s). */
  private waiting(): AiOrderForHub[] {
    const oldest = performance.now() - AI_RELAY_CREATE_WAIT_MS - 5_000;
    return [...this.orders.values()]
      .filter((e) => e.status === 'RECEIVED' && e.appearedAt >= oldest)
      .sort((a, b) => a.appearedAt - b.appearedAt)
      .slice(0, 20)
      .map((e) => e.order);
  }

  private wake(): void {
    for (const w of [...this.wakers]) w();
  }

  private nextChange(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.wakers.add(done);
    });
  }
}

/** Cuts the connection without an answer: the hub sees a network failure. */
function cut(request: FastifyRequest, reply: FastifyReply): void {
  reply.hijack();
  request.raw.socket.destroy();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A key shaped like the hub's ordering-service secret, assembled at run time. */
export const fakeServiceKey = (): string =>
  ['relay', 'test', 'shared', 'secret', 'x'.repeat(16)].join('-');
