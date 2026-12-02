import { useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';
import { shopTimeZone } from '../shell/shopTime';
import { datetimeLocalToIso, nowAsDatetimeLocal } from './localIso';

export interface ScheduleSheetProps {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  /** ISO 8601 with the shop's offset (the hub's zone; the terminal's until it is known). */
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

  const zone = shopTimeZone();
  const typed = value === '' ? undefined : datetimeLocalToIso(value, zone);

  const submit = () => {
    const chosen = datetimeLocalToIso(value, zone);
    if (!chosen.ok) {
      setError(
        chosen.reason === 'gap'
          ? 'That time does not exist on this day: the clocks go forward.'
          : 'Pick a date and time.',
      );
      return;
    }
    setError(undefined);
    onSubmit(chosen.iso);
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
          min={nowAsDatetimeLocal(new Date(), zone)}
          step={300}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      </label>
      {typed?.ok === true && typed.repeated && (
        <p className="pos-banner pos-banner-info" role="status">
          This time comes twice on this day: the clocks go back. The first one is used.
        </p>
      )}
      {error !== undefined && (
        <p className="pos-banner pos-banner-error" role="alert">
          {error}
        </p>
      )}
    </Sheet>
  );
}
