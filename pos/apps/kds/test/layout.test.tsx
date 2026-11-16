import { render, screen, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { belowWords, scrollToNextRow, ticketsBelow } from '../src/layout';
import { MoreBelow } from '../src/MoreBelow';

// A 1366x768 screen with four cards across: the first row fits, the second starts below.
const tops = [100, 100, 100, 100, 784, 784, 784];

it('counts the cards that start below the bottom of the screen', () => {
  expect(ticketsBelow(tops, 768)).toBe(3);
  expect(ticketsBelow([100, 100], 768)).toBe(0);
  expect(ticketsBelow([], 768)).toBe(0);
});

it('counts a card hidden under the strip, not one just above it', () => {
  expect(ticketsBelow([711], 768)).toBe(0);
  expect(ticketsBelow([712], 768)).toBe(1);
});

it('says how far to scroll to bring the next row up', () => {
  expect(scrollToNextRow(tops, 768)).toBe(776);
  expect(scrollToNextRow([100], 768)).toBeUndefined();
});

it('words the count in plain English', () => {
  expect(belowWords(1)).toBe('1 more ticket below');
  expect(belowWords(3)).toBe('3 more tickets below');
});

it('shows the strip with a count, and scrolls when tapped', () => {
  const press = vi.fn();
  render(<MoreBelow count={3} onPress={press} />);
  fireEvent.click(screen.getByRole('button', { name: /3 more tickets below/ }));
  expect(press).toHaveBeenCalledOnce();
});

it('shows nothing when everything fits', () => {
  const { container } = render(<MoreBelow count={0} onPress={() => undefined} />);
  expect(container.textContent).toBe('');
});
