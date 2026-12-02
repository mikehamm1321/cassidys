import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeSandboxTransport, STRIPE_OPERATION_VERSION } from '../src/stripe-transport';
const api = vi.hoisted(() => ({
  paymentIntents: { create: vi.fn(), retrieve: vi.fn(), capture: vi.fn(), cancel: vi.fn() },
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
  captureMode: 'MANUAL',
  binding,
};
function command(kind = 'CREATE') {
  return {
    kind,
    attemptId: intent.attemptId,
    key: 'original-operation-key',
    adapterVersion: STRIPE_OPERATION_VERSION,
    locationId: '00000000-0000-4000-8000-000000000003',
    intent,
    reference: kind === 'CREATE' ? null : 'pi_fixture',
  };
}
function rawIntent(status = 'requires_payment_method') {
  return {
    object: 'payment_intent',
    id: 'pi_fixture',
    livemode: false,
    currency: 'usd',
    amount: 6000,
    amount_received: status === 'succeeded' ? 6000 : 0,
    amount_capturable: status === 'requires_capture' ? 6000 : 0,
    capture_method: 'manual',
    payment_method_types: ['card_present'],
    status,
    metadata: {
      cassidys_contract: 'v1',
      cassidys_location: command().locationId,
      cassidys_order: intent.orderId,
      cassidys_attempt: intent.attemptId,
      cassidys_reader: binding.readerId,
      cassidys_base_cents: '6000',
      cassidys_tip_cents: '0',
    },
  };
}
function reader(reference?: string) {
  return {
    object: 'terminal.reader',
    id: binding.readerId,
    livemode: false,
    location: binding.terminalLocationId,
    status: 'online',
    action: reference
      ? {
          type: 'process_payment_intent',
          status: 'in_progress',
          process_payment_intent: { payment_intent: reference },
        }
      : null,
  };
}
const validity = {
  sentAt: '2026-11-09T00:00:00Z',
  leaseUntil: '2026-11-09T00:01:00Z',
  retryBefore: '2026-11-09T23:00:00Z',
};
let now = new Date('2026-11-09T00:00:00Z');
const clock = { now: () => now, nowMs: () => now.getTime(), nowIso: () => now.toISOString() };
function transport() {
  return new StripeSandboxTransport('rk_test_fixture', binding, clock);
} // secret-scan: allow
beforeEach(() => {
  vi.resetAllMocks();
  now = new Date('2026-11-09T00:00:00Z');
  api.terminal.locations.retrieve.mockResolvedValue({
    object: 'terminal.location',
    id: binding.terminalLocationId,
    livemode: false,
  });
  api.terminal.readers.retrieve.mockResolvedValue(reader());
  api.paymentIntents.create.mockResolvedValue(rawIntent());
  api.paymentIntents.retrieve.mockResolvedValue(rawIntent());
});
describe('saved Stripe sandbox operations', () => {
  it('uses the saved key and exact create body, with no secondary GET after creation', async () => {
    const result = await transport().execute(command(), validity);
    expect(result).toEqual({
      kind: 'INTENT',
      reference: 'pi_fixture',
      state: 'PENDING',
      receivedCents: 0,
    });
    expect(api.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 6000,
        currency: 'usd',
        capture_method: 'manual',
        allowed_payment_method_types: ['card_present'],
      }),
      { idempotencyKey: 'original-operation-key' },
    );
    expect(api.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(api.terminal.readers.retrieve).toHaveBeenCalledTimes(1);
  });
  it.each(['provider', 'environment', 'accountId', 'terminalLocationId', 'readerId'])(
    'rejects changed binding %s before network',
    async (field) => {
      await expect(
        transport().execute(
          { ...command(), intent: { ...intent, binding: { ...binding, [field]: 'changed' } } },
          validity,
        ),
      ).rejects.toThrow();
      expect(api.terminal.readers.retrieve).not.toHaveBeenCalled();
      expect(api.paymentIntents.create).not.toHaveBeenCalled();
    },
  );
  it('rejects stale adapters, expired leases, wrong resource identity and preflight delays', async () => {
    await expect(
      transport().execute({ ...command(), adapterVersion: 'other' }, validity),
    ).rejects.toThrow('INVALID_INPUT');
    now = new Date('2026-11-09T00:01:00Z');
    await expect(transport().execute(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    now = new Date('2026-11-09T00:00:00Z');
    api.terminal.locations.retrieve.mockResolvedValueOnce({
      object: 'terminal.location',
      id: 'tml_wrong',
      livemode: false,
    });
    await expect(transport().execute(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
    api.terminal.readers.retrieve.mockImplementationOnce(() => {
      now = new Date(validity.leaseUntil);
      return Promise.resolve(reader());
    });
    await expect(transport().execute(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    expect(api.paymentIntents.create).not.toHaveBeenCalled();
  });
  it('records PROCESS only as a reader acknowledgement and protects other reader actions', async () => {
    api.terminal.readers.processPaymentIntent.mockResolvedValue(reader('pi_fixture'));
    expect(await transport().execute(command('PROCESS'), validity)).toEqual({
      kind: 'READER',
      reference: 'pi_fixture',
      action: 'WAITING',
      failure: null,
    });
    expect(api.terminal.readers.processPaymentIntent).toHaveBeenCalledWith(
      'tmr_fixture',
      { payment_intent: 'pi_fixture' },
      { idempotencyKey: 'original-operation-key' },
    );
    api.terminal.readers.retrieve.mockResolvedValue(reader('pi_other'));
    await expect(transport().execute(command('CANCEL_READER'), validity)).rejects.toThrow(
      'OUTCOME_UNKNOWN',
    );
    expect(api.terminal.readers.cancelAction).not.toHaveBeenCalled();
  });
  it('cancels an intent while the reader is busy with another payment, but never touches that reader (M6-T10b)', async () => {
    // Another payment is on the reader. Cancelling OUR intent does not involve the reader:
    // a payment that waited behind it can always be cancelled.
    api.terminal.readers.retrieve.mockResolvedValue(reader('pi_other'));
    api.paymentIntents.cancel.mockResolvedValue(rawIntent('canceled'));
    expect(await transport().execute(command('CANCEL_INTENT'), validity)).toMatchObject({
      kind: 'INTENT',
      state: 'CANCELLED',
    });
    expect(api.paymentIntents.cancel).toHaveBeenCalledWith(
      'pi_fixture',
      {},
      { idempotencyKey: 'original-operation-key' },
    );
    // Everything that would create work for, or act on, the busy reader is still refused.
    for (const kind of ['CREATE', 'PROCESS', 'CANCEL_READER']) {
      await expect(transport().execute(command(kind), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    }
    expect(api.paymentIntents.create).not.toHaveBeenCalled();
    expect(api.terminal.readers.processPaymentIntent).not.toHaveBeenCalled();
    expect(api.terminal.readers.cancelAction).not.toHaveBeenCalled();
  });
  it('captures an approved card although the reader has moved on to another payment (M6-T10b)', async () => {
    // Capturing OUR authorized intent does not involve the reader either: the customer
    // agreed to this amount, and the order must not stay unpaid behind someone else's tap.
    api.terminal.readers.retrieve.mockResolvedValue(reader('pi_other'));
    api.paymentIntents.retrieve.mockResolvedValue(rawIntent('requires_capture'));
    api.paymentIntents.capture.mockResolvedValue(rawIntent('succeeded'));
    expect(await transport().execute(command('CAPTURE'), validity)).toMatchObject({
      kind: 'INTENT',
      state: 'CAPTURED',
      receivedCents: 6000,
    });
    // Only an authorized intent: never a capture of something not approved.
    api.paymentIntents.capture.mockClear();
    api.paymentIntents.retrieve.mockResolvedValue(rawIntent('requires_payment_method'));
    await expect(transport().execute(command('CAPTURE'), validity)).rejects.toThrow(
      'OUTCOME_UNKNOWN',
    );
    expect(api.paymentIntents.capture).not.toHaveBeenCalled();
  });
  it('validates capture and cancellation intent replies independently of reader replies', async () => {
    api.paymentIntents.retrieve.mockResolvedValue(rawIntent('requires_capture'));
    api.paymentIntents.capture.mockResolvedValue(rawIntent('succeeded'));
    expect(await transport().execute(command('CAPTURE'), validity)).toMatchObject({
      kind: 'INTENT',
      state: 'CAPTURED',
      receivedCents: 6000,
    });
    expect(api.paymentIntents.capture).toHaveBeenCalledWith(
      'pi_fixture',
      { amount_to_capture: 6000 },
      { idempotencyKey: 'original-operation-key' },
    );
    api.paymentIntents.cancel.mockResolvedValue(rawIntent('canceled'));
    expect(await transport().execute(command('CANCEL_INTENT'), validity)).toMatchObject({
      kind: 'INTENT',
      state: 'CANCELLED',
    });
    api.terminal.readers.cancelAction.mockResolvedValue(reader());
    expect(await transport().execute(command('CANCEL_READER'), validity)).toMatchObject({
      kind: 'READER',
      action: 'IDLE',
    });
    expect(api.terminal.readers.cancelAction).toHaveBeenCalledWith(
      'tmr_fixture',
      {},
      { idempotencyKey: 'original-operation-key' },
    );
  });
  it('sanitizes unknown provider failures and rejects mismatched create responses', async () => {
    api.paymentIntents.create.mockRejectedValueOnce(new Error('private provider payload'));
    await expect(transport().execute(command(), validity)).rejects.toThrow(/^OUTCOME_UNKNOWN$/);
    api.paymentIntents.create.mockResolvedValueOnce({ ...rawIntent(), amount: 1 });
    await expect(transport().execute(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
  });
  it('refuses clock rollback before a saved send and validates deleted resources', async () => {
    now = new Date('2026-11-08T23:59:59Z');
    await expect(transport().execute(command(), validity)).rejects.toThrow('OUTCOME_UNKNOWN');
    expect(api.terminal.readers.retrieve).not.toHaveBeenCalled();
    now = new Date(validity.sentAt);
    api.terminal.locations.retrieve.mockResolvedValueOnce({
      object: 'terminal.location',
      id: binding.terminalLocationId,
      deleted: true,
    });
    await expect(transport().execute(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
    api.terminal.readers.retrieve.mockResolvedValueOnce({ ...reader(), deleted: true });
    await expect(transport().execute(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
    expect(api.paymentIntents.create).not.toHaveBeenCalled();
  });
  it('observes a known captured intent even if the reader is unreachable', async () => {
    api.terminal.readers.retrieve.mockRejectedValue(new Error('reader unreachable'));
    api.paymentIntents.retrieve.mockResolvedValue(rawIntent('succeeded'));
    // The saved command is normally parsed by the journal before it reaches this method.
    const saved = (await import('@cassidys/contracts')).PaymentOperationCommandSchema.parse(
      command('CAPTURE'),
    );
    expect(await transport().observeIntent(saved)).toEqual({
      kind: 'INTENT',
      reference: 'pi_fixture',
      state: 'CAPTURED',
      receivedCents: 6000,
    });
    expect(api.terminal.readers.retrieve).not.toHaveBeenCalled();
    expect(api.paymentIntents.capture).not.toHaveBeenCalled();
  });
  it('requires reachable idle reader evidence and refuses another active payment during cleanup', async () => {
    const saved = (await import('@cassidys/contracts')).PaymentOperationCommandSchema.parse(
      command('CAPTURE'),
    );
    expect(await transport().observeReader(saved)).toMatchObject({
      kind: 'READER',
      reference: 'pi_fixture',
      action: 'IDLE',
    });
    api.terminal.readers.retrieve.mockResolvedValueOnce({ ...reader(), status: 'offline' });
    await expect(transport().observeReader(saved)).rejects.toThrow('OUTCOME_UNKNOWN');
    api.terminal.readers.retrieve.mockResolvedValueOnce(reader('pi_other'));
    await expect(transport().observeReader(saved)).rejects.toThrow('OUTCOME_UNKNOWN');
    expect(api.paymentIntents.retrieve).not.toHaveBeenCalled();
  });
  it('never sends capture from a pending intent or process from an authorized intent', async () => {
    await expect(transport().execute(command('CAPTURE'), validity)).rejects.toThrow(
      'OUTCOME_UNKNOWN',
    );
    api.paymentIntents.retrieve.mockResolvedValue(rawIntent('requires_capture'));
    await expect(transport().execute(command('PROCESS'), validity)).rejects.toThrow(
      'OUTCOME_UNKNOWN',
    );
    expect(api.paymentIntents.capture).not.toHaveBeenCalled();
    expect(api.terminal.readers.processPaymentIntent).not.toHaveBeenCalled();
  });
  it.each(['succeeded', 'failed', 'in_progress'])(
    'rejects a foreign %s action in a PROCESS reply',
    async (status) => {
      const foreign = reader('pi_other');
      if (!foreign.action) throw new Error('Missing action');
      foreign.action.status = status;
      api.terminal.readers.processPaymentIntent.mockResolvedValue(foreign);
      await expect(transport().execute(command('PROCESS'), validity)).rejects.toThrow(
        'RESPONSE_MISMATCH',
      );
    },
  );
  it('rejects missing process evidence, uncleared cancellation and non-string CREATE references', async () => {
    api.terminal.readers.processPaymentIntent.mockResolvedValue(reader());
    await expect(transport().execute(command('PROCESS'), validity)).rejects.toThrow(
      'RESPONSE_MISMATCH',
    );
    api.terminal.readers.cancelAction.mockResolvedValue(reader('pi_fixture'));
    await expect(transport().execute(command('CANCEL_READER'), validity)).rejects.toThrow(
      'RESPONSE_MISMATCH',
    );
    api.paymentIntents.create.mockResolvedValue({ ...rawIntent(), id: ['pi_fixture'] });
    await expect(transport().execute(command(), validity)).rejects.toThrow('RESPONSE_MISMATCH');
  });
});

describe('reader health for the header light (M6-T05d)', () => {
  it('reads the configured reader only and reports online, busy or offline', async () => {
    expect(await transport().readerHealth()).toEqual({ status: 'ONLINE', busy: false });
    expect(api.terminal.readers.retrieve).toHaveBeenCalledWith(binding.readerId);
    api.terminal.readers.retrieve.mockResolvedValueOnce(reader('pi_someone_else'));
    expect(await transport().readerHealth()).toEqual({ status: 'ONLINE', busy: true });
    api.terminal.readers.retrieve.mockResolvedValueOnce({ ...reader(), status: 'offline' });
    expect(await transport().readerHealth()).toEqual({ status: 'OFFLINE', busy: false });
    api.terminal.readers.retrieve.mockResolvedValueOnce({
      ...reader(),
      action: { type: 'process_payment_intent', status: 'succeeded', process_payment_intent: {} },
    });
    expect(await transport().readerHealth()).toEqual({ status: 'ONLINE', busy: false });
    // Reading health never touches payments.
    expect(api.paymentIntents.create).not.toHaveBeenCalled();
    expect(api.terminal.readers.processPaymentIntent).not.toHaveBeenCalled();
  });

  it('refuses a reader that is not the configured test-mode reader at its location', async () => {
    for (const odd of [
      { ...reader(), id: 'tmr_other' },
      { ...reader(), livemode: true },
      { ...reader(), location: 'tml_other' },
      { ...reader(), deleted: true },
      { ...reader(), object: 'terminal.location' },
    ]) {
      api.terminal.readers.retrieve.mockResolvedValueOnce(odd);
      await expect(transport().readerHealth()).rejects.toMatchObject({ code: 'RESPONSE_MISMATCH' });
    }
    for (const odd of [
      { ...reader(), status: 'rebooting' },
      { ...reader(), action: { type: 'set_reader_display', status: 'paused' } },
    ]) {
      api.terminal.readers.retrieve.mockResolvedValueOnce(odd);
      await expect(transport().readerHealth()).rejects.toMatchObject({ code: 'UNSUPPORTED_STATE' });
    }
  });
});
