import { useEffect, useState } from 'react';
import { Tile, TileGrid, useToast, type StatusState } from '@cassidys/ui';
import {
  ApiError,
  createDraftOrder,
  describeError,
  type OrderSnapshot,
  type FulfillmentInput,
} from '../api';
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
  hubState: StatusState;
  onCreated: (order: OrderSnapshot) => void;
}

/**
 * Order type: Delivery / Pickup / Dine-in / Future. A tap creates an empty
 * draft on the hub and hands it to the order screen.
 *
 * Offline: with the hub `down` the tiles are disabled behind a banner. The
 * terminal outbox (M3-T13) will let drafts start locally and replay; until
 * then an order cannot begin without the hub.
 */
export function OrderTypeScreen({ hubState, onCreated }: OrderTypeScreenProps) {
  const toast = useToast();
  const [sheet, setSheet] = useState<'table' | 'schedule' | null>(null);
  const [busy, setBusy] = useState(false);
  const hubDown = hubState === 'down';
  const disabled = hubDown || busy;

  const start = async (fulfillment: FulfillmentInput) => {
    if (disabled) return;
    setBusy(true);
    try {
      const order = await createDraftOrder(fulfillment);
      setSheet(null);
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
      {hubDown && (
        <p className="pos-banner pos-banner-warning" role="alert">
          Hub unreachable — orders cannot start. Check the hub PC and the network.
        </p>
      )}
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
