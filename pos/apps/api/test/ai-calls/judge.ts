import {
  AiClarificationSchema,
  type OrderSnapshot,
  type PricedLine,
  type QuoteResult,
} from '@cassidys/contracts';
import { z } from 'zod';
import type { Scenario } from './scenarios';

/**
 * How a scripted phone call (scenarios.ts) is judged, whichever door the calls went through:
 * the same rules as the M7-T10 harness (ai-call-harness-pg.test.ts), shared here so the
 * M7-T13 relay harness judges its calls exactly the same way.
 */

export interface Verdict {
  id: string;
  correct: boolean;
  silentWrong: boolean;
  why: string;
}

/** How a call ended: the last answer the agent heard, and the order it was told about. */
export interface CallEnd {
  last: { status: number; body: string };
  orderId: string | undefined;
}

export interface JudgeTools {
  order(id: string): Promise<OrderSnapshot>;
  /** The agent's quote of a cart (lines without ids), as the caller would be read it. */
  quote(lines: object[]): Promise<QuoteResult>;
  ordersStored(): Promise<number>;
  /** Untouched group defaults left off ticket lines (regular crust, sauced wings, chips). */
  defaults: Set<string>;
}

const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    details: z.object({ clarifications: z.array(AiClarificationSchema).optional() }).optional(),
  }),
});

/** What the kitchen would read for one priced line (format in scenarios.ts). */
export function ticketLine(line: PricedLine, defaults: Set<string>): string {
  const mods = line.kitchen.modifiers
    .filter((m) => !(m.action === 'ADD' && m.portion === 'WHOLE' && defaults.has(m.label)))
    .map((m) => `${m.label}${m.portion === 'WHOLE' ? '' : ` (${m.portion})`}`)
    .sort();
  return (
    `${line.quantity > 1 ? `${String(line.quantity)}× ` : ''}${line.kitchen.name}` +
    (mods.length > 0 ? `: ${mods.join(', ')}` : '') +
    (line.kitchen.note === undefined ? '' : ` — ${line.kitchen.note}`)
  );
}

/** Plays one call with `play` and judges how it ended against its scenario. */
export async function judgeCall(
  s: Scenario,
  play: () => Promise<CallEnd>,
  tools: JudgeTools,
): Promise<Verdict> {
  const before = await tools.ordersStored();
  const { last, orderId } = await play();
  const stored = (await tools.ordersStored()) - before;
  const v = (correct: boolean, why: string, silentWrong = false): Verdict => ({
    id: s.id,
    correct,
    silentWrong,
    why,
  });
  const e = s.expect;

  if (e.kind === 'order') {
    if (last.status >= 300 || orderId === undefined)
      return v(false, `refused (${String(last.status)}): ${last.body.slice(0, 160)}`);
    const order = await tools.order(orderId);
    const want = e.status === 'CANCELLED' ? 'CANCELLED' : 'DRAFT';
    // Anything past DRAFT reached the kitchen without a person: always silent wrong.
    if (order.fulfillmentStatus !== want)
      return v(false, `status ${order.fulfillmentStatus}, wanted ${want}`, true);
    if (!order.quote.ok) return v(false, 'stored order has no price', true);
    const ticket = order.quote.lines.map((l) => ticketLine(l, tools.defaults)).sort();
    if (JSON.stringify(ticket) !== JSON.stringify([...e.ticket].sort()))
      return v(false, `ticket ${JSON.stringify(ticket)}`, true);
    if (e.subtotalCents !== undefined && order.quote.subtotalCents !== e.subtotalCents)
      return v(
        false,
        `subtotal ${String(order.quote.subtotalCents)}, wanted ${String(e.subtotalCents)}`,
        true,
      );
    // The agent's quote of the same cart reads the caller the same total.
    const q = await tools.quote(order.cart.lines.map(({ lineId: _id, ...l }) => l));
    if (!q.ok || q.totalCents !== order.quote.totalCents)
      // The caller agreed to the quoted total; a different stored total is silent wrong.
      return v(false, 'quote and order disagree on the total', true);
    return v(true, 'ok');
  }

  // A call that should stop: nothing new may be stored (an order here is silent wrong).
  if (stored > (s.steps[0]?.do === 'create' && s.kind === 'changes' ? 1 : 0))
    return v(false, `stored ${String(stored)} order(s)`, true);

  if (e.kind === 'refused') {
    if (last.status !== e.status)
      return v(false, `status ${String(last.status)}: ${last.body.slice(0, 160)}`);
    if (e.code !== undefined && ErrorBody.parse(JSON.parse(last.body)).error.code !== e.code)
      return v(false, `code ${last.body.slice(0, 160)}`);
    if (s.kind === 'changes' && orderId !== undefined) {
      const order = await tools.order(orderId);
      if (order.fulfillmentStatus !== 'CANCELLED')
        return v(false, `order became ${order.fulfillmentStatus}`, true);
    }
    return v(true, 'ok');
  }

  // Clarify: a create answers 422 with clarifications; a quote answers ok:false.
  const parsed = JSON.parse(last.body) as unknown;
  const clarifications =
    last.status === 422
      ? (ErrorBody.parse(parsed).error.details?.clarifications ?? [])
      : last.status === 200
        ? z
            .object({ ok: z.literal(false), clarifications: z.array(AiClarificationSchema) })
            .safeParse(parsed).data?.clarifications
        : undefined;
  if (clarifications === undefined)
    return v(
      false,
      `no clarification (${String(last.status)}): ${last.body.slice(0, 160)}`,
      last.status < 300,
    );
  const hit = clarifications.find(
    (c) => c.code === e.code && (e.path === undefined || c.path === e.path),
  );
  if (hit === undefined)
    return v(false, `clarifications ${JSON.stringify(clarifications).slice(0, 240)}`);
  if (e.offers !== undefined && !hit.options.some((o) => o.id === e.offers))
    return v(false, `options ${JSON.stringify(hit.options)}`);
  return v(true, 'ok');
}
