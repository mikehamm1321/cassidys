import type {
  Adjustment,
  ComboSuggestion,
  MenuCombo,
  PricedLine,
  PricingContext,
} from '@cassidys/contracts';
import { applyFactor, cents } from '@cassidys/domain';
import { applyDiscountToLines } from './discounts';
import type { ErrorCollector } from './errors';
import type { MenuIndex } from './menu-index';
import { inDailyWindow, localParts } from './time';
import type { ResolvedLine } from './validate';

type Slot = MenuCombo['slots'][number];

export interface ComboGroup {
  key: string;
  combo: MenuCombo;
  instance: string;
  /** slotId → resolved line filling it. */
  bySlot: Map<string, ResolvedLine>;
}

/**
 * Stage 5 of BLUEPRINT §9.2 (§9.6). A combo is a set of cart lines tagged
 * with the same (comboId, instance), one per slot. The combo price replaces
 * what those lines would cost à la carte for what the combo covers: each
 * slot item's base price with its group defaults, plus up to
 * `includedToppingCount` whole-topping units. Anything beyond that (more
 * toppings, deep dish…) stays charged, and slot upgrades add their surcharge.
 */
export function validateCombos(
  resolved: readonly ResolvedLine[],
  ctx: PricingContext,
  index: MenuIndex,
  errors: ErrorCollector,
): ComboGroup[] {
  const groups = new Map<string, ComboGroup>();
  const reported = new Set<string>();
  const local = windowParts(ctx);

  // Problems with the combo itself are reported once per instance, not once per line.
  const once = (
    key: string,
    reason: string,
    message: string,
    where: { path: string; lineId: string; suggestions?: string[] },
  ): void => {
    const k = `${key}\u0000${reason}`;
    if (reported.has(k)) return;
    reported.add(k);
    errors.add('COMBO_INVALID', message, where);
  };

  for (const r of resolved) {
    const tag = r.line.combo;
    if (tag === undefined) continue;
    const path = `lines.${r.index}.combo`;
    const key = `${tag.comboId}\u0000${tag.instance}`;
    const combo = index.combos.get(tag.comboId);
    if (combo === undefined) {
      once(key, 'unknown', `"${tag.comboId}" is not a combo on the menu`, {
        path: `${path}.comboId`,
        lineId: r.lineId,
        suggestions: [...index.combos.keys()],
      });
      continue;
    }
    if (!combo.active) {
      once(key, 'inactive', `${combo.name} is not offered right now`, { path, lineId: r.lineId });
      continue;
    }
    if (combo.channels !== undefined && !combo.channels.includes(ctx.channel)) {
      once(key, 'channel', `${combo.name} is not available via ${ctx.channel}`, {
        path,
        lineId: r.lineId,
      });
      continue;
    }
    if (!inDailyWindow(local, combo.days, combo.startTime, combo.endTime)) {
      once(key, 'window', `${combo.name} is only offered ${describeWindow(combo)}`, {
        path,
        lineId: r.lineId,
      });
      continue;
    }
    if (r.line.quantity !== 1) {
      errors.add(
        'COMBO_INVALID',
        `Combo items are one each; add another ${combo.name} instead of quantity ${r.line.quantity}`,
        { path: `lines.${r.index}.quantity`, lineId: r.lineId },
      );
      continue;
    }
    const slot = combo.slots.find((s) => s.id === tag.slotId);
    if (slot === undefined) {
      errors.add('COMBO_INVALID', `${combo.name} has no "${tag.slotId}" slot`, {
        path: `${path}.slotId`,
        lineId: r.lineId,
        suggestions: combo.slots.map((s) => s.id),
      });
      continue;
    }
    if (!slotAccepts(slot, r)) {
      errors.add(
        'COMBO_INVALID',
        `${r.variant.name} ${r.item.name} does not fit the "${slot.name}" slot of ${combo.name}`,
        { path, lineId: r.lineId },
      );
      continue;
    }
    let group = groups.get(key);
    if (group === undefined) {
      group = { key, combo, instance: tag.instance, bySlot: new Map() };
      groups.set(key, group);
    }
    if (group.bySlot.has(slot.id)) {
      errors.add('COMBO_INVALID', `${combo.name} already has its "${slot.name}" slot filled`, {
        path: `${path}.slotId`,
        lineId: r.lineId,
      });
      continue;
    }
    group.bySlot.set(slot.id, r);
  }

  const complete: ComboGroup[] = [];
  for (const group of groups.values()) {
    const missing = group.combo.slots.filter((s) => !group.bySlot.has(s.id));
    if (missing.length === 0) {
      complete.push(group);
      continue;
    }
    const first = [...group.bySlot.values()][0];
    errors.add(
      'COMBO_INVALID',
      `${group.combo.name} is missing: ${missing.map((s) => s.name).join(', ')}`,
      first === undefined ? {} : { path: `lines.${first.index}.combo`, lineId: first.lineId },
    );
  }
  return complete;
}

function slotAccepts(slot: Slot, r: ResolvedLine): boolean {
  const itemOk =
    slot.eligibleItemIds.includes(r.item.id) ||
    slot.eligibleCategoryIds.includes(r.item.categoryId);
  const sizeOk = slot.sizeKeys === undefined || slot.sizeKeys.includes(r.variant.sizeKey);
  return itemOk && sizeOk;
}

function describeWindow(combo: MenuCombo): string {
  const days =
    combo.days === undefined
      ? ''
      : combo.days.map((d) => d.charAt(0) + d.slice(1).toLowerCase()).join('/');
  const time =
    combo.startTime !== undefined || combo.endTime !== undefined
      ? ` ${combo.startTime ?? ''}–${combo.endTime ?? ''}`
      : '';
  return `${days}${time}`.trim() || 'at other times';
}

/**
 * What a slot covers of its line (base + defaults + the included toppings),
 * and the upgrade surcharge the chosen item triggers (most specific match:
 * item, then category, then size).
 */
function coverage(
  slot: Slot,
  r: ResolvedLine,
  line: PricedLine,
): { coveredCents: number; upgradeCents: number } {
  let covered = 0;
  let remainingUnits = slot.includedToppingCount; // whole-topping equivalents
  for (const c of line.components) {
    if (c.kind === 'BASE' || c.kind === 'INCLUDED') {
      covered += c.cents;
      continue;
    }
    if (c.kind !== 'MODIFIER' || c.cents <= 0) continue;
    // Whole-topping equivalents this component counts for (portion × action,
    // §9.3): a DOUBLE whole topping is 2 units, so a 1-topping slot covers half of it.
    const twelfths = c.countedTwelfths ?? 0;
    if (twelfths <= 0 || remainingUnits <= 0) continue;
    const units = twelfths / 12;
    if (units <= remainingUnits) {
      covered += c.cents;
      remainingUnits -= units;
    } else {
      covered += applyFactor(
        cents(c.cents),
        Math.round(remainingUnits * 12),
        Math.round(units * 12),
      );
      remainingUnits = 0;
    }
  }
  const upgrade =
    slot.upgrades.find((u) => u.itemId === r.item.id) ??
    slot.upgrades.find((u) => u.categoryId === r.item.categoryId) ??
    slot.upgrades.find(
      (u) =>
        u.itemId === undefined && u.categoryId === undefined && u.sizeKey === r.variant.sizeKey,
    );
  return { coveredCents: covered, upgradeCents: upgrade?.extraCents ?? 0 };
}

export function priceCombos(
  groups: readonly ComboGroup[],
  lines: PricedLine[],
): { adjustments: Adjustment[]; warnings: string[] } {
  const adjustments: Adjustment[] = [];
  const warnings: string[] = [];
  const byLineId = new Map(lines.map((l) => [l.lineId, l]));

  for (const group of groups) {
    const covered = new Map<string, number>();
    let coveredTotal = 0;
    let upgradesTotal = 0;
    const lineIds: string[] = [];
    for (const slot of group.combo.slots) {
      const r = group.bySlot.get(slot.id);
      const line = r === undefined ? undefined : byLineId.get(r.lineId);
      if (r === undefined || line === undefined) continue;
      const { coveredCents, upgradeCents } = coverage(slot, r, line);
      covered.set(line.lineId, coveredCents);
      coveredTotal += coveredCents;
      upgradesTotal += upgradeCents;
      lineIds.push(line.lineId);
    }
    const saving = coveredTotal - (group.combo.priceCents + upgradesTotal);
    if (saving <= 0) {
      warnings.push(`${group.combo.name} does not save anything on these items; priced à la carte`);
      continue;
    }
    const adjustment: Adjustment = {
      id: `combo:${group.combo.id}:${group.instance}`,
      kind: 'COMBO',
      label: upgradesTotal > 0 ? `${group.combo.name} (incl. upgrades)` : group.combo.name,
      cents: -saving,
      lineIds,
      requiresManager: false,
    };
    applyDiscountToLines(lines, adjustment, covered);
    adjustments.push(adjustment);
    // A slot's `lineName` ("Single serving salad" for the menu's Salad in a lunch special) is
    // what its line is called, so the ticket, the KDS, the kitchen and the receipt read it.
    for (const slot of group.combo.slots) {
      const r = group.bySlot.get(slot.id);
      const line = r === undefined ? undefined : byLineId.get(r.lineId);
      if (line !== undefined && slot.lineName !== undefined) line.kitchen.name = slot.lineName;
    }
  }
  return { adjustments, warnings };
}

/**
 * The moment a combo's days and hours are judged at: when the order was started, when the
 * hub says so (`comboWindowAt`, wave 21), else the time of pricing.
 */
function windowParts(ctx: PricingContext) {
  return localParts(ctx.comboWindowAt ?? ctx.at, ctx.timeZone);
}

/**
 * Combos the cart qualifies for but did not ask for (§9.6: the UI offers,
 * never auto-applies). Greedy slot filling over lines that are not already in
 * a combo and have quantity 1.
 */
export function suggestCombos(
  resolved: readonly ResolvedLine[],
  lines: readonly PricedLine[],
  index: MenuIndex,
  ctx: PricingContext,
): ComboSuggestion[] {
  const local = windowParts(ctx);
  const byLineId = new Map(lines.map((l) => [l.lineId, l]));
  const free = resolved.filter((r) => r.line.combo === undefined && r.line.quantity === 1);
  const suggestions: ComboSuggestion[] = [];

  for (const combo of index.menu.combos) {
    if (!combo.active || !combo.autoSuggest) continue;
    if (combo.channels !== undefined && !combo.channels.includes(ctx.channel)) continue;
    if (!inDailyWindow(local, combo.days, combo.startTime, combo.endTime)) {
      continue;
    }
    const used = new Set<string>();
    let coveredTotal = 0;
    let upgradesTotal = 0;
    const lineIds: string[] = [];
    let complete = true;
    for (const slot of combo.slots) {
      const match = free.find((r) => !used.has(r.lineId) && slotAccepts(slot, r));
      const line = match === undefined ? undefined : byLineId.get(match.lineId);
      if (match === undefined || line === undefined) {
        complete = false;
        break;
      }
      used.add(match.lineId);
      const { coveredCents, upgradeCents } = coverage(slot, match, line);
      coveredTotal += coveredCents;
      upgradesTotal += upgradeCents;
      lineIds.push(match.lineId);
    }
    if (!complete) continue;
    const saving = coveredTotal - (combo.priceCents + upgradesTotal);
    if (saving > 0) {
      suggestions.push({ comboId: combo.id, name: combo.name, savesCents: saving, lineIds });
    }
  }
  return suggestions.sort(
    (a, b) => b.savesCents - a.savesCents || a.comboId.localeCompare(b.comboId),
  );
}
