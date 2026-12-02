import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Button } from '../src/button/Button';
import { Sheet, type SheetProps } from '../src/sheet/Sheet';

type Partial = Omit<SheetProps, 'open' | 'onClose' | 'title' | 'children'>;

function sheet(open: boolean, onClose: () => void, extra: Partial = {}) {
  return (
    <Sheet open={open} onClose={onClose} title="Checkout" {...extra}>
      <label>
        Note <input />
      </label>
      <p>Body text</p>
    </Sheet>
  );
}

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Open
      </button>
      <Sheet
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        title="Harness"
        actions={<Button>Save</Button>}
      >
        <input aria-label="Field" />
      </Sheet>
    </>
  );
}

describe('Sheet', () => {
  it('renders nothing while closed', () => {
    render(sheet(false, () => undefined));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders a <dialog> labelled by its title, with a large close button', () => {
    render(sheet(true, () => undefined, { side: 'right', size: 'lg' }));
    const dialog = screen.getByRole('dialog', { name: 'Checkout' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.className).toContain('ui-sheet-right');
    expect(dialog.className).toContain('ui-sheet-lg');
    const close = screen.getByRole('button', { name: 'Close' });
    expect(close.className).toContain('ui-target');
    expect(screen.getByText('Body text').closest('.ui-sheet-body')).not.toBeNull();
  });

  it('moves focus inside on open', () => {
    render(sheet(true, () => undefined));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
  });

  it('honours initialFocusRef', () => {
    const ref = { current: null as HTMLElement | null };
    render(
      <Sheet open onClose={() => undefined} title="T" initialFocusRef={ref}>
        <input
          aria-label="Amount"
          ref={(el) => {
            ref.current = el;
          }}
        />
      </Sheet>,
    );
    expect(document.activeElement).toBe(screen.getByLabelText('Amount'));
  });

  it('closes on Escape and on the close button', () => {
    const onClose = vi.fn();
    render(sheet(true, onClose));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('closes on the native cancel event too', () => {
    const onClose = vi.fn();
    render(sheet(true, onClose));
    fireEvent(
      screen.getByRole('dialog'),
      new Event('cancel', { bubbles: false, cancelable: true }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('traps Tab and Shift+Tab inside the sheet', () => {
    render(sheet(true, () => undefined, { actions: <Button>Pay</Button> }));
    const dialog = screen.getByRole('dialog');
    const close = screen.getByRole('button', { name: 'Close' });
    const pay = screen.getByRole('button', { name: 'Pay' });
    pay.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(pay);
    // From the middle, Tab is left to the browser.
    const input = screen.getByLabelText('Note');
    input.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
  });

  it('closes on a backdrop tap unless dismissOnBackdrop is false', () => {
    const onClose = vi.fn();
    const { rerender } = render(sheet(true, onClose));
    fireEvent.click(screen.getByText('Body text'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(sheet(true, onClose, { dismissOnBackdrop: false }));
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('restores focus to the opener when it closes', () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('dialog')).toBeDefined();
    expect(document.activeElement).not.toBe(opener);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('renders the action bar', () => {
    render(sheet(true, () => undefined, { actions: <Button variant="primary">Pay</Button> }));
    expect(screen.getByRole('button', { name: 'Pay' }).closest('.ui-sheet-actions')).not.toBeNull();
  });
});
