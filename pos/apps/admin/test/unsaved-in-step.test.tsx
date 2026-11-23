import { useLayoutEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UnsavedChangesProvider, useUnsavedChanges, useUnsavedWork } from '../src/state/unsaved';

/**
 * A form's unsaved line was taken away a moment after the screen said "Saved". Another
 * section pressed in that moment was asked "Leave without saving?" about work that was
 * saved: how `recipes.test.tsx` "after Save, another section asks nothing" failed in a full
 * check on a busy machine (2026-11-23, with R-84).
 */
function Form({ dirty }: { dirty: boolean }) {
  useUnsavedWork(dirty ? 'the amounts for Combo' : undefined);
  return <p>{dirty ? 'Unsaved' : 'Saved.'}</p>;
}

describe('unsaved work keeps step with the screen', () => {
  it('once the screen says Saved, leaving asks nothing, in that same paint', () => {
    const left: string[] = [];
    // Runs when the page has been drawn, before anything a later moment would do: a press
    // on another section right then.
    function Shell({ dirty }: { dirty: boolean }) {
      const unsaved = useUnsavedChanges();
      useLayoutEffect(() => {
        if (dirty) return;
        unsaved.leave('view', () => {
          left.push('left at once');
        });
      }, [dirty, unsaved]);
      return <Form dirty={dirty} />;
    }
    const { rerender } = render(
      <UnsavedChangesProvider>
        <Shell dirty />
      </UnsavedChangesProvider>,
    );
    rerender(
      <UnsavedChangesProvider>
        <Shell dirty={false} />
      </UnsavedChangesProvider>,
    );
    expect(screen.getByText('Saved.')).toBeTruthy();
    expect(left).toEqual(['left at once']);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('while it is unsaved, leaving still asks', () => {
    const left: string[] = [];
    function Shell() {
      const unsaved = useUnsavedChanges();
      useLayoutEffect(() => {
        unsaved.leave('view', () => {
          left.push('left');
        });
      }, [unsaved]);
      return <Form dirty />;
    }
    render(
      <UnsavedChangesProvider>
        <Shell />
      </UnsavedChangesProvider>,
    );
    expect(left).toEqual([]);
    expect(screen.getByRole('alertdialog').textContent).toMatch(
      /Your changes to the amounts for Combo will be lost\./,
    );
  });
});
