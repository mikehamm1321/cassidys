import { useState } from 'react';
import type { FulfillmentInput } from '../api';
import { ScheduleSheet } from './ScheduleSheet';
import { TableNumberSheet } from './TableNumberSheet';
import { TypeChoices, type OrderTypeChoice } from './TypeChoices';

export interface QuickStartProps {
  busy: boolean;
  /** Start an order whose type is already chosen (it skips the Finish order question). */
  onStart: (fulfillment: FulfillmentInput) => void;
}

/**
 * The four order types on the main menu (F5–F8, as before). Q-67: the owner wants the type
 * asked at the end, so "Take an order" is the usual start; these stay for a cashier who
 * already knows (a delivery call, a table waiting) and for the keys staff are used to.
 */
export function QuickStart({ busy, onStart }: QuickStartProps) {
  const [sheet, setSheet] = useState<'table' | 'schedule' | null>(null);
  const choose = (choice: OrderTypeChoice) => {
    if (busy) return;
    switch (choice) {
      case 'delivery':
        // No zone yet: the hub prices delivery only once a zone is chosen (M5).
        onStart({ type: 'DELIVERY' });
        break;
      case 'pickup':
        onStart({ type: 'PICKUP' });
        break;
      case 'dineIn':
        setSheet('table');
        break;
      case 'future':
        setSheet('schedule');
        break;
    }
  };
  return (
    <>
      <TypeChoices
        disabled={busy}
        keys={sheet === null ? 'screen' : 'none'}
        label="Start as"
        onChoose={choose}
      />
      <TableNumberSheet
        open={sheet === 'table'}
        busy={busy}
        onClose={() => {
          setSheet(null);
        }}
        onSubmit={(tableNumber) => {
          setSheet(null);
          onStart({ type: 'DINE_IN', tableNumber });
        }}
      />
      <ScheduleSheet
        open={sheet === 'schedule'}
        busy={busy}
        onClose={() => {
          setSheet(null);
        }}
        onSubmit={(scheduledAt) => {
          setSheet(null);
          onStart({ type: 'PICKUP', scheduledAt });
        }}
      />
    </>
  );
}
