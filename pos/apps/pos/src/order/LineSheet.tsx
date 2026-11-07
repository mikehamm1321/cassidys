import type { CartLine } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { money } from './menuView';
import type { TicketLineView } from './ticketView';

export interface LineSheetProps {
  line: TicketLineView;
  cartLine: CartLine;
  canEdit: boolean;
  onQuantity: (quantity: number) => void;
  onEdit: () => void;
  onRemove: () => void;
  onClose: () => void;
}

/** Tap a ticket line: change the quantity, edit a pizza, or take it off (BLUEPRINT §13.4). */
export function LineSheet({
  line,
  cartLine,
  canEdit,
  onQuantity,
  onEdit,
  onRemove,
  onClose,
}: LineSheetProps) {
  const quantity = cartLine.quantity;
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
          {canEdit && (
            <Button variant="secondary" size="lg" onClick={onEdit}>
              Edit pizza
            </Button>
          )}
          <Button size="lg" onClick={onClose}>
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
            else onQuantity(quantity - 1);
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
            onQuantity(quantity + 1);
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
    </Sheet>
  );
}
