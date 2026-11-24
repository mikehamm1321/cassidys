import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PrintManagerSnapshot } from '@cassidys/contracts';
import { PrintManager } from '../src/printing/PrintManager';
import { getPrintManager, printAction } from '../src/api/printing';
import { ApiError } from '../src/api';
import { getRegister, setRegisterDrawer } from '../src/api/register';
vi.mock('../src/api/printing', () => ({ getPrintManager: vi.fn(), printAction: vi.fn() }));
vi.mock('../src/api/register', () => ({ getRegister: vi.fn(), setRegisterDrawer: vi.fn() }));
const data: PrintManagerSnapshot = {
  printers: [
    {
      id: 'printer',
      name: 'Kitchen',
      profile: 'escpos',
      transport: 'TCP',
      enabled: true,
      health: 'UNOBSERVED',
    },
  ],
  jobs: ['UNKNOWN', 'FAILED', 'SENDING', 'SENT', 'QUEUED'].map((status, i) => ({
    id: `job-${i}`,
    printerId: 'printer',
    status: status as PrintManagerSnapshot['jobs'][number]['status'],
    attempts: 2,
    lastError: status === 'UNKNOWN' ? 'WRITE_TIMEOUT' : null,
    createdAt: '2026-11-07T18:00:00Z',
    reprintOf: null,
    backupPrinterId: 'backup',
    checked: null,
  })),
};
beforeEach(() => {
  sessionStorage.clear();
  vi.mocked(getPrintManager).mockResolvedValue(structuredClone(data));
  vi.mocked(printAction).mockResolvedValue({ jobId: 'result' });
  vi.mocked(getRegister).mockResolvedValue({ drawer: null });
});
afterEach(() => {
  vi.clearAllMocks();
});
const mount = () => render(<PrintManager employeeId="manager" onBack={vi.fn()} />);
describe('print manager', () => {
  it('shows observed paper faults and the observation time', async () => {
    const fault = structuredClone(data);
    const printer = fault.printers[0];
    if (!printer) throw new Error('Missing test printer');
    printer.health = 'PAPER_OUT';
    printer.checkedAt = '2026-11-07T18:00:00Z';
    vi.mocked(getPrintManager).mockResolvedValue(fault);
    mount();
    expect(await screen.findByText('Out of paper or cover open')).toBeTruthy();
    expect(screen.getByText(/Last checked:/)).toBeTruthy();
  });
  it('shows honest status and only legal actions', async () => {
    mount();
    await screen.findByText('Kitchen');
    expect(screen.getByText(/Physical status has not been observed/)).toBeTruthy();
    const unknown = within(screen.getByRole('article', { name: 'Print job job-0' }));
    expect(unknown.getByText(/Check the paper/)).toBeTruthy();
    expect(unknown.queryByRole('button', { name: 'Retry job' })).toBeNull();
    expect(unknown.getByRole('button', { name: 'Reprint with reason' })).toBeTruthy();
    expect(
      within(screen.getByRole('article', { name: 'Print job job-2' })).queryByRole('button'),
    ).toBeNull();
    expect(
      within(screen.getByRole('article', { name: 'Print job job-4' })).getByRole('button', {
        name: 'Use backup',
      }),
    ).toBeTruthy();
  });
  it('lets a manager record the paper check of an uncertain or failed job (M10-T09)', async () => {
    mount();
    await screen.findByText('Kitchen');
    const unknown = within(screen.getByRole('article', { name: 'Print job job-0' }));
    const failed = within(screen.getByRole('article', { name: 'Print job job-1' }));
    expect(unknown.getByRole('button', { name: 'It printed' })).toBeTruthy();
    expect(unknown.getByRole('button', { name: 'Not needed' })).toBeTruthy();
    // A failed job never reached the printer: it cannot have printed.
    expect(failed.queryByRole('button', { name: 'It printed' })).toBeNull();
    expect(failed.getByRole('button', { name: 'Not needed' })).toBeTruthy();
    for (const other of ['job-2', 'job-3', 'job-4'])
      expect(
        within(screen.getByRole('article', { name: `Print job ${other}` })).queryByRole('button', {
          name: 'Not needed',
        }),
      ).toBeNull();
    fireEvent.click(unknown.getByRole('button', { name: 'It printed' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Ticket on the rail' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm it printed' }));
    await waitFor(() => {
      expect(printAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'printed',
          targetId: 'job-0',
          reason: 'Ticket on the rail',
        }),
      );
    });
  });
  it('shows a checked job as checked, with no further check', async () => {
    const checked = structuredClone(data);
    const job = checked.jobs[0];
    if (!job) throw new Error('Missing test job');
    job.checked = { outcome: 'PRINTED', at: '2026-11-07T18:05:00Z' };
    vi.mocked(getPrintManager).mockResolvedValue(checked);
    mount();
    const card = within(await screen.findByRole('article', { name: 'Print job job-0' }));
    expect(card.getByText(/Checked: it printed/)).toBeTruthy();
    expect(card.queryByRole('button', { name: 'It printed' })).toBeNull();
    expect(card.queryByText(/Check the paper/)).toBeNull();
  });
  it('requires a reason and sends a named test print action', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Test print' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(
      dialog.getByRole('button', { name: 'Confirm test print' }).hasAttribute('disabled'),
    ).toBe(true);
    fireEvent.change(dialog.getByLabelText('Reason'), { target: { value: 'Bench test' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm test print' }));
    await screen.findByText(/Request recorded/);
    expect(printAction).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: 'printer',
        action: 'test',
        reason: 'Bench test',
      }),
    );
  });
  it('preserves a lost-response action across remount and retries with the original key', async () => {
    vi.mocked(printAction).mockRejectedValueOnce(
      new ApiError(0, 'NETWORK', 'Cannot reach the hub'),
    );
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Test print' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Cable fixed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm test print' }));
    await screen.findByText(/Request outcome is unknown/);
    const first = vi.mocked(printAction).mock.calls[0]?.[0];
    expect(first).toBeDefined();
    expect(typeof first?.key).toBe('string');
    view.unmount();
    mount();
    expect(await screen.findByDisplayValue('Cable fixed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check same request' }));
    await waitFor(() => {
      expect(printAction).toHaveBeenCalledTimes(2);
    });
    expect(vi.mocked(printAction).mock.calls[1]?.[0]).toEqual(first);
    await waitFor(() => {
      expect(sessionStorage.getItem('cassidys.pos.printAction.manager')).toBeNull();
    });
  });
  it('explains an unreachable hub and offers refresh without printing', async () => {
    vi.mocked(getPrintManager).mockRejectedValueOnce(new Error('Hub unavailable'));
    mount();
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Test print' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Kitchen');
    expect(printAction).not.toHaveBeenCalled();
  });
  it('shows empty setup without inventing a printer or ready status', async () => {
    vi.mocked(getPrintManager).mockResolvedValue({ printers: [], jobs: [] });
    mount();
    expect(await screen.findByText(/No printers configured/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Test print' })).toBeNull();
  });
  it('retains a previously sent request when the session expires', async () => {
    vi.mocked(printAction).mockRejectedValueOnce(
      new ApiError(401, 'UNAUTHENTICATED', 'Sign in again'),
    );
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Test print' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Session recovery' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm test print' }));
    await screen.findByText(/Request outcome is unknown/);
    expect(sessionStorage.getItem('cassidys.pos.printAction.manager')).toContain(
      'Session recovery',
    );
  });
  it('disables a printer and ends a rejected action without retaining a phantom pending request', async () => {
    vi.mocked(printAction).mockRejectedValueOnce(
      new ApiError(409, 'PRINT_CONFLICT', 'Printer is disabled'),
    );
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Test print' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Check status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm test print' }));
    await screen.findByText('Printer is disabled');
    expect(sessionStorage.getItem('cassidys.pos.printAction.manager')).toBeNull();
    expect(screen.getByRole('button', { name: 'Test print' }).hasAttribute('disabled')).toBe(true);
  });

  describe('the cash drawer of this terminal (M6-T11)', () => {
    const onKitchen = {
      drawer: { printerId: 'printer', printerName: 'Kitchen', usable: true },
    };
    it('a manager says which printer the drawer hangs on, and can take it off again', async () => {
      vi.mocked(setRegisterDrawer).mockResolvedValueOnce(onKitchen);
      mount();
      fireEvent.click(
        await screen.findByRole('button', { name: "Set as this terminal's cash drawer" }),
      );
      expect(await screen.findByText(/cash drawer opens through this printer/)).toBeTruthy();
      expect(vi.mocked(setRegisterDrawer)).toHaveBeenCalledWith('printer');
      expect(screen.getByRole('status').textContent).toMatch(/opens through Kitchen.*No sale/);
      vi.mocked(setRegisterDrawer).mockResolvedValueOnce({ drawer: null });
      fireEvent.click(screen.getByRole('button', { name: "Remove this terminal's cash drawer" }));
      await screen.findByRole('button', { name: "Set as this terminal's cash drawer" });
      expect(vi.mocked(setRegisterDrawer)).toHaveBeenLastCalledWith(null);
    });
    it('set on a printer that cannot open it: does not say to press a No sale that is not there', async () => {
      // Walked on 2026-11-23: the drawer set on a turned-off printer said "Press No sale on
      // the start screen to try it" while the start screen showed no such button.
      vi.mocked(setRegisterDrawer).mockResolvedValueOnce({
        drawer: { printerId: 'printer', printerName: 'Kitchen', usable: false },
      });
      mount();
      fireEvent.click(
        await screen.findByRole('button', { name: "Set as this terminal's cash drawer" }),
      );
      await screen.findByText(/cash drawer opens through this printer/);
      const said = screen.getByRole('status').textContent;
      expect(said).toMatch(/opens through Kitchen/);
      expect(said).toMatch(/No sale stays hidden until it can/);
      expect(said).not.toMatch(/Press No sale/);
    });
    it('shows where the drawer already is', async () => {
      vi.mocked(getRegister).mockResolvedValue(onKitchen);
      mount();
      expect(await screen.findByText(/cash drawer opens through this printer/)).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: "Set as this terminal's cash drawer" }),
      ).toBeNull();
    });
    it('says so when the setting could not be changed, and printing still works', async () => {
      vi.mocked(setRegisterDrawer).mockRejectedValueOnce(
        new ApiError(403, 'PERMISSION_DENIED', 'Not allowed'),
      );
      mount();
      fireEvent.click(
        await screen.findByRole('button', { name: "Set as this terminal's cash drawer" }),
      );
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /cash drawer setting was not changed/,
      );
      expect(screen.getByRole('button', { name: 'Test print' }).hasAttribute('disabled')).toBe(
        false,
      );
    });
    it('without an answer about the register, shows no drawer buttons', async () => {
      vi.mocked(getRegister).mockRejectedValue(new TypeError('Failed to fetch'));
      mount();
      await screen.findByRole('button', { name: 'Test print' });
      expect(screen.queryByRole('button', { name: /cash drawer/i })).toBeNull();
    });
  });
});
