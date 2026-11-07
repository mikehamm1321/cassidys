import type { CartLine, PricedLine } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { money } from './menuView';

export interface LineSheetProps {
  priced: PricedLine;
  cartLine: CartLine;
  canEdit: boolean;
  onQuantity: (quantity: number) => void;
  onEdit: () => void;
  onRemove: () => void;
  onClose: () => void;
}

/** Tap a ticket line: change the quantity, edit a pizza, or take it off (BLUEPRINT §13.4). */
export function LineSheet({
  priced,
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
      title={`${priced.variantName} ${priced.itemName}`}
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
      <dl className="pos-facts">
        <dt>Each</dt>
        <dd>{money(priced.unitCents)}</dd>
        <dt>Line</dt>
        <dd>{money(priced.extendedCents)}</dd>
      </dl>
      {priced.kitchen.modifiers.length > 0 && (
        <ul className="pos-line-mods">
          {priced.kitchen.modifiers.map((m, i) => (
            <li key={`${m.label}-${String(i)}`}>
              {m.action === 'REMOVE' ? 'NO ' : ''}
              {m.label}
              {m.portion !== 'WHOLE' ? ` (${m.portion.toLowerCase()})` : ''}
            </li>
          ))}
        </ul>
      )}
    </Sheet>
  );
}
