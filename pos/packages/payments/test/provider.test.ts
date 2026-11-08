import { describe, expect, it } from 'vitest';
import { FakeProvider, type CheckoutRequest, type PaymentProvider } from '../src/index';

const request: CheckoutRequest = {
  key: 'create-1',
  locationId: 'location-1',
  orderId: 'order-1',
  attemptId: 'attempt-1',
  readerId: 'reader-1',
  currency: 'usd',
  baseCents: 1899,
  tipCents: 350,
  captureMode: 'MANUAL',
};

// Port assertions stay separate from the fake-only controls so the same scenarios
// can be adapted to a simulated reader in T03; no provider compatibility claim yet.
async function ready(mode: 'MANUAL' | 'AUTOMATIC' = 'MANUAL') {
  const fake = new FakeProvider('account-1');
  const port: PaymentProvider = fake;
  const checkout = await port.createCheckout({ ...request, captureMode: mode });
  await port.process({ key: 'process-initial', reference: checkout.reference });
  fake.present(checkout.reference, 'APPROVED');
  return { fake, port, reference: checkout.reference };
}

describe('provider contract through FakeProvider', () => {
  it('round-trips generated references for the maximum accepted account identity', async () => {
    const fake = new FakeProvider('a'.repeat(255));
    const checkout = await fake.createCheckout(request);
    expect(await fake.getStatus(checkout.reference)).toEqual(checkout);
    await fake.process({ key: 'process-long', reference: checkout.reference });
    fake.present(checkout.reference, 'APPROVED');
    await fake.capture({ key: 'capture-long', reference: checkout.reference });
    const refund = await fake.refund({
      key: 'refund-long',
      reference: checkout.reference,
      baseCents: 1,
      tipCents: 0,
    });
    fake.resolveRefund(refund.reference, 'SUCCEEDED');
    expect((await fake.reconcile(checkout.reference)).refunds[0]?.state).toBe('SUCCEEDED');
  });

  it('starts each reader action with its own key and retries a declined intent deliberately', async () => {
    const fake = new FakeProvider('account-1');
    const checkout = await fake.createCheckout(request);
    expect(() => {
      fake.present(checkout.reference, 'APPROVED');
    }).toThrow('INVALID_STATE');
    const operation = { key: 'process-1', reference: checkout.reference };
    fake.loseNextReply('process');
    await expect(fake.process(operation)).rejects.toThrow('OUTCOME_UNKNOWN');
    const receipt = await fake.process(operation);
    expect(receipt.readerAction).toBe('WAITING');
    await expect(fake.process({ ...operation, key: 'overlap' })).rejects.toThrow('INVALID_STATE');
    fake.present(checkout.reference, 'DECLINED');
    expect(await fake.process(operation)).toEqual(receipt);
    expect((await fake.getStatus(checkout.reference)).readerAction).toBe('IDLE');
    await fake.process({ ...operation, key: 'process-retry' });
    fake.present(checkout.reference, 'APPROVED');
    expect((await fake.getStatus(checkout.reference)).state).toBe('AUTHORIZED');
    await expect(fake.process({ ...operation, key: 'after-approval' })).rejects.toThrow(
      'INVALID_STATE',
    );
  });

  it('resolves capture/cancel races to exactly one confirmed outcome', async () => {
    for (const first of ['capture', 'cancel'] as const) {
      const { port, reference } = await ready();
      const second = first === 'capture' ? 'cancel' : 'capture';
      const results = await Promise.allSettled([
        port[first]({ key: first, reference }),
        port[second]({ key: second, reference }),
      ]);
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
      expect((await port.getStatus(reference)).state).toBe(
        first === 'capture' ? 'CAPTURED' : 'CANCELLED',
      );
    }
  });

  it('replays the original pending refund while reconciliation returns its later success', async () => {
    const { fake, reference } = await ready('AUTOMATIC');
    const command = { key: 'refund-1', reference, baseCents: 100, tipCents: 50 };
    const receipt = await fake.refund(command);
    fake.resolveRefund(receipt.reference, 'SUCCEEDED');
    fake.resolveRefund(receipt.reference, 'SUCCEEDED');
    expect(await fake.refund({ tipCents: 50, baseCents: 100, reference, key: 'refund-1' })).toEqual(
      receipt,
    );
    const reconciled = await fake.reconcile(reference);
    expect(reconciled.refunds).toHaveLength(1);
    expect(reconciled.refunds[0]?.state).toBe('SUCCEEDED');
    Object.assign(reconciled.refunds[0] ?? {}, { baseCents: 99999 });
    expect((await fake.reconcile(reference)).refunds[0]?.baseCents).toBe(100);
  });

  it('cancels a waiting reader without creating a capture', async () => {
    const fake = new FakeProvider('account-1');
    const checkout = await fake.createCheckout(request);
    await fake.process({ key: 'process-before-cancel', reference: checkout.reference });
    expect((await fake.getStatus(checkout.reference)).readerAction).toBe('WAITING');
    expect(
      await fake.cancel({ key: 'cancel-pending', reference: checkout.reference }),
    ).toMatchObject({ state: 'CANCELLED', capturedCents: 0, readerAction: 'IDLE' });
    expect(() => {
      fake.present(checkout.reference, 'APPROVED');
    }).toThrow('INVALID_STATE');
  });

  it('keeps authorization separate from capture and preserves base/tip identity', async () => {
    const { port, reference } = await ready();
    expect(await port.getStatus(reference)).toMatchObject({
      accountId: 'account-1',
      orderId: request.orderId,
      attemptId: request.attemptId,
      baseCents: 1899,
      tipCents: 350,
      state: 'AUTHORIZED',
      capturedCents: 0,
    });
    expect(await port.capture({ key: 'capture-1', reference })).toMatchObject({
      state: 'CAPTURED',
      capturedCents: 2249,
    });
  });

  it('supports automatic capture and cannot recapture with a new key', async () => {
    const { port, reference } = await ready('AUTOMATIC');
    expect(await port.getStatus(reference)).toMatchObject({
      state: 'CAPTURED',
      capturedCents: 2249,
    });
    await expect(port.capture({ key: 'another-capture', reference })).rejects.toThrow(
      'INVALID_STATE',
    );
  });

  it.each(['DECLINED', 'READER_UNAVAILABLE'] as const)(
    'retains the same unpaid intent after %s',
    async (outcome) => {
      const fake = new FakeProvider('account-1');
      const first = await fake.createCheckout(request);
      await fake.process({ key: 'process-first', reference: first.reference });
      fake.present(first.reference, outcome);
      expect(await fake.getStatus(first.reference)).toMatchObject({
        state: 'PENDING',
        capturedCents: 0,
        lastFailure: outcome,
      });
      await fake.process({ key: 'process-retry', reference: first.reference });
      fake.present(first.reference, 'APPROVED');
      expect(await fake.getStatus(first.reference)).toMatchObject({
        state: 'AUTHORIZED',
        lastFailure: null,
      });
      expect((await fake.reconcile(first.reference)).refunds).toEqual([]);
    },
  );

  it('replays original create response without creating another intent', async () => {
    const fake = new FakeProvider('account-1');
    const created = await fake.createCheckout(request);
    await fake.process({ key: 'process-first', reference: created.reference });
    fake.present(created.reference, 'APPROVED');
    expect(await fake.createCheckout({ ...request })).toEqual(created);
    expect((await fake.getStatus(created.reference)).state).toBe('AUTHORIZED');
    await expect(fake.createCheckout({ ...request, key: 'second-key' })).rejects.toThrow(
      'ATTEMPT_EXISTS',
    );
    await expect(fake.createCheckout({ ...request, baseCents: 1900 })).rejects.toThrow(
      'KEY_REUSED',
    );
  });

  it.each(['createCheckout', 'capture', 'cancel', 'refund'] as const)(
    'recovers a committed but lost %s reply using the exact key',
    async (operation) => {
      const { fake, reference } = await ready();
      if (operation === 'refund') await fake.capture({ key: 'capture-first', reference });
      const invoke = () =>
        operation === 'createCheckout'
          ? fake.createCheckout({ ...request, key: 'create-lost', attemptId: 'attempt-lost' })
          : operation === 'refund'
            ? fake.refund({ key: 'refund-lost', reference, baseCents: 100, tipCents: 50 })
            : fake[operation]({ key: `${operation}-lost`, reference });
      fake.loseNextReply(operation);
      await expect(invoke()).rejects.toThrow('OUTCOME_UNKNOWN');
      const recovered = await invoke();
      expect(await invoke()).toEqual(recovered);
      const reconciled = await fake.reconcile(reference);
      expect(reconciled.refunds).toHaveLength(operation === 'refund' ? 1 : 0);
      if (operation === 'capture') expect(reconciled.checkout.capturedCents).toBe(2249);
      if (operation === 'cancel') expect(reconciled.checkout.state).toBe('CANCELLED');
    },
  );

  it('rejects key reuse across operations and changed source/amount', async () => {
    const { port, reference } = await ready();
    await port.capture({ key: 'operation-1', reference });
    await expect(port.cancel({ key: 'operation-1', reference })).rejects.toThrow('KEY_REUSED');
    await port.refund({ key: 'refund-1', reference, baseCents: 100, tipCents: 0 });
    await expect(
      port.refund({ key: 'refund-1', reference, baseCents: 101, tipCents: 0 }),
    ).rejects.toThrow('KEY_REUSED');
    await expect(port.capture({ key: 'operation-1', reference: 'other' })).rejects.toThrow(
      'KEY_REUSED',
    );
  });

  it('allows cancellation before capture and forbids late approval or capture', async () => {
    const { fake, reference } = await ready();
    expect((await fake.cancel({ key: 'cancel-1', reference })).state).toBe('CANCELLED');
    await expect(fake.capture({ key: 'capture-1', reference })).rejects.toThrow('INVALID_STATE');
    expect(() => {
      fake.present(reference, 'APPROVED');
    }).toThrow('INVALID_STATE');
  });

  it('does not pretend canceling a captured intent returns money', async () => {
    const { port, reference } = await ready('AUTOMATIC');
    await expect(port.cancel({ key: 'cancel-late', reference })).rejects.toThrow('INVALID_STATE');
    expect((await port.getStatus(reference)).capturedCents).toBe(2249);
  });

  it('reserves pending base and tip refunds independently and releases only on confirmed failure', async () => {
    const { fake, reference } = await ready('AUTOMATIC');
    const partial = await fake.refund({
      key: 'refund-1',
      reference,
      baseCents: 1000,
      tipCents: 300,
    });
    expect(partial.state).toBe('PENDING');
    await expect(
      fake.refund({ key: 'over-base', reference, baseCents: 900, tipCents: 0 }),
    ).rejects.toThrow('REFUND_EXCEEDS_CAPTURE');
    await expect(
      fake.refund({ key: 'over-tip', reference, baseCents: 0, tipCents: 51 }),
    ).rejects.toThrow('REFUND_EXCEEDS_CAPTURE');
    fake.resolveRefund(partial.reference, 'FAILED');
    const full = await fake.refund({
      key: 'refund-full',
      reference,
      baseCents: 1899,
      tipCents: 350,
    });
    fake.resolveRefund(full.reference, 'SUCCEEDED');
    const result = await fake.reconcile(reference);
    expect(result.checkout.capturedCents).toBe(2249);
    expect(result.refunds.map((r) => r.state)).toEqual(['FAILED', 'SUCCEEDED']);
    await expect(
      fake.refund({ key: 'excess', reference, baseCents: 1, tipCents: 0 }),
    ).rejects.toThrow('REFUND_EXCEEDS_CAPTURE');
    expect(() => {
      fake.resolveRefund(full.reference, 'FAILED');
    }).toThrow('INVALID_STATE');
  });

  it('serializes competing refund requests against the remaining source', async () => {
    const { port, reference } = await ready('AUTOMATIC');
    const results = await Promise.allSettled([
      port.refund({ key: 'refund-a', reference, baseCents: 1500, tipCents: 0 }),
      port.refund({ key: 'refund-b', reference, baseCents: 1500, tipCents: 0 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await port.reconcile(reference)).refunds).toHaveLength(1);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid checkout base cents %s',
    async (baseCents) => {
      await expect(
        new FakeProvider('account-1').createCheckout({ ...request, baseCents }),
      ).rejects.toThrow();
    },
  );

  it('rejects unsafe total, invalid tip, unsupported currency and empty identity', async () => {
    const fake = new FakeProvider('account-1');
    await expect(
      fake.createCheckout({ ...request, baseCents: Number.MAX_SAFE_INTEGER }),
    ).rejects.toThrow();
    await expect(fake.createCheckout({ ...request, tipCents: -1 })).rejects.toThrow();
    await expect(fake.createCheckout({ ...request, currency: 'eur' as 'usd' })).rejects.toThrow();
    await expect(fake.createCheckout({ ...request, attemptId: '' })).rejects.toThrow();
  });

  it('rejects refund before capture and zero/fractional refund', async () => {
    const { port, reference } = await ready();
    await expect(
      port.refund({ key: 'early', reference, baseCents: 1, tipCents: 0 }),
    ).rejects.toThrow('INVALID_STATE');
    await port.capture({ key: 'capture-1', reference });
    await expect(
      port.refund({ key: 'zero', reference, baseCents: 0, tipCents: 0 }),
    ).rejects.toThrow();
    await expect(
      port.refund({ key: 'fraction', reference, baseCents: 1.5, tipCents: 0 }),
    ).rejects.toThrow();
  });

  it('does not expose mutable internal results or another provider account', async () => {
    const { port, reference } = await ready();
    const status = await port.getStatus(reference);
    Object.assign(status, { capturedCents: 999, state: 'CAPTURED' });
    expect((await port.getStatus(reference)).capturedCents).toBe(0);
    await expect(new FakeProvider('account-2').getStatus(reference)).rejects.toThrow('NOT_FOUND');
  });
});
