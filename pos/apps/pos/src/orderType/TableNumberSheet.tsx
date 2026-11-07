import { useState } from 'react';
import { Button, Numpad, Sheet } from '@cassidys/ui';

export interface TableNumberSheetProps {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onSubmit: (tableNumber: string) => void;
}

/** Dine-in asks which table before the draft is created. */
export function TableNumberSheet({ open, busy, onClose, onSubmit }: TableNumberSheetProps) {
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
        enterLabel="Start dine-in order"
      />
      <div className="pos-actions">
        <Button
          onClick={() => {
            onClose();
          }}
        >
          Cancel
        </Button>
      </div>
    </Sheet>
  );
}
