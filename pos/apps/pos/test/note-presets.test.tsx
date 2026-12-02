// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { NOTE_PRESETS, NotePresets, toggleNotePhrase } from '../src/order/NotePresets';

afterEach(cleanup);

describe('toggleNotePhrase', () => {
  it('has the five owner phrases', () => {
    expect(NOTE_PRESETS).toEqual([
      'Crispy',
      'Extra sauce',
      'Pesto as sauce',
      'Pesto as topping',
      'On account',
    ]);
  });

  it('adds to an empty note and to typed text, comma separated', () => {
    expect(toggleNotePhrase('', 'Crispy', 200)).toBe('Crispy');
    expect(toggleNotePhrase('cut in squares', 'Crispy', 200)).toBe('cut in squares, Crispy');
  });

  it('takes a phrase out on the second tap, matching case-insensitively, keeping typed text', () => {
    expect(toggleNotePhrase('Crispy', 'Crispy', 200)).toBe('');
    expect(toggleNotePhrase('cut in squares, crispy, On account', 'Crispy', 200)).toBe(
      'cut in squares, On account',
    );
  });

  it('matches whole phrases only', () => {
    expect(toggleNotePhrase('Pesto as sauce', 'Pesto as topping', 200)).toBe(
      'Pesto as sauce, Pesto as topping',
    );
    expect(toggleNotePhrase('extra crispy', 'Crispy', 200)).toBe('extra crispy, Crispy');
  });

  it('never goes over the maximum length', () => {
    const long = 'x'.repeat(195);
    expect(toggleNotePhrase(long, 'Crispy', 200)).toBe(long);
  });
});

function Harness({ max }: { max?: number }) {
  const [note, setNote] = useState('');
  return (
    <>
      <NotePresets note={note} onChange={setNote} maxLength={max} />
      <output data-testid="note">{note}</output>
    </>
  );
}

describe('<NotePresets>', () => {
  it('shows five pressed-state buttons in a labelled group', () => {
    render(<Harness />);
    const group = screen.getByRole('group', { name: 'Note presets' });
    expect(group.querySelectorAll('button')).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Crispy' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('adds and removes a phrase on tap', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Extra sauce' }));
    fireEvent.click(screen.getByRole('button', { name: 'On account' }));
    expect(screen.getByTestId('note').textContent).toBe('Extra sauce, On account');
    expect(screen.getByRole('button', { name: 'On account' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Extra sauce' }));
    expect(screen.getByTestId('note').textContent).toBe('On account');
  });
});
