import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeSandboxTransport } from '../src/stripe-transport';
import { STRIPE_REFUND_VERSION } from '../src/stripe-refunds';

/** M6-T09: refunds of this hub's own captured Terminal payments, against a mocked Stripe. */
const api = vi.hoisted(() => ({
  paymentIntents: { create: vi.fn(), retrieve: vi.fn(), capture: vi.fn(), cancel: vi.fn() },
  refunds: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn() },
  terminal: {
    locations: { retrieve: vi.fn() },
    readers: { retrieve: vi.fn(), processPaymentIntent: vi.fn(), cancelAction: vi.fn() },
  },
}));
vi.mock('../src/stripe-boundary', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createStripeSandboxClient: vi.fn(() => api),
}));
const binding = {
  provider: 'stripe',
  environment: 'TEST',
  accountId: 'acct_fixture',
  terminalLocationId: 'tml_fixture',
  readerId: 'tmr_fixture',
};
const intent = {
  attemptId: '00000000-0000-4000-8000-000000000001',
  orderId: '00000000-0000-4000-8000-000000000002',
  expectedRevision: 1,
  baseCents: 6000,
  tipCents: 0,
  currency: 'usd',
  captureMode: 'AUTOMATIC',
  binding,
};
const location = '00000000-0000-4000-8000-000000000003';
const refundId = '00000000-0000-4000-8000-000000000004';
const paymentId = '00000000-0000-4000-8000-000000000005';
function command(over: Record<string, unknown> = {}) {
  return {
    refundId,
    key: `refund:${refundId}`,
    adapterVersion: STRIPE_REFUND_VERSION,
    locationId: location,
    orderId: intent.orderId,
    paymentId,
    paymentRef: 'pi_fixture',
    amountCents: 2500,
    reason: 'CUSTOMER_COMPLAINT' as const,
    intent,
    ...over,
  };
}
function rawIntent(status = 'succeeded', metadata: Record<string, string> = {}) {
  return {
    object: 'payment_intent',
    id: 'pi_fixture',
    livemode: false,
    currency: 'usd',
    amount: 6000,
    amount_received: status === 'succeeded' ? 6000 : 0,
    amount_capturable: status === 'requires_capture' ? 6000 : 0,
    capture_method: 'automatic',
    payment_method_types: ['card_present'],
    status,
    metadata: {
      cassidys_contract: 'v1',
      cassidys_location: location,
      cassidys_order: intent.orderId,
      cassidys_attempt: intent.attemptId,
      cassidys_reader: binding.readerId,
      cassidys_base_cents: '6000',
      cassidys_tip_cents: '0',
      ...metadata,
    },
  };
}
function rawRefund(status = 'succeeded', over: Record<string, unknown> = {}) {
  return {
    object: 'refund',
    id: 're_fixture',
    amount: 2500,
    currency: 'usd',
    payment_intent: 'pi_fixture',
    status,
    metadata: {
      cassidys_contract: 'v1',
      cassidys_location: location,
      cassidys_order: intent.orderId,
      cassidys_payment: paymentId,
      cassidys_refund: refundId,
    },
    ...over,
  };
}
const validity = {
  sentAt: '2026-11-09T00:00:00Z',
  leaseUntil: '2026-11-09T00:01:00Z',
  retryBefore: '2026-11-09T23:00:00Z',
};
let now = new Date('2026-11-09T00:00:00Z');
const clock = { now: () => now, nowMs: () => now.getTime(), nowIso: () => now.toISOString() };
const transport = () => new StripeSandboxTransport('rk_test_fixture', binding, clock); // secret-scan: allow
function stripeError(type: string, statusCode: number, code?: string) {
  return Object.assign(new Error('provider text never shown'), { type, statusCode, code });
}
beforeEach(() => {
  vi.resetAllMocks();
  now = new Date('2026-11-09T00:00:00Z');
  api.paymentIntents.retrieve.mockResolvedValue(rawIntent());
  api.refunds.create.mockResolvedValue(rawRefund());
});

describe('Stripe sandbox refunds (M6-T09)', () => {
  it('proves the PaymentIntent is the captured checkout, then refunds once with the saved key', async () => {
    expect(await transport().refund(command(), validity)).toEqual({
      kind: 'REFUND',
      reference: 're_fixture',
      paymentRef: 'pi_fixture',
      amountCents: 2500,
      state: 'SUCCEEDED',
    });
    expect(api.paymentIntents.retrieve).toHaveBeenCalledWith('pi_fixture');
    expect(api.refunds.create).toHaveBeenCalledWith(
      {
        payment_intent: 'pi_fixture',
        amount: 2500,
        reason: 'requested_by_customer',
        metadata: rawRefund().metadata,
      },
      { idempotencyKey: `refund:${refundId}` },
    );
    // The reader plays no part: a refund works with the reader off or busy.
    expect(api.terminal.readers.retrieve).not.toHaveBeenCalled();
    expect(api.terminal.locations.retrieve).not.toHaveBeenCalled();
    await transport().refund(command({ reason: 'CHARGED_TWICE' }), validity);
    expect(api.refunds.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'duplicate' }),
      expect.anything(),
    );
  });

  it.each([
    ['another adapter version', { adapterVersion: 'stripe-refunds/other' }],
    ['another account', { intent: { ...intent, binding: { ...binding, accountId: 'acct_x' } } }],
    ['a live binding', { intent: { ...intent, binding: { ...binding, environment: 'LIVE' } } }],
    ['a reference that is not a PaymentIntent', { paymentRef: 'ch_fixture' }],
    ['more than the original base', { amountCents: 6001 }],
  ])('refuses %s before any request', async (_label, over) => {
    await expect(transport().refund(command(over), validity)).rejects.toThrow();
    expect(api.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(api.refunds.create).not.toHaveBeenCalled();
  });

  it('never refunds an intent that is not this captured checkout', async () => {
    for (const status of ['requires_capture', 'requires_payment_method', 'canceled']) {
      api.paymentIntents.retrieve.mockResolvedValueOnce(rawIntent(status));
      await expect(transport().refund(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    }
    api.paymentIntents.retrieve.mockResolvedValueOnce(
      rawIntent('succeeded', { cassidys_order: '00000000-0000-4000-8000-0000000000ff' }),
    );
    await expect(transport().refund(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
    api.paymentIntents.retrieve.mockResolvedValueOnce({ ...rawIntent(), livemode: true });
    await expect(transport().refund(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
    expect(api.refunds.create).not.toHaveBeenCalled();
  });

  it('checks the lease before reading and again just before refunding', async () => {
    now = new Date(validity.leaseUntil);
    await expect(transport().refund(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    now = new Date(validity.sentAt);
    api.paymentIntents.retrieve.mockImplementationOnce(() => {
      now = new Date(validity.leaseUntil);
      return Promise.resolve(rawIntent());
    });
    await expect(transport().refund(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    expect(api.refunds.create).not.toHaveBeenCalled();
  });

  it('turns an outright refusal into a definitive receipt; anything uncertain stays unknown', async () => {
    for (const [code, mapped] of [
      ['charge_already_refunded', 'ALREADY_REFUNDED'],
      ['charge_disputed', 'DISPUTED'],
      ['amount_too_large', 'AMOUNT_TOO_LARGE'],
      ['parameter_invalid_integer', 'OTHER'],
    ] as const) {
      api.refunds.create.mockRejectedValueOnce(stripeError('StripeInvalidRequestError', 400, code));
      expect(await transport().refund(command(), validity)).toEqual({
        kind: 'REFUSED',
        paymentRef: 'pi_fixture',
        code: mapped,
      });
    }
    for (const [error, code] of [
      [stripeError('StripeIdempotencyError', 400), 'KEY_REUSED'],
      [stripeError('StripePermissionError', 403), 'PROVIDER_ACCESS_DENIED'],
      [stripeError('StripeAPIError', 500), 'OUTCOME_UNKNOWN'],
      [stripeError('StripeInvalidRequestError', 409, 'idempotency_key_in_use'), 'OUTCOME_UNKNOWN'],
      [stripeError('StripeRateLimitError', 429), 'OUTCOME_UNKNOWN'],
      [stripeError('StripeConnectionError', 0), 'OUTCOME_UNKNOWN'],
    ] as const) {
      api.refunds.create.mockRejectedValueOnce(error);
      await expect(transport().refund(command(), validity)).rejects.toThrow(code);
    }
    // A refusal while reading the PaymentIntent is not a refund refusal.
    api.paymentIntents.retrieve.mockRejectedValueOnce(
      stripeError('StripeInvalidRequestError', 400, 'resource_missing'),
    );
    await expect(transport().refund(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
  });

  it('decodes refund states strictly against the saved command', async () => {
    for (const [status, state] of [
      ['pending', 'PENDING'],
      ['requires_action', 'PENDING'],
      ['failed', 'FAILED'],
      ['canceled', 'CANCELLED'],
    ] as const) {
      api.refunds.create.mockResolvedValueOnce(rawRefund(status));
      expect(await transport().refund(command(), validity)).toMatchObject({ state });
    }
    for (const over of [
      { amount: 2400 },
      { currency: 'cad' },
      { payment_intent: 'pi_other' },
      { id: 'pi_notarefund' },
      { metadata: { ...rawRefund().metadata, cassidys_refund: 'someone-else' } },
    ]) {
      api.refunds.create.mockResolvedValueOnce(rawRefund('succeeded', over));
      await expect(transport().refund(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
    }
    api.refunds.create.mockResolvedValueOnce(rawRefund('something_new'));
    await expect(transport().refund(command(), validity)).rejects.toThrow('UNSUPPORTED_STATE');
  });

  it('observes a refund by its id, or finds it by ours in the payment’s refunds', async () => {
    api.refunds.retrieve.mockResolvedValueOnce(rawRefund('pending'));
    expect(await transport().observeRefund(command(), 're_fixture')).toMatchObject({
      kind: 'REFUND',
      state: 'PENDING',
    });
    api.refunds.retrieve.mockResolvedValueOnce(rawRefund('succeeded', { id: 're_other' }));
    await expect(transport().observeRefund(command(), 're_fixture')).rejects.toThrow(
      'RESPONSE_MISMATCH',
    );
    const other = rawRefund('succeeded', {
      id: 're_dashboard',
      metadata: {},
    });
    api.refunds.list.mockResolvedValueOnce({ data: [other, rawRefund()], has_more: false });
    expect(await transport().observeRefund(command(), null)).toMatchObject({
      kind: 'REFUND',
      reference: 're_fixture',
    });
    expect(api.refunds.list).toHaveBeenLastCalledWith({ payment_intent: 'pi_fixture', limit: 100 });
    api.refunds.list.mockResolvedValueOnce({ data: [other], has_more: false });
    expect(await transport().observeRefund(command(), null)).toEqual({
      kind: 'ABSENT',
      paymentRef: 'pi_fixture',
    });
    // Not the whole list: absence is not proven.
    api.refunds.list.mockResolvedValueOnce({ data: [other], has_more: true });
    await expect(transport().observeRefund(command(), null)).rejects.toThrow('OUTCOME_UNKNOWN');
    api.refunds.list.mockResolvedValueOnce({
      data: [rawRefund(), rawRefund('succeeded', { id: 're_twice' })],
      has_more: false,
    });
    await expect(transport().observeRefund(command(), null)).rejects.toThrow('RESPONSE_MISMATCH');
    expect(api.refunds.create).not.toHaveBeenCalled();
  });
});
