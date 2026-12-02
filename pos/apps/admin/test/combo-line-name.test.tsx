import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ComboSchema, type MenuDocument } from '@cassidys/contracts';
import { CombosSection } from '../src/components/sections/CombosSection';
import { NO_ISSUES } from '../src/model/issues';
import { smallMenu } from './fixtures/menu';

/**
 * Wave 21: a combo slot may name its line on the tickets ("Single serving salad" for the
 * menu's Salad in a lunch special). One optional box; empty means the item's own name.
 */
let latest: MenuDocument | undefined;
function Harness({ initial }: { initial: MenuDocument }) {
  const [doc, setDoc] = useState(initial);
  return (
    <CombosSection
      doc={doc}
      onChange={(next) => {
        latest = next;
        setDoc(next);
      }}
      issues={NO_ISSUES}
    />
  );
}

function withCombo(): MenuDocument {
  const menu = smallMenu();
  return {
    ...menu,
    combos: [
      ComboSchema.parse({
        id: 'lunch',
        name: 'Lunch',
        priceCents: 899,
        slots: [{ id: 'side', name: 'Side', eligibleItemIds: ['breadsticks'] }],
      }),
    ],
  };
}

describe('a combo slot’s name on tickets', () => {
  it('is one optional box: typed, it is saved; emptied, it is taken off', () => {
    render(<Harness initial={withCombo()} />);
    fireEvent.click(screen.getByRole('button', { name: /Lunch/ }));
    const box = screen.getByLabelText(/Name on tickets/);
    expect((box as HTMLInputElement).value).toBe('');
    fireEvent.change(box, { target: { value: 'Single serving bread' } });
    expect(latest?.combos[0]?.slots[0]?.lineName).toBe('Single serving bread');
    fireEvent.change(box, { target: { value: '' } });
    expect(latest?.combos[0]?.slots[0]).not.toHaveProperty('lineName');
  });
});
