import { useEffect } from 'react';
import { Tile, TileGrid } from '@cassidys/ui';

export type OrderTypeChoice = 'delivery' | 'pickup' | 'dineIn' | 'future';

interface ChoiceSpec {
  id: OrderTypeChoice;
  label: string;
  detail: string;
  key: string;
}

/** One tap each (BLUEPRINT §13.2). F5–F8 for keyboard users and bump bars (§13.4). */
export const ORDER_TYPE_CHOICES: readonly ChoiceSpec[] = [
  { id: 'delivery', label: 'Delivery', detail: 'F5', key: 'F5' },
  { id: 'pickup', label: 'Pickup', detail: 'F6', key: 'F6' },
  { id: 'dineIn', label: 'Dine-in', detail: 'F7 · asks for a table', key: 'F7' },
  { id: 'future', label: 'Future', detail: 'F8 · asks for a time', key: 'F8' },
];

export interface TypeChoicesProps {
  disabled: boolean;
  onChoose: (choice: OrderTypeChoice) => void;
  /**
   * Where the keys are heard. `screen`: only while no dialog is open (the main menu).
   * `dialog`: inside the Finish order step, which is itself a dialog. `none`: no keys.
   */
  keys: 'screen' | 'dialog' | 'none';
  label?: string | undefined;
  className?: string | undefined;
}

/** Pickup, Delivery, Dine-in, Future: the same four with the same keys wherever they are asked. */
export function TypeChoices({
  disabled,
  onChoose,
  keys,
  label = 'Order type',
  className = 'pos-tiles pos-start-types',
}: TypeChoicesProps) {
  useEffect(() => {
    if (keys === 'none') return undefined;
    const onKey = (event: KeyboardEvent) => {
      const spec = ORDER_TYPE_CHOICES.find((candidate) => candidate.key === event.key);
      if (spec === undefined) return;
      const dialogOpen = document.querySelector('[role="dialog"], dialog[open]') !== null;
      // In the Finish order dialog the order screen behind has already claimed F5–F8
      // (preventDefault, so the browser does not reload): the keys are still ours.
      if (keys === 'screen' && (event.defaultPrevented || dialogOpen)) {
        event.preventDefault(); // F5 would reload the terminal.
        return;
      }
      event.preventDefault();
      if (!disabled && !event.repeat) onChoose(spec.id);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [keys, disabled, onChoose]);

  return (
    <TileGrid label={label} minTileWidth={150} className={className}>
      {ORDER_TYPE_CHOICES.map((spec) => (
        <Tile
          key={spec.id}
          label={spec.label}
          detail={spec.detail}
          aria-label={spec.label}
          disabled={disabled}
          onPress={() => {
            onChoose(spec.id);
          }}
        />
      ))}
    </TileGrid>
  );
}
