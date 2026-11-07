import { useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';

export interface NoteSheetProps {
  initial: string;
  busy?: boolean | undefined;
  onSave: (note: string) => void;
  onClose: () => void;
}

/** Order-level note for the kitchen or the counter ("call on arrival", "extra napkins"). */
export function NoteSheet({ initial, busy = false, onSave, onClose }: NoteSheetProps) {
  const [note, setNote] = useState(initial);
  return (
    <Sheet
      open
      onClose={onClose}
      title="Order note"
      actions={
        <>
          <Button variant="secondary" size="lg" onClick={onClose}>
            Back
          </Button>
          <Button
            size="lg"
            loading={busy}
            disabled={busy || note.trim() === initial.trim()}
            onClick={() => {
              onSave(note.trim());
            }}
          >
            Save note
          </Button>
        </>
      }
    >
      <label className="pos-field">
        <span>Note for the kitchen or the counter</span>
        <textarea
          rows={3}
          maxLength={500}
          autoFocus
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
          }}
        />
      </label>
    </Sheet>
  );
}
