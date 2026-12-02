import { useState } from 'react';
import { Button, Numpad, Sheet } from '@cassidys/ui';

export interface TableNumberSheetProps {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onSubmit: (tableNumber: string) => void;
  /** The Enter key's words (the main menu starts an order; the Finish order step goes on). */
  enterLabel?: string | undefined;
  /** The table number is optional here: dine-in without one. */
  onSkip?: (() => void) | undefined;
}

/** Dine-in asks which table: before the draft on the main menu, or at Finish order. */
export function TableNumberSheet({
  open,
  busy,
  onClose,
  onSubmit,
  enterLabel = 'Start dine-in order',
  onSkip,
}: TableNumberSheetProps) {
  const [table, setTable] = useState('');
  const submit = () => {
    if (table !== '' && !busy) onSubmit(table);
  };
  return (
    <Sheet open={open} onClose={onClose} title="Table number" size="md">
      <Numpad
        label="Table number"
        displayLabel="Table"
        value={table}
        maxLength={3}
        disabled={busy}
        onChange={setTable}
        onEnter={submit}
        enterLabel={enterLabel}
      />
      <div className="pos-actions">
        <Button
          onClick={() => {
            onClose();
          }}
        >
          Cancel
        </Button>
        {onSkip && (
          <Button disabled={busy} onClick={onSkip}>
            No table number
          </Button>
        )}
      </div>
    </Sheet>
  );
}
