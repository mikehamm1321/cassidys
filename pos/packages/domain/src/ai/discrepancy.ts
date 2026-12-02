import type {
  AiDiscrepancy,
  AiLineChange,
  AiReviewLine,
  AiReviewOutcome,
  CartLine,
  OrderSnapshot,
} from '@cassidys/contracts';

/**
 * M7-T11: where staff changed what the AI phone agent wrote down. Compares the order as the
 * agent last left it with the order as staff sent it to the kitchen: lines added, removed or
 * changed (item, size, options, quantity, note), the order type and the total. Pure.
 */

/** What one side of the comparison needs from an order snapshot. */
export type ReviewSnapshot = Pick<OrderSnapshot, 'fulfillment' | 'cart' | 'quote'>;

/** How the order ended, from its events (the caller decides; see AiReviewOutcome). */
export type AiOrderEnd =
  | { kind: 'WAITING' }
  | { kind: 'SENT'; sent: ReviewSnapshot }
  | { kind: 'REJECTED' }
  | { kind: 'CANCELLED_BY_CALLER' };

export interface AiOrderComparison {
  outcome: AiReviewOutcome;
  discrepancies: AiDiscrepancy[];
}

interface Keyed {
  lineId: string | undefined;
  line: CartLine;
  view: AiReviewLine;
}

const PORTION_NAMES: Readonly<Record<string, string>> = {
  LEFT: 'left half',
  RIGHT: 'right half',
  Q1: 'quarter 1',
  Q2: 'quarter 2',
  Q3: 'quarter 3',
  Q4: 'quarter 4',
  T1: 'third 1',
  T2: 'third 2',
  T3: 'third 3',
};
const ACTION_NAMES: Readonly<Record<string, string>> = {
  REMOVE: 'no',
  LIGHT: 'light',
  EXTRA: 'extra',
  DOUBLE: 'double',
  SUBSTITUTE: 'swap to',
  ON_SIDE: 'on the side',
};

function optionLabel(label: string, action: string, portion: string): string {
  const act = ACTION_NAMES[action];
  const text =
    act === undefined ? label : action === 'ON_SIDE' ? `${label} ${act}` : `${act} ${label}`;
  const part = PORTION_NAMES[portion];
  return part === undefined ? text : `${text} (${part})`;
}

/** The lines of one snapshot as the kitchen reads them; ids when the menu names are missing. */
export function reviewLines(snapshot: ReviewSnapshot): AiReviewLine[] {
  return keyed(snapshot).map((k) => k.view);
}

function keyed(snapshot: ReviewSnapshot): Keyed[] {
  const priced = snapshot.quote.ok ? snapshot.quote.lines : [];
  return snapshot.cart.lines.map((line, index) => {
    const p =
      priced.find((q) => line.lineId !== undefined && q.lineId === line.lineId) ??
      (line.lineId === undefined ? priced[index] : undefined);
    const options =
      p === undefined
        ? [
            ...line.modifiers.map((m) => optionLabel(m.modifierId, m.action, m.portion)),
            ...(line.sections?.parts ?? []).flatMap((s) => [
              optionLabel(s.itemId, 'ADD', s.portion),
              ...s.modifiers.map((m) => optionLabel(m.modifierId, m.action, s.portion)),
            ]),
          ]
        : p.kitchen.modifiers.map((m) => optionLabel(m.label, m.action, m.portion));
    const view: AiReviewLine = {
      name: p?.itemName ?? line.itemId,
      size: p?.variantName ?? line.variantId,
      quantity: line.quantity,
      options,
      ...(line.note === undefined || line.note === '' ? {} : { note: line.note }),
    };
    return { lineId: line.lineId, line, view };
  });
}

/** The same JSON for the same content, whatever the key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return value === undefined ? 'null' : JSON.stringify(value);
}

/** Options and split sections, in any order the same. */
function optionsKey(line: CartLine): string {
  const mods = line.modifiers.map(canonical).sort();
  const parts = (line.sections?.parts ?? [])
    .map((s) => canonical({ ...s, modifiers: s.modifiers.map(canonical).sort() }))
    .sort();
  return canonical({ mods, style: line.sections?.style ?? null, parts });
}

function changesBetween(a: CartLine, b: CartLine): AiLineChange[] {
  const changes: AiLineChange[] = [];
  if (a.itemId !== b.itemId) changes.push('ITEM');
  if (a.variantId !== b.variantId) changes.push('SIZE');
  if (optionsKey(a) !== optionsKey(b)) changes.push('OPTIONS');
  if (a.quantity !== b.quantity) changes.push('QUANTITY');
  if ((a.note ?? '') !== (b.note ?? '')) changes.push('NOTE');
  return changes;
}

/**
 * Lines are paired by their id first (a staff edit keeps it). A line staff removed and typed
 * in again the same is no change; one typed again for the same item with something different
 * is a change; whatever is left was added or removed.
 */
function lineDiscrepancies(agent: Keyed[], sent: Keyed[]): AiDiscrepancy[] {
  const out: AiDiscrepancy[] = [];
  const left = [...agent];
  const right = [...sent];
  const take = (list: Keyed[], match: (k: Keyed) => boolean): Keyed | undefined => {
    const i = list.findIndex(match);
    return i < 0 ? undefined : list.splice(i, 1)[0];
  };
  const pairs: [Keyed, Keyed][] = [];
  for (const a of [...left]) {
    if (a.lineId === undefined) continue;
    const b = take(right, (k) => k.lineId === a.lineId);
    if (b !== undefined) {
      take(left, (k) => k === a);
      pairs.push([a, b]);
    }
  }
  for (const a of [...left]) {
    const b = take(right, (k) => changesBetween(a.line, k.line).length === 0);
    if (b !== undefined) {
      take(left, (k) => k === a);
      pairs.push([a, b]);
    }
  }
  for (const a of [...left]) {
    const b = take(right, (k) => k.line.itemId === a.line.itemId);
    if (b !== undefined) {
      take(left, (k) => k === a);
      pairs.push([a, b]);
    }
  }
  for (const [a, b] of pairs) {
    const changes = changesBetween(a.line, b.line);
    if (changes.length > 0)
      out.push({ kind: 'LINE_CHANGED', changes, before: a.view, after: b.view });
  }
  for (const a of left) out.push({ kind: 'LINE_REMOVED', line: a.view });
  for (const b of right) out.push({ kind: 'LINE_ADDED', line: b.view });
  return out;
}

/** Everything that differs between what the agent wrote down and what staff sent. */
export function aiOrderDiscrepancies(agent: ReviewSnapshot, sent: ReviewSnapshot): AiDiscrepancy[] {
  const out = lineDiscrepancies(keyed(agent), keyed(sent));
  if (agent.fulfillment.type !== sent.fulfillment.type)
    out.push({
      kind: 'ORDER_TYPE_CHANGED',
      before: agent.fulfillment.type,
      after: sent.fulfillment.type,
    });
  const before = agent.quote.ok ? agent.quote.totalCents : null;
  const after = sent.quote.ok ? sent.quote.totalCents : null;
  if (before !== null && after !== null && before !== after)
    out.push({ kind: 'TOTAL_CHANGED', beforeCents: before, afterCents: after });
  return out;
}

/** The review of one AI order: how it ended and, when sent, what staff changed. */
export function compareAiOrder(agent: ReviewSnapshot, end: AiOrderEnd): AiOrderComparison {
  switch (end.kind) {
    case 'WAITING':
      return { outcome: 'WAITING', discrepancies: [] };
    case 'REJECTED':
      return { outcome: 'REJECTED', discrepancies: [] };
    case 'CANCELLED_BY_CALLER':
      return { outcome: 'CANCELLED_BY_CALLER', discrepancies: [] };
    case 'SENT': {
      const discrepancies = aiOrderDiscrepancies(agent, end.sent);
      return {
        outcome: discrepancies.length === 0 ? 'ACCEPTED_UNCHANGED' : 'ACCEPTED_CHANGED',
        discrepancies,
      };
    }
  }
}
