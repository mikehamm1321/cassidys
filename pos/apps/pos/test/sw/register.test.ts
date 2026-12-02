import { describe, expect, it, vi } from 'vitest';
import { registerServiceWorker, type RegisterEnv } from '../../src/sw/register';

/** Backlog 3: the POS registers its worker only where it can work, and never fails loudly. */
function env(overrides: Partial<RegisterEnv> = {}) {
  const register = vi.fn((_url: string, _options: { scope: string; updateViaCache: 'none' }) =>
    Promise.resolve({}),
  );
  let loaded: (() => void) | undefined;
  const value: RegisterEnv = {
    production: true,
    base: '/pos/',
    secure: true,
    container: { register },
    whenLoaded: (start) => {
      loaded = start;
    },
    ...overrides,
  };
  return { value, register, load: () => loaded?.() };
}

describe('registering the POS service worker', () => {
  it('in a production build on a secure page: after the page has loaded, for the app only', () => {
    const { value, register, load } = env();
    expect(registerServiceWorker(value)).toBe(true);
    // Not before the first render has finished loading the page.
    expect(register).not.toHaveBeenCalled();
    load();
    expect(register).toHaveBeenCalledWith('/pos/sw.js', {
      scope: '/pos/',
      updateViaCache: 'none',
    });
  });

  it.each([
    ['in development', { production: false }],
    ['on a page that is not secure (plain http to another machine)', { secure: false }],
    ['in a browser without service workers', { container: undefined }],
  ])('not %s', (_label, overrides: Partial<RegisterEnv>) => {
    const { value, register, load } = env(overrides);
    expect(registerServiceWorker(value)).toBe(false);
    load();
    expect(register).not.toHaveBeenCalled();
  });

  it('a refused registration is silent: no unhandled rejection, nothing thrown', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { value, load } = env({
        container: { register: () => Promise.reject(new Error('SecurityError')) },
      });
      registerServiceWorker(value);
      expect(load).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a browser that throws instead of rejecting is just as harmless', () => {
    const { value, load } = env({
      container: {
        register: () => {
          throw new Error('InvalidStateError');
        },
      },
    });
    registerServiceWorker(value);
    expect(load).not.toThrow();
  });
});
