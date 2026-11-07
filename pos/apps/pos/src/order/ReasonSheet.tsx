import { useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';

export interface ReasonSheetProps {
  title: string;
  /** The button that commits, e.g. "Cancel order". */
  commitLabel: string;
  quickReasons: readonly string[];
  busy?: boolean | undefined;
  onCommit: (reason: string) => void;
  onClose: () => void;
}

/** Pick or type the reason an action is recorded with (cancellations, voids after sending). */
export function ReasonSheet({
  title,
  commitLabel,
  quickReasons,
  busy = false,
  onCommit,
  onClose,
}: ReasonSheetProps) {
  const [reason, setReason] = useState('');
  const trimmed = reason.trim();
  return (
    <Sheet
      open
      onClose={onClose}
      title={title}
      actions={
        <>
          <Button variant="secondary" size="lg" onClick={onClose}>
            Keep it
          </Button>
          <Button
            variant="danger"
            size="lg"
            disabled={trimmed === '' || busy}
            loading={busy}
            onClick={() => {
              onCommit(trimmed);
            }}
          >
            {commitLabel}
          </Button>
        </>
      }
    >
      <div className="pos-chips" role="group" aria-label="Reason">
        {quickReasons.map((q) => (
          <button
            key={q}
            type="button"
            className="pos-chip ui-target"
            aria-pressed={reason === q}
            onClick={() => {
              setReason(q);
            }}
          >
            {q}
          </button>
        ))}
      </div>
      <label className="pos-field">
        <span>Reason</span>
        <textarea
          rows={2}
          maxLength={200}
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
          }}
        />
      </label>
    </Sheet>
  );
}
