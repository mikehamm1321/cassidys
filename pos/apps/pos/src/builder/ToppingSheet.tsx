import type { MenuModifier, ModifierAction, Portion } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { ACTION_LABELS, portionLabel, type ToppingSelection } from './state';

export interface ToppingSheetProps {
  modifier: MenuModifier | null;
  selection: ToppingSelection | undefined;
  isIncluded: boolean;
  /** Whole pizza, not split, halves allowed: offer Whole / Left / Right too. */
  portions: readonly Portion[];
  onSet: (action: ModifierAction | null, portion?: Portion) => void;
  onClose: () => void;
}

const ACTIONS: readonly ModifierAction[] = ['ADD', 'LIGHT', 'EXTRA', 'DOUBLE', 'ON_SIDE'];

/** Long-press menu for one topping: Light / Extra / Double / On the side / Remove (BLUEPRINT §13.4). */
export function ToppingSheet({
  modifier,
  selection,
  isIncluded,
  portions,
  onSet,
  onClose,
}: ToppingSheetProps) {
  if (modifier === null) {
    return null;
  }
  const actions = ACTIONS.filter((a) => modifier.allowsExtra || (a !== 'EXTRA' && a !== 'DOUBLE'));
  const current = selection?.action;
  const state =
    selection === undefined
      ? isIncluded
        ? 'Included in this pizza'
        : 'Not on this pizza'
      : `${ACTION_LABELS[selection.action]}${selection.portion === 'WHOLE' ? '' : `, ${portionLabel(selection.portion).toLowerCase()}`}`;
  return (
    <Sheet open onClose={onClose} title={modifier.name}>
      <p className="pb-sheet-state">{state}</p>
      <div className="pb-sheet-grid" role="group" aria-label="Amount">
        {isIncluded && (
          <Button
            variant={selection === undefined ? 'primary' : 'secondary'}
            onClick={() => {
              onSet(null);
              onClose();
            }}
          >
            Included
          </Button>
        )}
        {actions.map((action) =>
          action === 'ADD' && isIncluded ? null : (
            <Button
              key={action}
              variant={current === action ? 'primary' : 'secondary'}
              onClick={() => {
                onSet(action);
                onClose();
              }}
            >
              {ACTION_LABELS[action]}
            </Button>
          ),
        )}
        <Button
          variant={isIncluded && current === 'REMOVE' ? 'danger' : 'secondary'}
          onClick={() => {
            onSet(isIncluded ? 'REMOVE' : null);
            onClose();
          }}
        >
          {isIncluded ? 'Remove (no)' : 'Take off'}
        </Button>
      </div>
      {portions.length > 0 && (
        <>
          <span className="pb-group-label">Where</span>
          <div className="pb-sheet-grid" role="group" aria-label="Where">
            {portions.map((portion) => (
              <Button
                key={portion}
                variant={(selection?.portion ?? 'WHOLE') === portion ? 'primary' : 'secondary'}
                onClick={() => {
                  onSet(current === undefined || current === 'REMOVE' ? 'ADD' : current, portion);
                  onClose();
                }}
              >
                {portionLabel(portion)}
              </Button>
            ))}
          </div>
        </>
      )}
    </Sheet>
  );
}
