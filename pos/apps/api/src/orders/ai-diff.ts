import type { Cart, CartLine, OrderEventBody, OrderLineInput } from '@cassidys/contracts';
import { canonicalJson } from '../idempotency/hash';
import { ApiError } from '../errors';

/**
 * AI order lines carry hub ids (`ai-1`, `ai-2`, …) so a later revision can name them.
 * Lines that already have an id keep it; the rest get the next free `ai-<n>`.
 */
export function withLineIds(
  lines: readonly CartLine[],
  taken: ReadonlySet<string>,
): OrderLineInput[] {
  const used = new Set([
    ...taken,
    ...lines.flatMap((l) => (l.lineId === undefined ? [] : [l.lineId])),
  ]);
  let n = 0;
  const next = () => {
    do n += 1;
    while (used.has(`ai-${String(n)}`));
    used.add(`ai-${String(n)}`);
    return `ai-${String(n)}`;
  };
  return lines.map((line) => ({ ...line, lineId: line.lineId ?? next() }));
}

/**
 * The order events that turn the stored cart into the agent's new one (M7-T03b2): void
 * lines that are gone, change lines whose content changed, add new lines, and flip
 * declined complimentary items. The same cart gives no events.
 */
export function cartEvents(
  current: Cart,
  next: { lines: readonly CartLine[]; declinedComplimentary: readonly string[] },
): OrderEventBody[] {
  const currentIds = new Set(
    current.lines.flatMap((l) => (l.lineId === undefined ? [] : [l.lineId])),
  );
  const seen = new Set<string>();
  for (const line of next.lines) {
    if (line.lineId === undefined) continue;
    if (seen.has(line.lineId))
      throw ApiError.badRequest('AI_LINE_ID_REPEATED', `Line "${line.lineId}" appears twice`);
    seen.add(line.lineId);
  }
  const lines = withLineIds(next.lines, currentIds);
  const byId = new Map(current.lines.map((l) => [l.lineId, l]));
  const nextIds = new Set(lines.map((l) => l.lineId));
  const events: OrderEventBody[] = [];
  for (const old of current.lines) {
    if (old.lineId !== undefined && !nextIds.has(old.lineId))
      events.push({
        type: 'LineVoided',
        lineId: old.lineId,
        reason: 'Changed by the AI phone agent',
      });
  }
  for (const line of lines) {
    const old = byId.get(line.lineId);
    if (old === undefined) events.push({ type: 'LineAdded', line });
    else if (canonicalJson(old) !== canonicalJson(line))
      events.push({ type: 'LineChanged', lineId: line.lineId, line });
  }
  const before = new Set(current.declinedComplimentary);
  const after = new Set(next.declinedComplimentary);
  for (const ruleId of after)
    if (!before.has(ruleId)) events.push({ type: 'ComplimentaryChanged', ruleId, declined: true });
  for (const ruleId of before)
    if (!after.has(ruleId)) events.push({ type: 'ComplimentaryChanged', ruleId, declined: false });
  return events;
}
