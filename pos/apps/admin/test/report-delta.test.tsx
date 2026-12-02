import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Delta } from '../src/components/reports/charts';

describe('the change badge on report figures', () => {
  it('shows a rise from a negative earlier figure as up, measured against its size', () => {
    // Net was -$10.00 (refund-heavy day), now +$10.00: up by twice the earlier amount.
    render(<Delta now={1000} before={-1000} label="against the day before" />);
    expect(screen.getByText(/\+200\.0%/)).toBeTruthy();
    expect(screen.getByText(/up against the day before/)).toBeTruthy();
    expect(screen.queryByText(/down/)).toBeNull();
  });

  it('shows a fall as down and nothing to compare against zero', () => {
    const { unmount } = render(<Delta now={50} before={100} label="against the day before" />);
    expect(screen.getByText(/−50\.0%/)).toBeTruthy();
    expect(screen.getByText(/down against the day before/)).toBeTruthy();
    unmount();
    render(<Delta now={50} before={0} label="against the day before" />);
    expect(screen.getByText('—')).toBeTruthy();
  });
});
