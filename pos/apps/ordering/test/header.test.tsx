import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { App } from '../src/App';

/** The storefront looks like the shop's website and links back to it (W21-B1). */
describe('the storefront header', () => {
  beforeEach(() => {
    // The service is unreachable: the header is there regardless.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the logo, the name and a same-tab link back to cassidyspizza.com', () => {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    const back = screen.getByRole('link', { name: /cassidyspizza\.com/ });
    expect(back.getAttribute('href')).toBe('https://cassidyspizza.com');
    expect(back.getAttribute('target')).toBeNull();
    expect(screen.getByText("Cassidy's Pizza")).toBeTruthy();
    expect(document.querySelector('header img.shop-logo')?.getAttribute('src')).toBe('/logo.png');
  });
});
