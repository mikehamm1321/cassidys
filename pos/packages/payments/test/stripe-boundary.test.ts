import { describe, expect, it } from 'vitest';
import {
  createStripeSandboxClient,
  stripeCheckoutParams,
  decodeStripeCheckout,
  stripeFailure,
  type StripeCheckoutContext,
} from '../src/stripe-boundary';

const context: StripeCheckoutContext = {
  accountId: 'acct_synthetic',
  terminalLocationId: 'tml_synthetic',
  reference: 'pi_synthetic',
  request: {
    key: 'create-1',
    locationId: 'location-1',
    orderId: 'order-1',
    attemptId: 'attempt-1',
    readerId: 'tmr_synthetic',
    currency: 'usd',
    baseCents: 1899,
    tipCents: 350,
    captureMode: 'MANUAL',
  },
};
function intent() {
  return {
    id: 'pi_synthetic',
    object: 'payment_intent',
    livemode: false,
    currency: 'usd',
    amount: 2249,
    amount_received: 0,
    amount_capturable: 0,
    capture_method: 'manual',
    payment_method_types: ['card_present'],
    status: 'requires_payment_method',
    metadata: {
      cassidys_contract: 'v1',
      cassidys_location: 'location-1',
      cassidys_order: 'order-1',
      cassidys_attempt: 'attempt-1',
      cassidys_reader: 'tmr_synthetic',
      cassidys_base_cents: '1899',
      cassidys_tip_cents: '350',
    },
  };
}
function reader() {
  return {
    id: 'tmr_synthetic',
    object: 'terminal.reader',
    livemode: false,
    location: 'tml_synthetic',
    status: 'online',
    action: null,
  };
}
const action = (status: string, reference = 'pi_synthetic') => ({
  type: 'process_payment_intent',
  status,
  process_payment_intent: { payment_intent: reference },
});

describe('Stripe sandbox trust boundary', () => {
  it.each(['pi_synthetic', 'pi_other'])(
    'rejects a malformed reader action status for %s',
    (reference) => {
      expect(() =>
        decodeStripeCheckout(
          intent(),
          {
            ...reader(),
            action: { ...action('in_progress', reference), status: ['in_progress'] },
          },
          context,
        ),
      ).toThrow('UNSUPPORTED_STATE');
    },
  );
  it('pins SDK API, timeout and retry ownership without connecting to the network', () => {
    const client = createStripeSandboxClient('rk_test_fixture'); // secret-scan: allow
    expect(client.getApiField('version')).toBe('2026-10-28.endive');
    expect(client.getApiField('timeout')).toBe(10_000);
    expect(client.getApiField('maxNetworkRetries')).toBe(0);
    expect(client.getApiField('host')).toBe('api.stripe.com');
  });
  it.each(['', 'not-a-key', 'sk_live_fixture', 'rk_live_fixture', 'sk_test_fixture'])(
    'rejects nonrestricted/non-test client key %s',
    (key) => {
      // secret-scan: allow
      expect(() => createStripeSandboxClient(key)).toThrow('INVALID_INPUT');
    },
  );
  it('accepts the restricted claimable sandbox key format without pretending it has Terminal permission', () => {
    expect(() => createStripeSandboxClient('rkcs_test_fixture')).not.toThrow(); // secret-scan: allow
  });
  it('builds the current SDK request with fixed cents and identity metadata only', () => {
    expect(stripeCheckoutParams(context.request)).toEqual({
      amount: 2249,
      currency: 'usd',
      capture_method: 'manual',
      allowed_payment_method_types: ['card_present'],
      metadata: intent().metadata,
    });
  });
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER])(
    'rejects invalid or unsupported Stripe base amount %s',
    (baseCents) => {
      expect(() => stripeCheckoutParams({ ...context.request, baseCents })).toThrow(
        'INVALID_INPUT',
      );
    },
  );
  it('rejects invalid tip, unsupported currency/mode, blank identity and provider amount range', () => {
    for (const change of [
      { tipCents: -1 },
      { tipCents: 1.5 },
      { tipCents: NaN },
      { currency: 'eur' },
      { captureMode: 'unknown' },
      { orderId: '' },
      { key: '' },
      { baseCents: 49, tipCents: 0 },
      { baseCents: 99_999_999, tipCents: 1 },
    ]) {
      expect(() =>
        stripeCheckoutParams({ ...context.request, ...change } as typeof context.request),
      ).toThrow('INVALID_INPUT');
    }
  });
  it('does not trust reader success as capture', () => {
    const result = decodeStripeCheckout(
      intent(),
      { ...reader(), action: action('succeeded') },
      context,
    );
    expect(result.checkout).toMatchObject({
      state: 'PENDING',
      capturedCents: 0,
      readerAction: 'IDLE',
    });
  });
  it('distinguishes waiting, authorization and exact captured amount', () => {
    expect(
      decodeStripeCheckout(intent(), { ...reader(), action: action('in_progress') }, context)
        .checkout.readerAction,
    ).toBe('WAITING');
    expect(
      decodeStripeCheckout(
        { ...intent(), status: 'requires_capture', amount_capturable: 2249 },
        reader(),
        context,
      ).checkout,
    ).toMatchObject({ state: 'AUTHORIZED', capturedCents: 0 });
    expect(
      decodeStripeCheckout(
        { ...intent(), status: 'succeeded', amount_received: 2249 },
        reader(),
        context,
      ).checkout,
    ).toMatchObject({ state: 'CAPTURED', capturedCents: 2249, baseCents: 1899, tipCents: 350 });
  });
  it('ignores another intent outcome while reporting a busy shared reader', () => {
    const result = decodeStripeCheckout(
      intent(),
      { ...reader(), action: action('in_progress', 'pi_other') },
      context,
    );
    expect(result.readerBusyWithOtherIntent).toBe(true);
    expect(result.checkout).toMatchObject({
      state: 'PENDING',
      readerAction: 'IDLE',
      lastFailure: null,
    });
  });
  it('keeps canceled intent separate from refund and sanitizes presentation failures', () => {
    expect(
      decodeStripeCheckout({ ...intent(), status: 'canceled' }, reader(), context).checkout.state,
    ).toBe('CANCELLED');
    expect(
      decodeStripeCheckout(
        { ...intent(), last_payment_error: { code: 'card_declined', message: 'private detail' } },
        reader(),
        context,
      ).checkout.lastFailure,
    ).toBe('DECLINED');
    expect(
      decodeStripeCheckout(intent(), { ...reader(), status: 'offline' }, context).checkout
        .lastFailure,
    ).toBe('READER_UNAVAILABLE');
  });
  it.each([
    { livemode: true },
    { currency: 'eur' },
    { id: 'pi_other' },
    { object: 'charge' },
    { amount: 2250 },
    { amount: 2249.5 },
    { amount_received: -1 },
    { payment_method_types: ['card'] },
    { capture_method: 'automatic' },
    { metadata: { ...intent().metadata, cassidys_order: 'order-other' } },
    { metadata: { ...intent().metadata, cassidys_tip_cents: '349' } },
  ])('rejects conflicting provider facts: %j', (change) => {
    expect(() => decodeStripeCheckout({ ...intent(), ...change }, reader(), context)).toThrow(
      'RESPONSE_MISMATCH',
    );
  });
  it.each([
    { livemode: true },
    { id: 'tmr_other' },
    { location: 'tml_other' },
    { deleted: true },
    { object: 'not-reader' },
    { action: { type: 'process_payment_intent', status: 'in_progress' } },
  ])('rejects wrong or malformed reader scope: %j', (change) => {
    expect(() => decodeStripeCheckout(intent(), { ...reader(), ...change }, context)).toThrow(
      'RESPONSE_MISMATCH',
    );
  });
  it.each([
    { status: 'succeeded', amount_received: 2000 },
    { status: 'requires_capture', amount_capturable: 2000 },
    { status: 'processing', amount_received: 100 },
    { status: 'canceled', amount_received: 2249 },
  ])('requires reconciliation for inconsistent monetary state %j', (change) => {
    expect(() => decodeStripeCheckout({ ...intent(), ...change }, reader(), context)).toThrow(
      'RESPONSE_MISMATCH',
    );
  });
  it('rejects unknown future statuses rather than guessing payment success', () => {
    expect(() =>
      decodeStripeCheckout({ ...intent(), status: 'future_status' }, reader(), context),
    ).toThrow('UNSUPPORTED_STATE');
    expect(() =>
      decodeStripeCheckout(intent(), { ...reader(), action: action('future_status') }, context),
    ).toThrow('UNSUPPORTED_STATE');
  });
  it('does not export provider secrets, raw errors, customer or card fields', () => {
    const raw = {
      ...intent(),
      client_secret: 'private-secret', // secret-scan: allow — deliberate noncredential fixture
      customer: 'private-customer',
      last_payment_error: { code: 'card_declined', message: 'private-provider-message' },
    };
    const result = JSON.stringify(decodeStripeCheckout(raw, reader(), context));
    expect(result).not.toContain('private-');
    expect(result).not.toContain('client_secret');
    expect(
      stripeFailure({ type: 'StripeConnectionError', message: 'private-provider-message' }).message,
    ).toBe('OUTCOME_UNKNOWN');
    expect(stripeFailure({ statusCode: 403, message: 'private-provider-message' }).message).toBe(
      'PROVIDER_ACCESS_DENIED',
    );
    expect(stripeFailure({ type: 'StripeIdempotencyError' }).message).toBe('KEY_REUSED');
    expect(stripeFailure(new Error('private-provider-message')).message).toBe('OUTCOME_UNKNOWN');
  });
});
