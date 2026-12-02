import { describe, expect, it, vi } from 'vitest';
import type { AddressSuggester } from '@cassidys/domain';
import { AddressSuggestService, AddressSuggestUnavailable } from '../src/customers/address-suggest';

describe('address suggestion service (wave 11)', () => {
  it('answers NOT_CONFIGURED without a provider', async () => {
    const service = new AddressSuggestService(undefined);
    expect(service.configured).toBe(false);
    await expect(service.suggest('100 Synthetic')).resolves.toEqual({ status: 'NOT_CONFIGURED' });
  });

  it('gives up on a slow provider, aborting it, with no provider text', async () => {
    let signal: AbortSignal | undefined;
    const provider: AddressSuggester = {
      name: 'slow',
      suggest: (_query, s) => {
        signal = s;
        return new Promise(() => undefined);
      },
    };
    const error = await new AddressSuggestService(provider, 10)
      .suggest('100 Synthetic')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AddressSuggestUnavailable);
    expect(signal?.aborted).toBe(true);
  });

  it('turns a provider failure into one plain error that does not quote it', async () => {
    const provider: AddressSuggester = {
      name: 'broken',
      suggest: vi.fn().mockRejectedValue(new Error('upstream said 100 Synthetic key=abc')), // fake text; secret-scan: allow
    };
    const error = await new AddressSuggestService(provider)
      .suggest('100 Synthetic')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AddressSuggestUnavailable);
    expect(String(error)).not.toMatch(/upstream|abc|Synthetic/);
  });

  it('rejects a provider answer that is not a list', async () => {
    const provider: AddressSuggester = {
      name: 'odd',
      // A provider that breaks its contract and answers an object, not a list.
      suggest: vi.fn().mockResolvedValue({ results: [] }),
    };
    await expect(
      new AddressSuggestService(provider).suggest('100 Synthetic'),
    ).rejects.toBeInstanceOf(AddressSuggestUnavailable);
  });
});
