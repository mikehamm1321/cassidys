import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PrinterAlert, printerAlertLine } from '../src/shell/PrinterAlert';

/**
 * D-1 (interface review 2026-11; owner 2026-11-23): while a printer is down the warning was
 * three lines on every screen, all night. It is one line now; the rest is behind Details.
 */
const LONG =
  '24 print jobs waiting on disabled printers; ask a manager to check routing. Also: 22 tickets waiting to print, the oldest for 86 minutes, and the printers have stopped reporting. Check the printer and its paper; if every printer is waiting, restart the printing service.';
const FIRST = '24 print jobs waiting on disabled printers; ask a manager to check routing.';

afterEach(cleanup);

describe('the first line of a printer warning', () => {
  it('is the first thing the hub says, whole', () => {
    expect(printerAlertLine(LONG)).toBe(FIRST);
    expect(printerAlertLine('Kitchen: Out of paper or cover open')).toBe(
      'Kitchen: Out of paper or cover open',
    );
    expect(
      printerAlertLine(
        '3 tickets waiting to print, the oldest for 4 minutes. Check the printer and its paper; if every printer is waiting, restart the printing service.',
      ),
    ).toBe('3 tickets waiting to print, the oldest for 4 minutes.');
    // An order that never reached the kitchen comes first in the hub's message, and stays first.
    expect(
      printerAlertLine(
        '2 orders were accepted but not sent to the kitchen: check the order board and send them. Also: Kitchen: Offline',
      ),
    ).toBe(
      '2 orders were accepted but not sent to the kitchen: check the order board and send them.',
    );
  });
});

describe('the printer warning under the header', () => {
  it('shows one line; a manager`s Details opens the print manager', () => {
    const open = vi.fn();
    render(<PrinterAlert message={LONG} onOpenPrinting={open} />);
    const alert = screen.getByRole('alert');
    expect(alert.querySelector('.pos-printer-alert-line')?.textContent).toBe(FIRST);
    expect(screen.queryByText(/restart the printing service/, { selector: 'p' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Details/ }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('a cashier`s Details shows the rest in place, and hides it again', () => {
    render(<PrinterAlert message={LONG} />);
    const details = screen.getByRole('button', { name: /Details/ });
    expect(details.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(details);
    expect(details.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(LONG, { selector: 'p' })).toBeTruthy();
    fireEvent.click(details);
    expect(screen.queryByText(LONG, { selector: 'p' })).toBeNull();
  });

  it('nothing is lost to a screen reader: the whole message is in the alert', () => {
    render(<PrinterAlert message={LONG} />);
    expect(screen.getByRole('alert').textContent).toContain('restart the printing service');
  });

  it('a short warning with nothing more to show has no Details for a cashier', () => {
    render(<PrinterAlert message="Kitchen: Out of paper or cover open" />);
    expect(screen.getByRole('alert').textContent).toContain('Kitchen: Out of paper or cover open');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
