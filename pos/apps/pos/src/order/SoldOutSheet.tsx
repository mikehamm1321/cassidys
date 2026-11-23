import { useMemo, useState } from 'react';
import {
  tappableSizeKeys,
  variantTappedOut,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
} from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { setItemAvailability, setModifierAvailability, setSizeAvailability } from '../api/menu';
import { ApiError } from '../api/request';
import { menuView } from './menuView';
import { approvalChallenge, OverrideSheet, overridable } from './OverrideSheet';

type Kind = 'item' | 'size' | 'topping';
interface Answer {
  available: boolean;
  changed: boolean;
}
type Setter = (id: string, available: boolean, overrideId?: string) => Promise<Answer>;

export interface SoldOutSheetProps {
  menu: MenuDocument;
  onClose: () => void;
  /** Called once after an answer with `changed: true` (not a no-op, not an error). */
  onChanged?: (() => void) | undefined;
  /** Injected for tests; the real calls go to the hub and are never queued. */
  setAvailability?: Setter;
  setToppingAvailability?: Setter;
  setSizeAvailability?: Setter;
}

/** Plain words for each refusal; nothing changes on screen when one happens. */
function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0 || error.code === 'NETWORK')
      return 'Cannot reach the hub. Nothing was changed. Try again when it is back.';
    if (error.code === 'APPROVAL_SPENT')
      return 'The manager approval was used or ran out. Nothing was changed. Try again.';
    if (error.status === 403) return 'Only an owner or manager can do this. Nothing was changed.';
    if (error.code === 'ITEM_NOT_FOUND')
      return 'That item is not on the published menu. Nothing was changed.';
    if (error.code === 'MODIFIER_NOT_FOUND')
      return 'That topping is not on the published menu. Nothing was changed.';
    if (error.code === 'SIZE_NOT_FOUND')
      return 'Nothing on the published menu comes in that size. Nothing was changed.';
    if (error.code === 'SIZE_NOT_PIZZA')
      return 'Only a pizza size can be sold out in one tap. Mark the items sold out one by one. Nothing was changed.';
    if (error.code === 'MENU_NOT_PUBLISHED')
      return 'The shop has no published menu yet. Nothing was changed.';
  }
  return 'Could not change that. Nothing was changed. Try again.';
}

/** One row of the Sizes tab: a size key and every item that comes in it. */
export interface SizeRow {
  sizeKey: string;
  name: string;
  items: MenuItem[];
  /** Sold out by the tap here on some item, or selling on none: "Back in stock" is offered. */
  out: boolean;
  /** Selling, but off for some items in the back office (those stay off; R-89). */
  partly: boolean;
}

/**
 * Sizes worth a tap: a size some pizza comes in (`tappableSizeKeys`, the hub's own rule, so
 * it refuses nothing listed here). "Regular" on every drink and side is left out: marking it
 * would sell them all out at once.
 */
export function sizeRows(menu: MenuDocument): SizeRow[] {
  const rows = new Map<string, SizeRow & { order: number; tapped: boolean; selling: boolean }>();
  const items = menu.items.filter((i) => i.active);
  for (const item of items)
    for (const v of item.variants) {
      const row = rows.get(v.sizeKey) ?? {
        sizeKey: v.sizeKey,
        name: v.name,
        items: [],
        out: false,
        partly: false,
        tapped: false,
        selling: false,
        order: v.sortOrder,
      };
      // A pizza's name for the size reads best ("Large", not "Large Twists").
      if (item.kind === 'PIZZA' && row.items.every((i) => i.kind !== 'PIZZA')) row.name = v.name;
      row.items.push(item);
      if (variantTappedOut(v)) row.tapped = true;
      else if (v.available === false) row.partly = true;
      else row.selling = true;
      rows.set(v.sizeKey, row);
    }
  const sized = tappableSizeKeys(menu);
  return [...rows.values()]
    .filter((r) => sized.has(r.sizeKey))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map(({ order: _order, tapped, selling, ...r }) => {
      const out = tapped || !selling;
      return { ...r, out, partly: r.partly && !out };
    });
}

/** Toppings first, then other options, each once, under the first choice that lists it. */
function toppingSections(menu: MenuDocument): { name: string; modifiers: MenuModifier[] }[] {
  const byId = new Map(menu.modifiers.filter((m) => m.active).map((m) => [m.id, m]));
  const seen = new Set<string>();
  return [...menu.modifierGroups]
    .sort((a, b) => Number(b.portionable) - Number(a.portionable) || a.sortOrder - b.sortOrder)
    .map((g) => ({
      name: g.name,
      modifiers: g.modifierIds.flatMap((id) => {
        const m = byId.get(id);
        if (m === undefined || seen.has(id)) return [];
        seen.add(id);
        return [m];
      }),
    }))
    .filter((s) => s.modifiers.length > 0);
}

interface Pending {
  kind: Kind;
  id: string;
  name: string;
  available: boolean;
}

/**
 * "86": mark an item, a size or a topping sold out, or bring it back, without leaving the
 * order (M8-T08b; Q-80 for sizes and toppings). Only a manager may (owner, 2026-11-22): on
 * a cashier's terminal the hub refuses and a manager types their PIN here; the hub records
 * who approved it. After a real change `onChanged` asks the shell to fetch the menu again;
 * until the new menu arrives this sheet remembers the hub's answer.
 */
export function SoldOutSheet({
  menu,
  onClose,
  onChanged,
  setAvailability = setItemAvailability,
  setToppingAvailability = setModifierAvailability,
  setSizeAvailability: setSize = setSizeAvailability,
}: SoldOutSheetProps) {
  const view = useMemo(() => menuView(menu), [menu]);
  const sizes = useMemo(() => sizeRows(menu), [menu]);
  const toppings = useMemo(() => toppingSections(menu), [menu]);
  const [tab, setTab] = useState<Kind>('item');
  // Remembered only until the menu reloads: then the hub's menu is the truth.
  const [answers, setAnswers] = useState<{ menu: MenuDocument; by: Record<string, boolean> }>({
    menu,
    by: {},
  });
  const current = answers.menu === menu ? answers.by : {};
  const [confirming, setConfirming] = useState<Pending | null>(null);
  const [approving, setApproving] = useState<{ pending: Pending; challenge?: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const key = (kind: Kind, id: string) => `${kind}:${id}`;
  const isAvailable = (kind: Kind, id: string, fromMenu: boolean) =>
    current[key(kind, id)] ?? fromMenu;
  const setterFor = (kind: Kind): Setter =>
    kind === 'item' ? setAvailability : kind === 'size' ? setSize : setToppingAvailability;

  async function change(pending: Pending, overrideId?: string) {
    if (busyId !== null) return;
    setMessage(null);
    setConfirming(null);
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setMessage('Cannot reach the hub. Nothing was changed. Try again when it is back.');
      return;
    }
    const k = key(pending.kind, pending.id);
    setBusyId(k);
    try {
      const set = setterFor(pending.kind);
      const res =
        overrideId === undefined
          ? await set(pending.id, pending.available)
          : await set(pending.id, pending.available, overrideId);
      setAnswers((a) => ({
        menu,
        by: { ...(a.menu === menu ? a.by : {}), [k]: res.available },
      }));
      if (res.changed) onChanged?.();
      setMessage(
        res.available
          ? `${pending.name} is back in stock.`
          : pending.available
            ? // Asked back, still out: no item's size was turned off by a tap here.
              `${pending.name} is turned off item by item in the back office. Turn it on there (Items & sizes).`
            : `${pending.name} is sold out. It is no longer offered.`,
      );
    } catch (error) {
      // A cashier's terminal: a manager approves this one change with their PIN.
      if (overrideId === undefined && overridable(error) === 'MENU_PUBLISH') {
        const challenge = approvalChallenge(error);
        setApproving(challenge === undefined ? { pending } : { pending, challenge });
        return;
      }
      setMessage(refusal(error));
    } finally {
      setBusyId(null);
    }
  }

  if (approving !== null) {
    const { pending } = approving;
    return (
      <OverrideSheet
        permission="MENU_PUBLISH"
        what={`${pending.name}: ${pending.available ? 'back in stock' : 'sold out'}`}
        challenge={approving.challenge}
        onApproved={(overrideId) => {
          setApproving(null);
          void change(pending, overrideId);
        }}
        onClose={() => {
          setApproving(null);
          setMessage('Nothing was changed.');
        }}
      />
    );
  }

  if (confirming !== null) {
    return (
      <Sheet
        open
        onClose={() => {
          setConfirming(null);
        }}
        title="Mark sold out"
        actions={
          <>
            <Button
              variant="secondary"
              size="lg"
              disabled={busyId !== null}
              onClick={() => {
                setConfirming(null);
              }}
            >
              Back
            </Button>
            <Button
              variant="danger"
              size="lg"
              loading={busyId !== null}
              onClick={() => {
                void change(confirming);
              }}
            >
              Mark sold out
            </Button>
          </>
        }
      >
        <p>{confirmText(confirming, sizes)}</p>
      </Sheet>
    );
  }

  const row = (pending: Omit<Pending, 'available'>, available: boolean, note?: string) => {
    const k = key(pending.kind, pending.id);
    return (
      <li key={k} className="pos-soldout-row">
        <span>
          {pending.name}
          {!available && <strong> Sold out</strong>}
          {note !== undefined && <small className="pos-soldout-note">{note}</small>}
        </span>
        {available ? (
          <Button
            variant="danger"
            disabled={busyId !== null}
            aria-label={`Mark ${pending.name} sold out`}
            onClick={() => {
              setMessage(null);
              setConfirming({ ...pending, available: false });
            }}
          >
            Mark sold out
          </Button>
        ) : (
          <Button
            loading={busyId === k}
            disabled={busyId !== null}
            aria-label={`Put ${pending.name} back in stock`}
            onClick={() => {
              void change({ ...pending, available: true });
            }}
          >
            Back in stock
          </Button>
        )}
      </li>
    );
  };

  const tabs: { kind: Kind; label: string }[] = [
    { kind: 'item', label: 'Items' },
    { kind: 'size', label: 'Sizes' },
    { kind: 'topping', label: 'Toppings' },
  ];

  return (
    <Sheet
      open
      onClose={onClose}
      title="Sold out (86)"
      actions={
        <Button variant="secondary" size="lg" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div role="group" aria-label="What to mark" className="pos-soldout-tabs">
        {tabs.map((t) => (
          <Button
            key={t.kind}
            size="lg"
            variant={tab === t.kind ? 'primary' : 'secondary'}
            aria-pressed={tab === t.kind}
            onClick={() => {
              setTab(t.kind);
            }}
          >
            {t.label}
          </Button>
        ))}
      </div>
      {message !== null && (
        <p role="alert" className="pos-sheet-note">
          {message}
        </p>
      )}
      {tab === 'item' &&
        view.categories.map((category) => (
          <section key={category.id} aria-label={category.name}>
            <h3>{category.name}</h3>
            <ul className="pos-soldout-list">
              {view
                .itemsIn(category.id)
                .map((item) =>
                  row(
                    { kind: 'item', id: item.id, name: item.name },
                    isAvailable('item', item.id, item.available),
                  ),
                )}
            </ul>
          </section>
        ))}
      {tab === 'size' && (
        <section aria-label="Sizes">
          <p className="pos-sheet-note">
            A size marked sold out here is sold out on every item that comes in it.
          </p>
          <ul className="pos-soldout-list">
            {sizes.map((s) =>
              row(
                { kind: 'size', id: s.sizeKey, name: s.name },
                isAvailable('size', s.sizeKey, !s.out),
                s.partly ? 'Out on some items' : `${String(s.items.length)} items`,
              ),
            )}
          </ul>
        </section>
      )}
      {tab === 'topping' &&
        toppings.map((section) => (
          <section key={section.name} aria-label={section.name}>
            <h3>{section.name}</h3>
            <ul className="pos-soldout-list">
              {section.modifiers.map((m) =>
                row(
                  { kind: 'topping', id: m.id, name: m.name },
                  isAvailable('topping', m.id, m.available),
                ),
              )}
            </ul>
          </section>
        ))}
    </Sheet>
  );
}

/** What the tap does, in plain words, before it is done. */
function confirmText(pending: Pending, sizes: SizeRow[]): string {
  if (pending.kind === 'item')
    return `Mark ${pending.name} sold out? It stops being offered here, on the phone line and on the website.`;
  const everywhere = `${pending.name} is sold out on every terminal, the website and phone orders until you turn it back on.`;
  if (pending.kind === 'topping')
    return `${everywhere} Pizzas that come with it are made without it, and the ticket says so.`;
  const size = sizes.find((s) => s.sizeKey === pending.id);
  const others = (size?.items ?? []).filter((i) => i.kind !== 'PIZZA').map((i) => i.name);
  const count = size?.items.length ?? 0;
  // Back in stock undoes this tap only: an item's size turned off in the back office stays off.
  return `${everywhere} That is ${String(count)} ${count === 1 ? 'item' : 'items'}${
    others.length === 0 ? '' : `, including ${others.join(', ')}`
  }. Back in stock later turns ${pending.name} back on for the items this turns off; one turned off in the back office stays off.`;
}
