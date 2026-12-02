import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import type { PaymentOperationTransport, ReaderHealth } from '@cassidys/payments';
import { fakeClock } from '@cassidys/testing';
import { loadConfig } from '../src/config';
import { cardPayments, READER_STATUS_TTL_MS } from '../src/payments/card';

const SANDBOX = loadConfig({
  NODE_ENV: 'test',
  LOCATION_ID: 'card_reader',
  CARD_PAYMENTS: 'sandbox',
  STRIPE_RESTRICTED_KEY: 'rk_test_SyntheticCardReader', // secret-scan: allow
  STRIPE_ACCOUNT_ID: 'acct_SyntheticCardReader',
  STRIPE_TERMINAL_LOCATION_ID: 'tml_SyntheticCardReader',
  STRIPE_READER_ID: 'tmr_SyntheticCardReader',
});
// readerStatus() reads the transport and the gateway's claim lookup (stubbed per test).
const db = {} as Db;

function setup(readerHealth?: () => Promise<ReaderHealth>, held = false) {
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const transport: PaymentOperationTransport = {
    execute: () => Promise.reject(new Error('not used')),
    observeIntent: () => Promise.reject(new Error('not used')),
    observeReader: () => Promise.reject(new Error('not used')),
    ...(readerHealth ? { readerHealth } : {}),
  };
  const factory = vi.fn(() => transport);
  const cards = cardPayments(SANDBOX, db, clock, systemIdGen, factory);
  if (cards === undefined) throw new Error('card payments did not configure');
  const readerHeld = vi.spyOn(cards.gateway, 'readerHeld').mockResolvedValue(held);
  return { cards, clock, factory, readerHeld };
}

describe('card reader status for the header light (M6-T05d)', () => {
  it('maps the reader to ONLINE, BUSY or OFFLINE', async () => {
    for (const [health, state] of [
      [{ status: 'ONLINE', busy: false }, 'ONLINE'],
      [{ status: 'ONLINE', busy: true }, 'BUSY'],
      [{ status: 'OFFLINE', busy: false }, 'OFFLINE'],
    ] as const) {
      const { cards } = setup(() => Promise.resolve(health));
      expect(await cards.readerStatus()).toEqual({
        state,
        checkedAt: '2026-11-11T19:00:00.000Z',
      });
    }
  });

  it('says BUSY while an open card payment holds the reader, even with no reader action', async () => {
    const { cards, readerHeld } = setup(
      () => Promise.resolve({ status: 'ONLINE', busy: false }),
      true,
    );
    expect((await cards.readerStatus()).state).toBe('BUSY');
    expect(readerHeld).toHaveBeenCalledWith(cards.binding);
  });

  it('says UNKNOWN, without details, when the claim lookup fails', async () => {
    const { cards, readerHeld } = setup(() => Promise.resolve({ status: 'ONLINE', busy: false }));
    readerHeld.mockRejectedValueOnce(new Error('relation does not exist'));
    expect(await cards.readerStatus()).toEqual({
      state: 'UNKNOWN',
      checkedAt: '2026-11-11T19:00:00.000Z',
    });
  });

  it('asks Stripe at most once per cache window however many terminals poll, failures included', async () => {
    let fail = true;
    const read = vi.fn(() =>
      fail
        ? Promise.reject(new Error('stripe said no: rk_test_should_not_leak')) // secret-scan: allow
        : Promise.resolve<ReaderHealth>({ status: 'ONLINE', busy: false }),
    );
    const { cards, clock } = setup(read);
    const first = await Promise.all([cards.readerStatus(), cards.readerStatus()]);
    expect(read).toHaveBeenCalledTimes(1);
    // A failure is UNKNOWN, without provider details, and is cached too.
    expect(first).toEqual([
      { state: 'UNKNOWN', checkedAt: '2026-11-11T19:00:00.000Z' },
      { state: 'UNKNOWN', checkedAt: '2026-11-11T19:00:00.000Z' },
    ]);
    fail = false;
    clock.advance(READER_STATUS_TTL_MS - 1);
    expect((await cards.readerStatus()).state).toBe('UNKNOWN');
    expect(read).toHaveBeenCalledTimes(1);
    clock.advance(1);
    expect(await cards.readerStatus()).toEqual({
      state: 'ONLINE',
      checkedAt: '2026-11-11T19:00:15.000Z',
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('answers UNKNOWN when the transport cannot read the reader', async () => {
    const { cards } = setup();
    expect((await cards.readerStatus()).state).toBe('UNKNOWN');
  });
});
