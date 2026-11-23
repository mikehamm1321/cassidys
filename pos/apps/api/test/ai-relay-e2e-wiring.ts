import type { FastifyInstance } from 'fastify';
import { httpAiRelayClient, httpOrderingClient } from '../src/online/client';
import type { AiRelayClient } from '../src/online/ai-intake';
import type { OrderingClient } from '../src/online/intake';

/**
 * M7-T13 end to end: the wiring between the REAL ordering service (`buildOrderingApp`) and the
 * REAL hub (`buildApp`) in one process. The hub's own HTTP clients (`httpAiRelayClient`,
 * `httpOrderingClient`) are used unchanged; only the network under them is replaced by
 * `app.inject` on the ordering app, so every request the hub makes is answered by the real
 * service's routes, and a held pull is really held (and really woken) by the service.
 */

/** Assembled at run time: never a credential-shaped literal in the source. */
export const HUB_KEY = ['e2e-hub-key', 'for-tests', '0123456789abcdef'].join('-');
export const AGENT_KEY = ['e2e-agent-key', 'for-tests', '0123456789abcdef'].join('-');
export const ORDERING_URL = 'https://ordering.e2e.test';

/** Switches a test flips on the hub's side of the wire. */
export interface WireSwitches {
  /**
   * The hub's result posts never arrive: each hangs until the hub gives up on it (its own
   * 2 s deadline, or its shutdown). Used to stand for a hub that dies between making the
   * order and answering it.
   */
  dropResults: boolean;
}

/** One request the hub made, for the test to look at. */
export interface WireCall {
  method: string;
  path: string;
  status: number | 'aborted' | 'dropped';
  ms: number;
}

/** The abort as fetch reports it: the signal's reason when it is an Error, else an AbortError. */
const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError');

/**
 * A `fetch` that answers from `target().inject(...)`. The path AND the query go through (the
 * hold is in the query). The caller's abort signal is honoured at once (the promise rejects
 * the moment it aborts) and is handed to inject, which ends the fake request the way a
 * client hanging up would.
 */
export function injectFetch(
  target: () => FastifyInstance,
  switches: WireSwitches,
  calls: WireCall[] = [],
): typeof fetch {
  return async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const signal = init?.signal ?? undefined;
    const started = performance.now();
    const call: WireCall = { method, path: url.pathname, status: 'aborted', ms: 0 };
    calls.push(call);
    if (signal?.aborted === true) throw abortError(signal);
    const aborted = new Promise<never>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          call.ms = performance.now() - started;
          reject(abortError(signal));
        },
        { once: true },
      );
    });
    aborted.catch(() => undefined);
    if (switches.dropResults && method === 'POST' && url.pathname.endsWith('/result')) {
      call.status = 'dropped';
      return aborted;
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const injected = target().inject({
      method: method as 'GET',
      url: `${url.pathname}${url.search}`,
      headers,
      ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
      ...(signal === undefined ? {} : { signal }),
    });
    injected.catch(() => undefined);
    const res = await Promise.race([injected, aborted]);
    call.status = res.statusCode;
    call.ms = performance.now() - started;
    const out = new Headers();
    for (const [name, value] of Object.entries(res.headers))
      if (value !== undefined)
        out.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    const empty = res.statusCode === 204 || res.statusCode === 304;
    return new Response(empty ? null : res.rawPayload, { status: res.statusCode, headers: out });
  };
}

/** The hub's two real clients of the ordering service, over inject. */
export function hubClients(
  target: () => FastifyInstance,
  switches: WireSwitches,
  calls: WireCall[] = [],
): { relay: AiRelayClient; online: OrderingClient } {
  const fetch = injectFetch(target, switches, calls);
  return {
    relay: httpAiRelayClient(ORDERING_URL, HUB_KEY, { fetch }),
    online: httpOrderingClient(ORDERING_URL, HUB_KEY, { fetch }),
  };
}
