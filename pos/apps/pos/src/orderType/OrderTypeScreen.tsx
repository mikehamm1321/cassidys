import { useEffect, useState } from 'react';
import { Button, Tile, TileGrid, useToast } from '@cassidys/ui';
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
  onCreated: (order: LocalOrder) => void;
  /** The open orders board (M3-T14). */
  onOpenBoard?: (() => void) | undefined;
  onOpenPrinting?: (() => void) | undefined;
  onOpenDrivers?: (() => void) | undefined;
  onOpenDispatch?: (() => void) | undefined;
}

/**
 * Order type: Delivery / Pickup / Dine-in / Future. A tap creates an empty
 * draft on the hub and hands it to the order screen. With the hub away the
 * draft starts on this terminal and its create call waits in the outbox
 * (M3-T13); the shell's banner says so.
 */
export function OrderTypeScreen({
  client,
  onCreated,
  onOpenBoard,
  onOpenPrinting,
  onOpenDrivers,
  onOpenDispatch,
}: OrderTypeScreenProps) {
  const toast = useToast();
  const [sheet, setSheet] = useState<'table' | 'schedule' | null>(null);
  const [busy, setBusy] = useState(false);
  const disabled = busy;

  const start = async (fulfillment: FulfillmentInput) => {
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
      onCreated(order);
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
        What kind of order?
      </h1>
      <TileGrid label="Order type" minTileWidth={200} className="pos-tiles">
        {CHOICES.map((spec) => (
          <Tile
            key={spec.id}
            size="lg"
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
      {onOpenBoard !== undefined && (
        <p className="pos-order-type-more">
          <Button variant="secondary" shortcut="F9" onClick={onOpenBoard}>
            Open orders
          </Button>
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
