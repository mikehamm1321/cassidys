import type { CartLine } from '@cassidys/contracts';
import { useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';
import { MAX_NOTE_LENGTH } from '../builder/state';
import { NotePresets } from './NotePresets';
import { money } from './menuView';
import type { TicketLineView } from './ticketView';

export interface LineSheetProps {
  line: TicketLineView;
  cartLine: CartLine;
  /** A new quantity; carries the note as typed so far, so a typed note is not lost. */
  onQuantity: (quantity: number, note: string) => void;
  /** The note changed (trimmed; empty takes it off). */
  onNote: (note: string) => void;
  onRemove: () => void;
  onClose: () => void;
}

/**
 * Tap a ticket line: change the quantity, write a note for the kitchen, or take it off
 * (BLUEPRINT §13.4). Wave 17: a pizza line opens its builder instead, and a line with
 * choices its item tiles (ItemOptionsPanel); this sheet is for a line with none (a fountain
 * soda, bread sticks).
 */
export function LineSheet({
  line,
  cartLine,
  onQuantity,
  onNote,
  onRemove,
  onClose,
}: LineSheetProps) {
  const quantity = cartLine.quantity;
  const saved = cartLine.note?.trim() ?? '';
  const [note, setNote] = useState(cartLine.note ?? '');
  const typed = note.trim();
  const done = () => {
    if (typed === saved) onClose();
    else onNote(typed);
  };
  return (
    <Sheet
      open
      onClose={onClose}
      title={line.name}
      side="right"
      actions={
        <>
          <Button variant="danger" size="lg" onClick={onRemove}>
            Remove
          </Button>
          <Button size="lg" onClick={done}>
            Done
          </Button>
        </>
      }
    >
      <div className="pos-qty" role="group" aria-label="Quantity">
        <Button
          size="lg"
          variant="secondary"
          aria-label="One fewer"
          onClick={() => {
            if (quantity <= 1) onRemove();
            else onQuantity(quantity - 1, typed);
          }}
        >
          −
        </Button>
        <output className="pos-qty-value" aria-live="polite">
          {quantity}
        </output>
        <Button
          size="lg"
          variant="secondary"
          aria-label="One more"
          disabled={quantity >= 99}
          onClick={() => {
            onQuantity(quantity + 1, typed);
          }}
        >
          +
        </Button>
      </div>
      {line.priced === undefined ? (
        <p className="pos-muted">Priced by the hub when it is back.</p>
      ) : (
        <dl className="pos-facts">
          <dt>Each</dt>
          <dd>{money(line.priced.unitCents)}</dd>
          <dt>Line</dt>
          <dd>{money(line.priced.extendedCents)}</dd>
        </dl>
      )}
      {line.modifiers !== '' && <p className="pos-line-mods">{line.modifiers}</p>}
      {/* The same rule as the pizza builder's note: up to 200 characters, trimmed. */}
      <NotePresets note={note} onChange={setNote} />
      <label className="pos-field">
        <span>Note for this item</span>
        <textarea
          rows={2}
          maxLength={MAX_NOTE_LENGTH}
          value={note}
          placeholder="Extra crispy, sauce on the side…"
          onChange={(event) => {
            setNote(event.target.value.slice(0, MAX_NOTE_LENGTH));
          }}
        />
      </label>
    </Sheet>
  );
}
