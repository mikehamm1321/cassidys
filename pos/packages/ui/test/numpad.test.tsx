import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Numpad, appendDigit, removeLastDigit, type NumpadProps } from '../src/numpad/Numpad';

type HarnessProps = Omit<NumpadProps, 'value' | 'onChange'> & { initial?: string };

function Harness({ initial = '', ...rest }: HarnessProps) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <Numpad {...rest} value={value} onChange={setValue} />
      <span data-testid="raw">{value}</span>
    </>
  );
}

const key = (name: string) => screen.getByRole('button', { name });
const raw = () => screen.getByTestId('raw').textContent;
const display = () => screen.getByLabelText('Value').textContent;

describe('appendDigit / removeLastDigit (pure)', () => {
  it('appends digits as strings, never numbers', () => {
    expect(appendDigit('', '7')).toBe('7');
    expect(appendDigit('12', '3')).toBe('123');
    expect(appendDigit('12', 'x')).toBe('12');
    expect(appendDigit('12', '')).toBe('12');
  });
  it('replaces a lone leading zero unless allowed', () => {
    expect(appendDigit('0', '5')).toBe('5');
    expect(appendDigit('0', '0')).toBe('0');
    expect(appendDigit('0', '5', { allowLeadingZeros: true })).toBe('05');
  });
  it('respects maxLength', () => {
    expect(appendDigit('123', '4', { maxLength: 3 })).toBe('123');
    expect(appendDigit('999999999', '1')).toBe('999999999');
  });
  it('removes the last digit', () => {
    expect(removeLastDigit('123')).toBe('12');
    expect(removeLastDigit('')).toBe('');
  });
});

describe('Numpad', () => {
  it('edits a controlled digit string with the keys', () => {
    render(<Harness />);
    expect(display()).toBe('0');
    fireEvent.click(key('1'));
    fireEvent.click(key('2'));
    fireEvent.click(key('5'));
    expect(raw()).toBe('125');
    expect(display()).toBe('125');
    fireEvent.click(key('Backspace'));
    expect(raw()).toBe('12');
    fireEvent.click(key('Clear'));
    expect(raw()).toBe('');
    expect(display()).toBe('0');
  });

  it('honours maxLength and the leading-zero rule', () => {
    render(<Harness maxLength={3} />);
    fireEvent.click(key('0'));
    fireEvent.click(key('0'));
    expect(raw()).toBe('0');
    fireEvent.click(key('4'));
    fireEvent.click(key('4'));
    fireEvent.click(key('4'));
    fireEvent.click(key('4'));
    expect(raw()).toBe('444');
  });

  it('fills from quick buttons with the caller-supplied value', () => {
    render(
      <Harness
        quick={[
          { label: '$20', value: '2000' },
          { label: '$50', value: '5000' },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '$50' }));
    expect(raw()).toBe('5000');
    expect(screen.getByRole('group', { name: 'Quick amounts' })).toBeDefined();
  });

  it('shows the caller-formatted display instead of raw digits', () => {
    render(<Harness initial="1234" display="$12.34" />);
    expect(display()).toBe('$12.34');
  });

  it('works from the keyboard and reports Enter', () => {
    const onEnter = vi.fn();
    render(<Harness onEnter={onEnter} />);
    const pad = screen.getByRole('group', { name: 'Number pad' });
    fireEvent.keyDown(pad, { key: '3' });
    fireEvent.keyDown(pad, { key: '0' });
    fireEvent.keyDown(pad, { key: 'Backspace' });
    fireEvent.keyDown(pad, { key: '9' });
    expect(raw()).toBe('39');
    fireEvent.keyDown(pad, { key: 'Enter' });
    expect(onEnter).toHaveBeenCalledWith('39');
    fireEvent.click(key('Enter'));
    expect(onEnter).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(pad, { key: 'Delete' });
    expect(raw()).toBe('');
  });

  it('has no Enter key unless onEnter is given', () => {
    render(<Harness />);
    expect(screen.queryByRole('button', { name: 'Enter' })).toBeNull();
  });

  it('does nothing while disabled', () => {
    render(<Harness initial="7" disabled />);
    fireEvent.click(key('1'));
    fireEvent.keyDown(screen.getByRole('group', { name: 'Number pad' }), { key: '1' });
    expect(raw()).toBe('7');
  });

  // The owner could not type a pairing code: the pad only heard keys while focused.
  it('with keyboardAnywhere, takes digits typed anywhere except text fields', () => {
    render(
      <>
        <input aria-label="Terminal name" />
        <button type="button">Elsewhere</button>
        <Harness keyboardAnywhere maxLength={6} allowLeadingZeros />
      </>,
    );
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    for (const k of '0427') fireEvent.keyDown(elsewhere, { key: k });
    expect(raw()).toBe('0427');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal name' }), { key: '9' });
    expect(raw()).toBe('0427');
    fireEvent.keyDown(elsewhere, { key: 'Backspace' });
    expect(raw()).toBe('042');
    // Inside the pad, its own handler counts the key once.
    fireEvent.keyDown(screen.getByRole('group', { name: 'Number pad' }), { key: '5' });
    expect(raw()).toBe('0425');
  });

  it('without keyboardAnywhere, ignores keys outside the pad', () => {
    render(
      <>
        <button type="button">Elsewhere</button>
        <Harness />
      </>,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Elsewhere' }), { key: '4' });
    expect(raw()).toBe('');
  });
});
