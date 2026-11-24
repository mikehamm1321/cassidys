import { createHash } from 'node:crypto';
import type { OnlineOrderResult } from '@cassidys/contracts';
import type { AiOrderRequestStore } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import { ONLINE_ACTOR, type IntakeOrders, type OrderingClient } from './intake';
import type { AiRelayClient } from './ai-intake';
import type { OrderService } from '../orders/service';

/**
 * The ordering service over HTTPS (ADR-0015). The hub only ever calls out. The key goes in
 * the Authorization header and nowhere else: never in a URL, a log line or an error.
 */
export function httpOrderingClient(
  baseUrl: string,
  key: string,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): OrderingClient {
  const call = options.fetch ?? fetch;
  const root = baseUrl.replace(/\/+$/, '');
  const send = async (method: string, path: string, body?: unknown): Promise<Response> =>
    call(`${root}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // Never follow a redirect: it would hand the key to wherever it points.
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
  /** Only the status ever leaves here: the answer's body may say things a log should not hold. */
  const ok = async (method: string, path: string, body?: unknown): Promise<Response> => {
    const res = await send(method, path, body);
    if (!res.ok) throw new Error(`ordering service answered ${String(res.status)} to ${path}`);
    return res;
  };
  /**
   * 409 and 404 mean the service no longer wants this order from the hub. `CLOSED`: it
   * closed the order because the hub never answered it (409 `ORDER_CLOSED_UNANSWERED`), or
   * has forgotten it altogether (404 `ORDER_NOT_FOUND`): the customer was told to call.
   * Only the code is read from the body; nothing else in it is kept.
   */
  const settle = async <T extends string>(
    path: string,
    body: unknown,
    done: T,
  ): Promise<T | 'GONE' | 'CLOSED'> => {
    const res = await send('POST', path, body);
    if (res.status === 409 || res.status === 404) {
      const code = await errorCode(res);
      if (res.status === 409 && code === 'ORDER_CLOSED_UNANSWERED') return 'CLOSED';
      // A 404 with any other code (a missing route on a wrong address) proves nothing.
      if (res.status === 404 && code === 'ORDER_NOT_FOUND') return 'CLOSED';
      return 'GONE';
    }
    if (!res.ok) throw new Error(`ordering service answered ${String(res.status)} to ${path}`);
    return done;
  };
  return {
    heartbeat: async (body) => {
      // `texts` is said only when true (M8-T07b): a service from before order texts refuses
      // a field it does not know, and a hub that cannot text has no reason to risk that.
      const { texts, ...rest } = body;
      const res = await ok('POST', '/v1/hub/heartbeat', texts ? { ...rest, texts } : rest);
      const said = (await res.json()) as { menuVersionId?: unknown };
      return { menuVersionId: typeof said.menuVersionId === 'string' ? said.menuVersionId : null };
    },
    pushMenu: async (menu) => {
      const res = await send('PUT', '/v1/hub/menu', menu);
      // 409: the service already has a newer menu than this one; nothing to do.
      if (!res.ok && res.status !== 409)
        throw new Error(`ordering service answered ${String(res.status)} to /v1/hub/menu`);
    },
    orders: async () => {
      const res = await ok('GET', '/v1/hub/orders');
      const body = (await res.json()) as { orders?: unknown };
      return Array.isArray(body.orders) ? (body.orders as unknown[]) : [];
    },
    claim: (id) => settle(`/v1/hub/orders/${id}/claim`, {}, 'CLAIMED'),
    result: (id, result: OnlineOrderResult) => settle(`/v1/hub/orders/${id}/result`, result, 'OK'),
  };
}

/**
 * M7-T13 (ADR-0018): the ordering service's phone-order routes, over HTTPS with the same
 * key as web orders. The pull is held open by the service (`hold` seconds) and given a few
 * seconds more here; claim and result are short, because a caller is waiting on the phone
 * (`AI_RELAY_CREATE_WAIT_MS`). Every call also ends at once when `signal` aborts (the hub is
 * stopping). Timers are cleared when each call ends, so none is left behind.
 */
export function httpAiRelayClient(
  baseUrl: string,
  key: string,
  options: {
    fetch?: typeof fetch;
    /** Claim and result. Default 2 s: two of them and the create fit well inside the wait. */
    callTimeoutMs?: number;
    /** How much longer than the hold the pull may take. Default 5 s. */
    holdSlackMs?: number;
  } = {},
): AiRelayClient {
  const call = options.fetch ?? fetch;
  const root = baseUrl.replace(/\/+$/, '');
  const callTimeoutMs = options.callTimeoutMs ?? 2_000;
  /** Runs one request under its own deadline and the caller's signal. */
  const timed = async <T>(
    ms: number,
    outer: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      ctl.abort(new Error('the ordering service did not answer in time'));
    }, ms);
    const onAbort = () => {
      ctl.abort(outer.reason);
    };
    if (outer.aborted) ctl.abort(outer.reason);
    else outer.addEventListener('abort', onAbort, { once: true });
    try {
      return await run(ctl.signal);
    } finally {
      clearTimeout(timer);
      outer.removeEventListener('abort', onAbort);
    }
  };
  const send = (method: string, path: string, signal: AbortSignal, body?: unknown) =>
    call(`${root}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // Never follow a redirect: it would hand the key to wherever it points.
      redirect: 'error',
      signal,
    });
  /** Only the status ever leaves here: the answer's body may say things a log should not hold. */
  const failed = (res: Response, path: string) =>
    new Error(`ordering service answered ${String(res.status)} to ${path}`);
  /** 404 or 409: the service no longer wants anything from the hub about this order. */
  const settled = async (res: Response): Promise<string | undefined> =>
    res.status === 404 || res.status === 409 ? ((await errorCode(res)) ?? '') : undefined;
  return {
    pull: (holdSeconds, signal) =>
      timed(holdSeconds * 1_000 + (options.holdSlackMs ?? 5_000), signal, async (s) => {
        const path = '/v1/hub/ai-orders';
        const res = await send('GET', `${path}?hold=${String(holdSeconds)}`, s);
        if (!res.ok) {
          await res.body?.cancel();
          throw failed(res, path);
        }
        const body = (await res.json()) as { orders?: unknown };
        return Array.isArray(body.orders) ? (body.orders as unknown[]) : [];
      }),
    claim: (id, signal) =>
      timed(callTimeoutMs, signal, async (s) => {
        const path = `/v1/hub/ai-orders/${id}/claim`;
        // The claim takes no body.
        const res = await send('POST', path, s);
        const code = await settled(res);
        if (code !== undefined)
          return code === 'AI_ORDER_WITHDRAWN'
            ? 'WITHDRAWN'
            : code === 'AI_ORDER_SETTLED'
              ? 'SETTLED'
              : 'GONE';
        if (!res.ok) {
          await res.body?.cancel();
          throw failed(res, path);
        }
        await res.body?.cancel();
        return 'CLAIMED';
      }),
    result: (id, result, signal) =>
      timed(callTimeoutMs, signal, async (s) => {
        const path = `/v1/hub/ai-orders/${id}/result`;
        const res = await send('POST', path, s, result);
        // A different result already there (409 AI_ORDER_SETTLED), an order no longer
        // claimed or let go of: nothing the hub sends now changes what the agent was told.
        if ((await settled(res)) !== undefined) return 'SETTLED';
        // 400 or 422 (AI_RESULT_MISMATCH): the service will never take this body; sending it
        // again changes nothing.
        if (res.status === 400 || res.status === 422) {
          await res.body?.cancel();
          return 'REJECTED';
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw failed(res, path);
        }
        await res.body?.cancel();
        return 'OK';
      }),
  };
}

/** The `error.code` of a refusal, or undefined: a body that is not the service's shape says nothing. */
async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } } | null;
    const code = body?.error?.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The hub's order service, as the intake uses it: create, read, and take back its own draft. */
export function intakeOrders(
  service: OrderService,
  contacts: AiOrderRequestStore,
  /** Read when used: the hub learns its location's id as it starts. */
  locationId: () => string,
  clock: Clock,
): IntakeOrders {
  return {
    get: (id) => service.get(id),
    create: (request, actor) => service.create(request, actor),
    pickupPrice: (cart) => service.pickupPrice(cart, 'WEB'),
    // The same table AI callers are kept in, without an integration key: the privacy
    // tools find a web customer exactly as they find a caller.
    rememberContact: (orderId, contact) =>
      contacts.record(
        locationId(),
        {
          orderId,
          keyId: null,
          externalOrderId: orderId,
          requestHash: createHash('sha256').update(`web:${orderId}`).digest('hex'),
          callerName: contact.name,
          callerPhone: contact.phone,
          callerAddress: contact.address ?? null,
          quotedTotalCents: contact.quotedTotalCents ?? null,
        },
        clock.now(),
      ),
    // Unsent WEB drafts this intake wrote (not one a person made under the channel).
    heldDrafts: async () => {
      const drafts = await service.list({ statuses: ['DRAFT'], channel: 'WEB', limit: 500 });
      const held: string[] = [];
      for (const draft of drafts) {
        const order = await service.get(draft.id);
        if (order?.createdBy.deviceId === ONLINE_ACTOR.deviceId) held.push(draft.id);
      }
      return held;
    },
    // N-11: the intake's own WEB drafts, still unsent and not cancelled, made since `since`.
    // Newest changes first, so the recent drafts are inside the 500 read (the cap is at
    // most 500); only those recent enough are looked up one by one.
    openDrafts: async (since) => {
      const drafts = await service.list({ statuses: ['DRAFT'], channel: 'WEB', limit: 500 });
      let open = 0;
      for (const draft of drafts) {
        if (Date.parse(draft.createdAt) < since.getTime()) continue;
        const order = await service.get(draft.id);
        if (
          order?.fulfillmentStatus === 'DRAFT' &&
          order.createdBy.deviceId === ONLINE_ACTOR.deviceId
        )
          open += 1;
      }
      return open;
    },
    cancelDraft: (id, expectedRevision, actor, reason, evenIfTouched) =>
      service.integrationChange(
        id,
        expectedRevision,
        actor,
        () => [{ type: 'OrderCancelled', reason }],
        {},
        { evenIfTouched },
      ),
    // A person is a staff member: the intake and every automatic process cancel with no
    // employee on the event.
    cancelledByPerson: async (id) => {
      const cancel = (await service.events(id)).findLast((e) => e.event.type === 'OrderCancelled');
      return (
        cancel !== undefined &&
        cancel.employeeId !== null &&
        cancel.deviceId !== ONLINE_ACTOR.deviceId
      );
    },
  };
}

/** Runs the intake every few seconds, one pass at a time, until stopped. */
export class IntakeLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private pass: Promise<unknown> | undefined;

  constructor(
    private readonly runOnce: () => Promise<unknown>,
    private readonly intervalMs: number,
    private readonly onError: (error: unknown) => void,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      this.pass = this.runOnce()
        .catch(this.onError)
        .finally(() => {
          if (this.running) this.timer = setTimeout(tick, this.intervalMs);
        });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.pass;
  }
}
