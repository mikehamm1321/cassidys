import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CartLine,
  MenuDocument,
  MenuItem,
  OrderEditEvent,
  Permission,
} from '@cassidys/contracts';
import { OrderEventError } from '@cassidys/domain';
import { Button, Sheet, Tile, TileGrid, useToast } from '@cassidys/ui';
import { describeError } from '../api';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed } from '../sync/localOrder';
import type { OrderClient } from '../sync/orderClient';
import { LineSheet } from './LineSheet';
import { NoteSheet } from './NoteSheet';
import { OptionsSheet } from './OptionsSheet';
import { OverrideSheet, overridable } from './OverrideSheet';
import { ReasonSheet } from './ReasonSheet';
import { Ticket } from './Ticket';
import { menuView, priceRange } from './menuView';
import { newLineId } from './lineId';
import { ticketLines } from './ticketView';

/** Hook for the pizza builder (M3-T08): build or edit a pizza line; undefined = cancelled. */
export type BuildPizza = (item: MenuItem, initial?: CartLine) => Promise<CartLine | undefined>;

export interface OrderEntryScreenProps {
  order: LocalOrder;
  menu: MenuDocument;
  client: OrderClient;
  buildPizza?: BuildPizza | undefined;
  /** Every accepted or queued change (and every reload after a conflict) arrives here. */
  onOrderChanged: (order: LocalOrder) => void;
  /** The order was sent: to the kitchen, or into the queue when the hub is away. */
  onSent: (order: LocalOrder, queued: boolean) => void;
  /** Done editing an order that was sent earlier (its changes are already revisions). */
  onDone: () => void;
  /** The order was discarded (draft) or cancelled with a reason (sent). */
  onDiscarded: () => void;
}

type SheetState =
  | { kind: 'options'; item: MenuItem }
  | { kind: 'line'; lineId: string }
  | { kind: 'confirm-discard' }
  | { kind: 'cancel' }
  | { kind: 'note' }
  | null;

/** A hub refusal a manager can lift: the PIN sheet, then the same call again with the approval. */
interface PendingOverride {
  permission: Permission;
  what: string;
  retry: (overrideId: string) => void;
}

const CATEGORY_KEYS = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'];

const CANCEL_REASONS = [
  'Customer changed their mind',
  'Entered by mistake',
  'Duplicate order',
  'Kitchen cannot make it',
] as const;

/**
 * The three-panel order screen (BLUEPRINT §13.3; M3-T07): categories on the
 * left, items in the middle, the live ticket on the right. Every change is an
 * event sent to the hub through the order client, which re-prices and returns
 * the snapshot shown here, or queues the change when the hub is away
 * (M3-T13); the terminal never computes a total (ADR-0004). An order that was
 * sent already (M3-T11) is edited the same way: each change is a new revision
 * on the hub, removing a line the kitchen has or cancelling asks a manager.
 */
export function OrderEntryScreen({
  order,
  menu,
  client,
  buildPizza,
  onOrderChanged,
  onSent,
  onDone,
  onDiscarded,
}: OrderEntryScreenProps) {
  const toast = useToast();
  const view = useMemo(() => menuView(menu), [menu]);
  const lines = useMemo(() => ticketLines(order, view), [order, view]);
  const [categoryId, setCategoryId] = useState<string | undefined>(view.categories[0]?.id);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [override, setOverride] = useState<PendingOverride | null>(null);
  const [busy, setBusy] = useState(false);

  const sent = order.snapshot !== undefined && order.snapshot.fulfillmentStatus !== 'DRAFT';
  const items = categoryId === undefined ? [] : view.itemsIn(categoryId);

  /** Send events; on a stale revision reload the order; on a manager-only refusal ask for the PIN. */
  const apply = useCallback(
    async (events: OrderEditEvent[], what = 'change the order', overrideId?: string) => {
      setBusy(true);
      try {
        const result = await client.apply(order, events, overrideId);
        // Clear busy before handing the new order up, so the fresh ticket never renders greyed out.
        setBusy(false);
        onOrderChanged(result.order);
        if (result.kind === 'conflict') {
          toast.show({
            kind: 'warning',
            title: 'This order changed on another terminal',
            message: 'The ticket was reloaded. Tap again to apply your change.',
          });
          return false;
        }
        if (result.kind === 'queued' && result.order.queued === 1) {
          toast.show({
            kind: 'warning',
            title: 'Hub not answering',
            message: 'Changes are saved on this terminal and sent when the hub is back.',
            id: 'pos-hub-away',
          });
        }
        return true;
      } catch (error) {
        const permission = overridable(error);
        if (permission !== undefined) {
          setOverride({
            permission,
            what,
            retry: (id) => {
              void apply(events, what, id);
            },
          });
          return false;
        }
        toast.show({
          kind: 'error',
          title: 'Could not change the order',
          message: error instanceof OrderEventError ? error.message : describeError(error),
        });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [client, order, onOrderChanged, toast],
  );

  const addLine = (line: CartLine) =>
    apply(
      [{ type: 'LineAdded', line: { ...line, lineId: line.lineId ?? newLineId() } }],
      'add an item',
    );

  const tapItem = async (item: MenuItem) => {
    if (busy) return;
    if (item.kind === 'PIZZA') {
      if (buildPizza === undefined) {
        toast.show({
          kind: 'info',
          title: 'The pizza builder arrives next',
          message: 'Add sides and drinks for now.',
        });
        return;
      }
      const line = await buildPizza(item);
      if (line !== undefined) await addLine(line);
      return;
    }
    if (view.groups(item).length > 0 || item.variants.length > 1) {
      setSheet({ kind: 'options', item });
      return;
    }
    const variant = item.variants[0];
    if (variant === undefined) return;
    await addLine({
      lineId: newLineId(),
      itemId: item.id,
      variantId: variant.id,
      quantity: 1,
      modifiers: [],
    });
  };

  const cartLineOf = (lineId: string): CartLine | undefined =>
    order.cart.lines.find((l) => l.lineId === lineId);

  const send = async () => {
    if (busy || sent || lines.length === 0) return;
    setBusy(true);
    try {
      const result = await client.send(order);
      if (result.fireError !== undefined) {
        toast.show({
          kind: 'warning',
          title: 'Accepted, but not fired to the kitchen',
          message: describeError(result.fireError),
        });
      }
      if (result.queued) {
        toast.show({
          kind: 'warning',
          title: 'Saved on this terminal, not yet sent to the kitchen',
          message: 'The hub is not answering. The order goes out the moment it is back.',
        });
      } else {
        toast.show({
          kind: 'success',
          title: `Order #${String(result.order.snapshot?.displayNumber ?? '—')} sent`,
        });
      }
      onSent(result.order, result.queued);
    } catch (error) {
      toast.show({
        kind: 'error',
        title: 'Could not send the order',
        message: describeError(error),
      });
      setBusy(false);
    }
  };

  /** Discard a draft, or cancel a sent order with a reason (a manager approves past DRAFT, Q-07). */
  const cancel = async (reason: string, overrideId?: string) => {
    setBusy(true);
    try {
      await client.discard(order, reason, overrideId);
      onDiscarded();
    } catch (error) {
      setBusy(false);
      const permission = overridable(error);
      if (permission !== undefined) {
        setOverride({
          permission,
          what: `cancel order #${String(order.snapshot?.displayNumber ?? '—')}: ${reason}`,
          retry: (id) => {
            void cancel(reason, id);
          },
        });
        return;
      }
      toast.show({
        kind: 'error',
        title: sent ? 'Could not cancel the order' : 'Could not discard the order',
        message: describeError(error),
      });
    }
  };

  const askDiscard = () => {
    if (sent) setSheet({ kind: 'cancel' });
    else if (lines.length === 0) void cancel('discarded');
    else setSheet({ kind: 'confirm-discard' });
  };

  const saveNote = (note: string) => {
    setSheet(null);
    const { note: _old, ...rest } = order.fulfillment;
    void apply(
      [{ type: 'FulfillmentSet', fulfillment: note === '' ? rest : { ...rest, note } }],
      'change the note',
    );
  };

  // F1–F8 pick categories, Ctrl+S sends, Esc discards a draft or finishes a sent order
  // (BLUEPRINT §13.4). Sheets own their keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (sheet !== null || override !== null) return;
      const fIndex = CATEGORY_KEYS.indexOf(event.key);
      if (fIndex !== -1) {
        const category = view.categories[fIndex];
        if (category !== undefined) {
          event.preventDefault();
          setCategoryId(category.id);
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void send();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (sent) onDone();
        else askDiscard();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  });

  return (
    <section className="pos-entry" aria-label="Order entry">
      <nav className="pos-categories" aria-label="Categories">
        <TileGrid label="Categories" columns={1}>
          {view.categories.map((c, i) => (
            <Tile
              key={c.id}
              label={c.name}
              detail={CATEGORY_KEYS[i]}
              selected={c.id === categoryId}
              onPress={() => {
                setCategoryId(c.id);
              }}
            />
          ))}
        </TileGrid>
      </nav>
      <div className="pos-items">
        <TileGrid label="Items" minTileWidth={160}>
          {items.map((item) => (
            <Tile
              key={item.id}
              label={item.name}
              detail={
                item.kind === 'PIZZA'
                  ? `from ${priceRange(item).split(' – ')[0] ?? ''}`
                  : priceRange(item)
              }
              disabled={!item.available || busy}
              badge={item.available ? undefined : '86'}
              badgeTone="danger"
              badgeLabel="sold out"
              onPress={() => {
                void tapItem(item);
              }}
            />
          ))}
          {items.length === 0 && <p className="pos-muted">Nothing in this category.</p>}
        </TileGrid>
      </div>
      <Ticket
        order={order}
        lines={lines}
        busy={busy}
        sent={sent}
        onLine={(lineId) => {
          setSheet({ kind: 'line', lineId });
        }}
        onToggleComplimentary={(ruleId, declined) => {
          if (!isConfirmed(order)) return;
          void apply([{ type: 'ComplimentaryChanged', ruleId, declined }], 'change the free items');
        }}
        onNote={() => {
          setSheet({ kind: 'note' });
        }}
        onSend={() => {
          void send();
        }}
        onDone={onDone}
        onDiscard={askDiscard}
        onCancelOrder={() => {
          setSheet({ kind: 'cancel' });
        }}
      />

      {sheet?.kind === 'options' && (
        <OptionsSheet
          view={view}
          item={sheet.item}
          onAdd={(line) => {
            setSheet(null);
            void addLine(line);
          }}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {sheet?.kind === 'line' &&
        (() => {
          const lineId = sheet.lineId;
          const line = lines.find((l) => l.lineId === lineId);
          const cartLine = cartLineOf(lineId);
          if (line === undefined || cartLine === undefined) return null;
          const item = view.item(cartLine.itemId);
          return (
            <LineSheet
              line={line}
              cartLine={cartLine}
              canEdit={item?.kind === 'PIZZA' && buildPizza !== undefined}
              onQuantity={(quantity) => {
                setSheet(null);
                void apply(
                  [{ type: 'LineChanged', lineId, line: { ...cartLine, lineId, quantity } }],
                  `change ${line.name} to ${String(quantity)}`,
                );
              }}
              onEdit={() => {
                setSheet(null);
                if (item === undefined || buildPizza === undefined) return;
                void buildPizza(item, cartLine).then((edited) => {
                  if (edited !== undefined) {
                    void apply(
                      [{ type: 'LineChanged', lineId, line: { ...edited, lineId } }],
                      `change ${line.name}`,
                    );
                  }
                });
              }}
              onRemove={() => {
                setSheet(null);
                void apply(
                  [
                    {
                      type: 'LineVoided',
                      lineId,
                      reason: sent ? 'removed after sending' : 'removed before sending',
                    },
                  ],
                  `remove ${line.name}`,
                );
              }}
              onClose={() => {
                setSheet(null);
              }}
            />
          );
        })()}
      {sheet?.kind === 'confirm-discard' && (
        <Sheet
          open
          onClose={() => {
            setSheet(null);
          }}
          title="Discard this order?"
          actions={
            <>
              <Button
                variant="secondary"
                size="lg"
                onClick={() => {
                  setSheet(null);
                }}
              >
                Keep it
              </Button>
              <Button
                variant="danger"
                size="lg"
                onClick={() => {
                  setSheet(null);
                  void cancel('discarded');
                }}
              >
                Discard
              </Button>
            </>
          }
        >
          <p>
            {lines.length} line{lines.length === 1 ? '' : 's'} will be thrown away. Nothing has been
            sent to the kitchen.
          </p>
        </Sheet>
      )}
      {sheet?.kind === 'cancel' && (
        <ReasonSheet
          title={`Cancel order #${String(order.snapshot?.displayNumber ?? '—')}?`}
          commitLabel="Cancel order"
          quickReasons={CANCEL_REASONS}
          busy={busy}
          onCommit={(reason) => {
            setSheet(null);
            void cancel(reason);
          }}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {sheet?.kind === 'note' && (
        <NoteSheet
          initial={order.fulfillment.note ?? ''}
          busy={busy}
          onSave={saveNote}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
      {override !== null && (
        <OverrideSheet
          permission={override.permission}
          what={override.what}
          onApproved={(overrideId) => {
            const { retry } = override;
            setOverride(null);
            retry(overrideId);
          }}
          onClose={() => {
            setOverride(null);
          }}
        />
      )}
    </section>
  );
}
