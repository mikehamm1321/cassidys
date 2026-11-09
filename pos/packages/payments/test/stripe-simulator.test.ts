import { beforeEach, describe, expect, it, vi } from 'vitest';
import { presentSandboxTestCard } from '../src/sandbox';
import { createStripeSandboxClient } from '../src/stripe-boundary';

const api = vi.hoisted(() => ({
  testHelpers: { terminal: { readers: { presentPaymentMethod: vi.fn() } } },
}));
vi.mock('../src/stripe-boundary', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createStripeSandboxClient: vi.fn(() => api),
}));

describe('sandbox simulated reader helper (M6-T03a2b5c)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("presents Stripe's default successful test card with no card data in our request", async () => {
    api.testHelpers.terminal.readers.presentPaymentMethod.mockResolvedValue({
      id: 'tmr_fixture',
      livemode: false,
      action: { type: 'process_payment_intent', status: 'in_progress' },
    });
    expect(await presentSandboxTestCard('rk_test_fixture', 'tmr_fixture')).toEqual({
      readerId: 'tmr_fixture',
      actionStatus: 'in_progress',
    });
    expect(createStripeSandboxClient).toHaveBeenCalledWith('rk_test_fixture');
    // Exactly the reader id and an empty body: no number, expiry or other card fields.
    const calls = api.testHelpers.terminal.readers.presentPaymentMethod.mock.calls as [
      string,
      object,
      { idempotencyKey: string },
    ][];
    expect(calls).toHaveLength(1);
    const [reader, body, options] = calls[0] ?? [];
    expect(reader).toBe('tmr_fixture');
    expect(body).toEqual({});
    expect(options?.idempotencyKey).toMatch(/^sandbox-present:/);
  });

  it('refuses malformed reader ids and live responses before trusting anything', async () => {
    await expect(presentSandboxTestCard('rk_test_fixture', 'reader-1')).rejects.toThrow(
      'INVALID_INPUT',
    );
    expect(api.testHelpers.terminal.readers.presentPaymentMethod).not.toHaveBeenCalled();
    api.testHelpers.terminal.readers.presentPaymentMethod.mockResolvedValue({
      id: 'tmr_fixture',
      livemode: true,
      action: { status: 'in_progress' },
    });
    await expect(presentSandboxTestCard('rk_test_fixture', 'tmr_fixture')).rejects.toThrow(
      'RESPONSE_MISMATCH',
    );
  });
});
