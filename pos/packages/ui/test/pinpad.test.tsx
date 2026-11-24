import { describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { PinPad } from '../src/pinpad/PinPad';

const key = (name: string) => screen.getByRole('button', { name });
const press = (...digits: string[]) => {
  for (const digit of digits) fireEvent.click(key(digit));
};
const entered = () => screen.getByRole('status').textContent;

describe('PinPad', () => {
  it('renders 0–9, Clear, Backspace and a disabled submit until minLength', () => {
    render(<PinPad onSubmit={() => undefined} />);
    for (const d of '0123456789') expect(key(d)).toBeDefined();
    expect(key('Clear')).toBeDefined();
    expect(key('Backspace')).toBeDefined();
    expect(key('Enter')).toHaveProperty('disabled', true);
    expect(entered()).toBe('0 of 6 digits entered');
  });

  it('masks digits as dots and submits the pin, then clears', () => {
    const onSubmit = vi.fn();
    const { container } = render(<PinPad onSubmit={onSubmit} />);
    press('1', '2', '3');
    expect(entered()).toBe('3 of 6 digits entered');
    expect(key('Enter')).toHaveProperty('disabled', true);
    press('4');
    expect(key('Enter')).toHaveProperty('disabled', false);
    expect(container.querySelectorAll('.ui-pinpad-dot-filled')).toHaveLength(4);
    expect(screen.queryByText('1234')).toBeNull();
    fireEvent.click(key('Enter'));
    expect(onSubmit).toHaveBeenCalledWith('1234');
    expect(entered()).toBe('0 of 6 digits entered');
  });

  it('caps at maxLength and supports backspace and clear', () => {
    render(<PinPad onSubmit={() => undefined} maxLength={5} />);
    press('1', '2', '3', '4', '5', '6');
    expect(entered()).toBe('5 of 5 digits entered');
    fireEvent.click(key('Backspace'));
    expect(entered()).toBe('4 of 5 digits entered');
    fireEvent.click(key('Clear'));
    expect(entered()).toBe('0 of 5 digits entered');
  });

  it('accepts keyboard digits, Backspace and Enter', () => {
    const onSubmit = vi.fn();
    render(<PinPad onSubmit={onSubmit} />);
    const pad = screen.getByRole('group', { name: 'Enter PIN' });
    for (const d of ['9', '8', '7', '6', '5']) fireEvent.keyDown(pad, { key: d });
    fireEvent.keyDown(pad, { key: 'Backspace' });
    expect(entered()).toBe('4 of 6 digits entered');
    fireEvent.keyDown(pad, { key: 'a' });
    expect(entered()).toBe('4 of 6 digits entered');
    fireEvent.keyDown(pad, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('9876');
  });

  it('does not submit below minLength from the keyboard', () => {
    const onSubmit = vi.fn();
    render(<PinPad onSubmit={onSubmit} />);
    const pad = screen.getByRole('group', { name: 'Enter PIN' });
    fireEvent.keyDown(pad, { key: '1' });
    fireEvent.keyDown(pad, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clears the entry in the same paint the error appears in, so the next digit is never eaten', () => {
    // The entry used to be cleared a moment after the error showed. A digit pressed in that
    // moment was wiped with the old ones, the PIN came up one short and Approve did nothing:
    // how "edits a sent order" in the terminal's tests hung on a busy machine (R-84).
    const seen: (string | null)[] = [];
    function Probe({ error }: { error: string | null }) {
      // Runs when the error is on the page, before anything a later moment would do.
      useLayoutEffect(() => {
        if (error !== null) seen.push(entered());
      }, [error]);
      return <PinPad onSubmit={() => undefined} error={error} clearOnSubmit={false} />;
    }
    const { rerender } = render(<Probe error={null} />);
    press('1', '2');
    rerender(<Probe error="Wrong PIN. Try again." />);
    expect(seen).toEqual(['0 of 6 digits entered']);
    // A second wrong PIN, same message: the entry is cleared again.
    rerender(<Probe error={null} />);
    press('3');
    rerender(<Probe error="Wrong PIN. Try again." />);
    expect(seen).toEqual(['0 of 6 digits entered', '0 of 6 digits entered']);
    // Typed after the error: kept.
    press('9', '9', '9', '9');
    expect(entered()).toBe('4 of 6 digits entered');
  });

  it('shows the error as an alert and clears the entry', () => {
    const { rerender } = render(
      <PinPad onSubmit={() => undefined} error={null} clearOnSubmit={false} />,
    );
    press('1', '2', '3', '4');
    expect(entered()).toBe('4 of 6 digits entered');
    rerender(
      <PinPad onSubmit={() => undefined} error="Wrong PIN. Try again." clearOnSubmit={false} />,
    );
    expect(screen.getByRole('alert').textContent).toBe('Wrong PIN. Try again.');
    expect(entered()).toBe('0 of 6 digits entered');
  });

  it('ignores input while disabled', () => {
    render(<PinPad onSubmit={() => undefined} disabled />);
    const pad = screen.getByRole('group', { name: 'Enter PIN' });
    fireEvent.keyDown(pad, { key: '1' });
    expect(key('1')).toHaveProperty('disabled', true);
    expect(entered()).toBe('0 of 6 digits entered');
  });

  it('focuses itself on mount when autoFocus is set', () => {
    render(<PinPad onSubmit={() => undefined} autoFocus />);
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Enter PIN' }));
  });

  // Found by hand: tapping a name on the sign-in screen moved focus off the pad, and a
  // keyboard PIN then went nowhere.
  it('with keyboardAnywhere, takes keyboard digits wherever focus is (not in text fields)', () => {
    const onSubmit = vi.fn();
    render(
      <>
        <button type="button">Cashier</button>
        <input aria-label="Search" />
        <PinPad onSubmit={onSubmit} keyboardAnywhere />
      </>,
    );
    const name = screen.getByRole('button', { name: 'Cashier' });
    name.focus();
    for (const k of '2345') fireEvent.keyDown(name, { key: k });
    expect(entered()).toBe('4 of 6 digits entered');
    // A text field keeps its own typing.
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search' }), { key: '9' });
    expect(entered()).toBe('4 of 6 digits entered');
    // Keys inside the pad count once, not twice.
    fireEvent.keyDown(key('5'), { key: '6' });
    expect(entered()).toBe('5 of 6 digits entered');
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('23456');
  });

  it('without keyboardAnywhere, ignores keys outside the pad', () => {
    render(
      <>
        <button type="button">Cashier</button>
        <PinPad onSubmit={() => undefined} />
      </>,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cashier' }), { key: '2' });
    expect(entered()).toBe('0 of 6 digits entered');
  });
});
