import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { App } from '../src/App';

describe('pos app', () => {
  it('renders with the touch kit', () => {
    render(<App />);
    expect(screen.getByRole('button', { name: 'Touch kit wired' })).toBeTruthy();
  });
});
