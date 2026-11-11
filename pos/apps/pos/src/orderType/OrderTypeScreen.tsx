import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { MenuDocument } from '@cassidys/contracts';
import { Button, Tile, TileGrid, useToast } from '@cassidys/ui';
import { menuView } from '../order/menuView';
import { pictureFor } from '../icons/FoodPictures';
import { ApiError, describeError, type FulfillmentInput } from '../api';
import type { LocalOrder } from '../outbox/types';
import type { OrderClient } from '../sync/orderClient';
import { ScheduleSheet } from './ScheduleSheet';
import { TableNumberSheet } from './TableNumberSheet';

type Choice = 'delivery' | 'pickup' | 'dineIn' | 'future';

interface ChoiceSpec {
  id: Choice;
  label: string;
  detail: string;
  key: string;
}

/** One tap each (BLUEPRINT §13.2). F5–F8 for keyboard users and bump bars (§13.4). */
const CHOICES: readonly ChoiceSpec[] = [
  { id: 'delivery', label: 'Delivery', detail: 'F5', key: 'F5' },
  { id: 'pickup', label: 'Pickup', detail: 'F6', key: 'F6' },
  { id: 'dineIn', label: 'Dine-in', detail: 'F7 · asks for a table', key: 'F7' },
  { id: 'future', label: 'Future', detail: 'F8 · asks for a time', key: 'F8' },
];

export interface OrderTypeScreenProps {
  client: OrderClient;
  /** The order was started; `categoryId` is the menu group to open it on (SP-1 style). */
  onCreated: (order: LocalOrder, categoryId?: string) => void;
  /** The published menu: its groups are the big tiles that start a pickup order. */
  menu?: MenuDocument | undefined;
  /** As the order screen: one Pizza group for all pizza categories (SP-1). */
  onePizzaGroup?: boolean | undefined;
  /** The open orders board (M3-T14). */
  onOpenBoard?: (() => void) | undefined;
  onOpenPrinting?: (() => void) | undefined;
  onOpenDrivers?: (() => void) | undefined;
  onOpenDispatch?: (() => void) | undefined;
  /** The register's "No sale" button, on terminals that have a cash drawer (M6-T11). */
  register?: ReactNode;
}

/**
 * The start screen (POS_LAYOUT.md, as SP-1): the menu groups as big tiles. A tap starts
 * a pickup order already open on that group; the ticket switches it to delivery in one
 * tap. Delivery / Pickup / Dine-in / Future stay below (F5–F8), with the front-desk
 * tools. A start creates an empty draft on the hub; with the hub away the draft starts on
 * this terminal and its create call waits in the outbox (M3-T13).
 */
export function OrderTypeScreen({
  client,
  onCreated,
  menu,
  onePizzaGroup = false,
  onOpenBoard,
  onOpenPrinting,
  onOpenDrivers,
  onOpenDispatch,
  register,
}: OrderTypeScreenProps) {
  const toast = useToast();
  const [sheet, setSheet] = useState<'table' | 'schedule' | null>(null);
  const [busy, setBusy] = useState(false);
  const disabled = busy;
  const groups = useMemo(
    () => (menu === undefined ? [] : menuView(menu, { onePizzaGroup }).categories),
    [menu, onePizzaGroup],
  );

  const start = async (fulfillment: FulfillmentInput, categoryId?: string) => {
    if (disabled) return;
    setBusy(true);
    try {
      const order = await client.start(fulfillment);
      setSheet(null);
      if (order.queued > 0) {
        toast.show({
          kind: 'warning',
          title: 'Hub not answering',
          message: 'This order is saved on the terminal and sent when the hub is back.',
          id: 'pos-hub-away',
        });
      }
      onCreated(order, categoryId);
    } catch (error) {
      // A 401 already sent the shell back to the PIN screen; anything else is shown and we stay.
      if (!(error instanceof ApiError && error.status === 401)) {
        toast.show({
          kind: 'error',
          title: 'Could not start the order',
          message: describeError(error),
          id: 'pos-order-start',
        });
      }
      setBusy(false);
    }
  };

  const choose = (choice: Choice) => {
    if (disabled) return;
    switch (choice) {
      case 'delivery':
        // No zone yet: the hub prices delivery only once a zone is chosen (M5).
        void start({ type: 'DELIVERY' });
        break;
      case 'pickup':
        void start({ type: 'PICKUP' });
        break;
      case 'dineIn':
        setSheet('table');
        break;
      case 'future':
        setSheet('schedule');
        break;
    }
  };

  useEffect(() => {
    if (sheet !== null) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[role="dialog"], dialog[open]')) {
        if (
          event.key === 'F3' ||
          event.key === 'F4' ||
          event.key === 'F10' ||
          CHOICES.some((choice) => choice.key === event.key)
        )
          event.preventDefault();
        return;
      }
      if (event.key === 'F4' && onOpenDrivers && !disabled) {
        event.preventDefault();
        onOpenDrivers();
        return;
      }
      if (event.key === 'F3' && onOpenDispatch && !disabled) {
        event.preventDefault();
        onOpenDispatch();
        return;
      }
      if (event.key === 'F10' && onOpenPrinting && !disabled) {
        event.preventDefault();
        onOpenPrinting();
        return;
      }
      const spec = CHOICES.find((candidate) => candidate.key === event.key);
      if (spec === undefined) return;
      event.preventDefault(); // F5 would reload the terminal.
      choose(spec.id);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  });

  return (
    <section className="pos-screen pos-order-type" aria-labelledby="pos-order-type-title">
      <h1 id="pos-order-type-title" className="pos-title">
        Start a new order
      </h1>
      {groups.length > 0 && (
        <TileGrid label="Menu" minTileWidth={115} className="pos-tiles pos-start-groups">
          {groups.map((group) => (
            <Tile
              key={group.id}
              size="lg"
              label={group.name}
              icon={pictureFor(group.name, 'group')}
              detail="Pickup"
              aria-label={`Start a pickup order: ${group.name}`}
              disabled={disabled}
              onPress={() => {
                void start({ type: 'PICKUP' }, group.id);
              }}
            />
          ))}
        </TileGrid>
      )}
      <TileGrid label="Order type" minTileWidth={150} className="pos-tiles pos-start-types">
        {CHOICES.map((spec) => (
          <Tile
            key={spec.id}
            label={spec.label}
            detail={spec.detail}
            aria-label={spec.label}
            disabled={disabled}
            onPress={() => {
              choose(spec.id);
            }}
          />
        ))}
      </TileGrid>
      {(onOpenBoard !== undefined || register != null) && (
        <p className="pos-order-type-more">
          {onOpenBoard !== undefined && (
            <Button variant="secondary" shortcut="F9" onClick={onOpenBoard}>
              Open orders
            </Button>
          )}
          {register}
        </p>
      )}
      {onOpenPrinting && (
        <Button variant="secondary" shortcut="F10" disabled={disabled} onClick={onOpenPrinting}>
          Print manager
        </Button>
      )}
      {onOpenDrivers && (
        <Button variant="secondary" shortcut="F4" disabled={disabled} onClick={onOpenDrivers}>
          Driver shifts
        </Button>
      )}
      {onOpenDispatch && (
        <Button variant="secondary" shortcut="F3" disabled={disabled} onClick={onOpenDispatch}>
          Dispatch
        </Button>
      )}
      <TableNumberSheet
        open={sheet === 'table'}
        busy={busy}
        onClose={() => {
          setSheet(null);
        }}
        onSubmit={(tableNumber) => {
          void start({ type: 'DINE_IN', tableNumber });
        }}
      />
      <ScheduleSheet
        open={sheet === 'schedule'}
        busy={busy}
        onClose={() => {
          setSheet(null);
        }}
        onSubmit={(scheduledAt) => {
          void start({ type: 'PICKUP', scheduledAt });
        }}
      />
    </section>
  );
}
