import { useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';
import { datetimeLocalToIso, nowAsDatetimeLocal } from './localIso';

export interface ScheduleSheetProps {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  /** ISO 8601 with the browser's offset. */
  onSubmit: (scheduledAt: string) => void;
  /** The confirm button's words (the main menu starts an order; Finish order goes on). */
  submitLabel?: string | undefined;
}

/**
 * "Future" orders: a plain datetime-local picker for now. A touch-friendly
 * day/time grid with the shop's hours and lead times comes with M5 (Q-14).
 */
export function ScheduleSheet({
  open,
  busy,
  onClose,
  onSubmit,
  submitLabel = 'Start future order',
}: ScheduleSheetProps) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);

  const submit = () => {
    const iso = datetimeLocalToIso(value);
    if (iso === undefined) {
      setError('Pick a date and time.');
      return;
    }
    setError(undefined);
    onSubmit(iso);
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="When is it for?"
      size="md"
      actions={
        <>
          <Button
            onClick={() => {
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={submit}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <label className="pos-field">
        <span className="pos-field-label">Date and time</span>
        <input
          className="pos-input"
          type="datetime-local"
          min={nowAsDatetimeLocal()}
          step={300}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      </label>
      {error !== undefined && (
        <p className="pos-banner pos-banner-error" role="alert">
          {error}
        </p>
      )}
    </Sheet>
  );
}
