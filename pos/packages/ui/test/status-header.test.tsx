import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { StatusHeader, StatusLight, type StatusLightProps } from '../src/status/StatusHeader';

const lights: StatusLightProps[] = [
  { id: 'hub', label: 'Hub', state: 'ok' },
  { id: 'internet', label: 'Internet', state: 'down', detail: 'Since 6:12 pm' },
  { id: 'printer', label: 'Printer', state: 'degraded', queued: 3 },
  { id: 'reader', label: 'Reader', state: 'unknown' },
];

describe('StatusHeader', () => {
  it('shows the location, employee and a labelled status group', () => {
    render(<StatusHeader locationName="Cassidy's Pizza" employeeName="Dana" lights={lights} />);
    expect(screen.getByText("Cassidy's Pizza")).toBeDefined();
    expect(screen.getByText('Dana')).toBeDefined();
    const group = screen.getByRole('group', { name: 'System status' });
    expect(group.querySelectorAll('.ui-light')).toHaveLength(4);
  });

  it('shows the brand mark first when given one, and nothing in its place otherwise', () => {
    const { container, rerender } = render(
      <StatusHeader
        logo={<img src="logo.svg" alt="Cassidy's Pizza logo" />}
        locationName="Main"
        lights={[]}
      />,
    );
    const header = container.querySelector('.ui-status-header');
    expect(header?.firstElementChild?.className).toBe('ui-status-logo');
    expect(screen.getByRole('img', { name: "Cassidy's Pizza logo" })).toBeDefined();
    rerender(<StatusHeader locationName="Main" lights={[]} />);
    expect(container.querySelector('.ui-status-logo')).toBeNull();
  });

  it('says "Not signed in" without an employee', () => {
    render(<StatusHeader locationName="Main" lights={[]} />);
    expect(screen.getByText('Not signed in')).toBeDefined();
  });

  it('describes each light in words (state, queue, detail), not just colour', () => {
    render(<StatusHeader locationName="Main" lights={lights} />);
    expect(screen.getByText('Hub: OK')).toBeDefined();
    expect(screen.getByText('Internet: Down, Since 6:12 pm')).toBeDefined();
    expect(screen.getByText('Printer: Degraded, 3 queued')).toBeDefined();
    expect(screen.getByText('Reader: Unknown')).toBeDefined();
    const printer = screen.getByText('Printer: Degraded, 3 queued').closest('.ui-light');
    expect(printer?.getAttribute('data-state')).toBe('degraded');
    expect(printer?.querySelector('.ui-light-queue')?.textContent).toBe('3');
    expect(printer?.querySelector('.ui-light-dot-degraded')).not.toBeNull();
  });

  it('renders the title and right slots', () => {
    render(
      <StatusHeader locationName="Main" lights={[]} title={<span>Ticket #1048</span>}>
        <button type="button">Sign out</button>
      </StatusHeader>,
    );
    expect(screen.getByText('Ticket #1048')).toBeDefined();
    expect(
      screen.getByRole('button', { name: 'Sign out' }).closest('.ui-status-right'),
    ).not.toBeNull();
  });
});

describe('StatusLight', () => {
  it('is a div when not pressable and a 56 px button when it is', () => {
    const onPress = vi.fn();
    const { rerender } = render(<StatusLight id="printer" label="Printer" state="down" />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(
      <StatusLight id="printer" label="Printer" state="down" queued={2} onPress={onPress} />,
    );
    const button = screen.getByRole('button', { name: 'Printer: Down, 2 queued' });
    expect(button.className).toContain('ui-target');
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(within(button).getByText('2').className).toContain('ui-light-queue');
  });
});
