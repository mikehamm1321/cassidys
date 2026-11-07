import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CartLine,
  MenuDocument,
  MenuItem,
  OrderEditEvent,
  OrderSnapshot,
  PricedLine,
} from '@cassidys/contracts';
import { Button, Sheet, Tile, TileGrid, useToast } from '@cassidys/ui';
import {
  ApiError,
  cancelOrder,
  describeError,
  fireOrder,
  getOrder,
  reviseOrder,
  submitOrder,
} from '../api';
import { LineSheet } from './LineSheet';
import { OptionsSheet } from './OptionsSheet';
import { Ticket } from './Ticket';
import { menuView, priceRange } from './menuView';
import { newLineId } from './lineId';

/** Hook for the pizza builder (M3-T08): build or edit a pizza line; undefined = cancelled. */
export type BuildPizza = (item: MenuItem, initial?: CartLine) => Promise<CartLine | undefined>;

export interface OrderEntryScreenProps {
  order: OrderSnapshot;
  menu: MenuDocument;
  buildPizza?: BuildPizza | undefined;
  /** Every accepted change (and every reload after a conflict) arrives here. */
  onOrderChanged: (order: OrderSnapshot) => void;
  /** The order was sent to the kitchen. */
  onSent: (order: OrderSnapshot) => void;
  onDiscarded: () => void;
}

type SheetState =
  | { kind: 'options'; item: MenuItem }
  | { kind: 'line'; line: PricedLine }
  | { kind: 'confirm-discard' }
  | null;

const CATEGORY_KEYS = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'];

/**
 * The three-panel order screen (BLUEPRINT §13.3; M3-T07): categories on the
 * left, items in the middle, the live ticket on the right. Every change is an
 * event sent to the hub, which re-prices and returns the snapshot shown here;
 * the terminal never computes a total (ADR-0004).
 */
export function OrderEntryScreen({
  order,
  menu,
  buildPizza,
  onOrderChanged,
  onSent,
  onDiscarded,
}: OrderEntryScreenProps) {
  const toast = useToast();
  const view = useMemo(() => menuView(menu), [menu]);
  const [categoryId, setCategoryId] = useState<string | undefined>(view.categories[0]?.id);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [busy, setBusy] = useState(false);

  const items = categoryId === undefined ? [] : view.itemsIn(categoryId);

  /** Send events; on a stale revision reload the order so the next tap applies. */
  const apply = useCallback(
    async (events: OrderEditEvent[]): Promise<boolean> => {
      setBusy(true);
      try {
        const next = await reviseOrder(order.id, order.revision, events);
        // Clear busy before handing the new snapshot up, so the fresh ticket never renders greyed out.
        setBusy(false);
        onOrderChanged(next);
        return true;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          try {
            onOrderChanged(await getOrder(order.id));
            toast.show({
              kind: 'warning',
              title: 'This order changed on another terminal',
              message: 'The ticket was reloaded. Tap again to apply your change.',
            });
          } catch (reloadError) {
            toast.show({
              kind: 'error',
              title: 'Could not reload the order',
              message: describeError(reloadError),
            });
          }
          return false;
        }
        toast.show({
          kind: 'error',
          title: 'Could not change the order',
          message: describeError(error),
        });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [order.id, order.revision, onOrderChanged, toast],
  );

  const addLine = (line: CartLine) =>
    apply([{ type: 'LineAdded', line: { ...line, lineId: line.lineId ?? newLineId() } }]);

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
    if (busy || order.quote.lines.length === 0) return;
    setBusy(true);
    try {
      const accepted = await submitOrder(order.id, order.revision);
      // Counter orders go straight to the kitchen; scheduled ones wait for their fire time (M4-T10).
      const sent =
        accepted.fulfillment.scheduledAt === undefined
          ? await fireOrder(accepted.id, accepted.revision).catch((error: unknown) => {
              toast.show({
                kind: 'warning',
                title: 'Accepted, but not fired to the kitchen',
                message: describeError(error),
              });
              return accepted;
            })
          : accepted;
      toast.show({ kind: 'success', title: `Order #${String(sent.displayNumber ?? '—')} sent` });
      onSent(sent);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        onOrderChanged(await getOrder(order.id).catch(() => order));
      }
      toast.show({
        kind: 'error',
        title: 'Could not send the order',
        message: describeError(error),
      });
      setBusy(false);
    }
  };

  const discard = async () => {
    setBusy(true);
    try {
      await cancelOrder(order.id, order.revision, 'discarded');
      onDiscarded();
    } catch (error) {
      toast.show({
        kind: 'error',
        title: 'Could not discard the order',
        message: describeError(error),
      });
      setBusy(false);
    }
  };

  const askDiscard = () => {
    if (order.quote.lines.length === 0) void discard();
    else setSheet({ kind: 'confirm-discard' });
  };

  // F1–F8 pick categories, Ctrl+S sends, Esc discards (BLUEPRINT §13.4). Sheets own their keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (sheet !== null) return;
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
        askDiscard();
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
        busy={busy}
        onLine={(line) => {
          setSheet({ kind: 'line', line });
        }}
        onToggleComplimentary={(ruleId, declined) => {
          void apply([{ type: 'ComplimentaryChanged', ruleId, declined }]);
        }}
        onSend={() => {
          void send();
        }}
        onDiscard={askDiscard}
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
          const line = sheet.line;
          const cartLine = cartLineOf(line.lineId);
          if (cartLine === undefined) return null;
          const item = view.item(cartLine.itemId);
          return (
            <LineSheet
              priced={line}
              cartLine={cartLine}
              canEdit={item?.kind === 'PIZZA' && buildPizza !== undefined}
              onQuantity={(quantity) => {
                setSheet(null);
                void apply([
                  {
                    type: 'LineChanged',
                    lineId: line.lineId,
                    line: { ...cartLine, lineId: line.lineId, quantity },
                  },
                ]);
              }}
              onEdit={() => {
                setSheet(null);
                if (item === undefined || buildPizza === undefined) return;
                void buildPizza(item, cartLine).then((edited) => {
                  if (edited !== undefined) {
                    void apply([
                      {
                        type: 'LineChanged',
                        lineId: line.lineId,
                        line: { ...edited, lineId: line.lineId },
                      },
                    ]);
                  }
                });
              }}
              onRemove={() => {
                setSheet(null);
                void apply([
                  { type: 'LineVoided', lineId: line.lineId, reason: 'removed before sending' },
                ]);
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
                  void discard();
                }}
              >
                Discard
              </Button>
            </>
          }
        >
          <p>
            {order.quote.lines.length} line{order.quote.lines.length === 1 ? '' : 's'} will be
            thrown away. Nothing has been sent to the kitchen.
          </p>
        </Sheet>
      )}
    </section>
  );
}
