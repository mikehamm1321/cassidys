import type { CardReaderStatus, ProviderBinding } from '@cassidys/contracts';
import { CardRefundGateway, PaymentCheckoutGateway, type Db } from '@cassidys/database';
import type { Clock, IdGen } from '@cassidys/domain';
import {
  StripeSandboxTransport,
  STRIPE_OPERATION_VERSION,
  STRIPE_REFUND_VERSION,
  type PaymentOperationTransport,
} from '@cassidys/payments';
import type { AppConfig } from '../config';

/**
 * Card payments for this hub (M6-T03a2b5b): the configured Stripe Terminal TEST
 * sandbox binding, a gateway that resolves saved attempts to their ORIGINAL
 * binding and adapter version, and nothing at all when CARD_PAYMENTS is off.
 *
 * The resolver only answers for the exact configured binding and the pinned
 * operation version. An attempt saved under another account, reader or version
 * gets no adapter, so the gateway reports CONFIGURATION_REQUIRED instead of
 * silently switching it to today's default (PAYMENTS_SPEC provider portability).
 */
export interface CardPayments {
  /** The binding new card attempts on this hub are created with. */
  binding: ProviderBinding;
  adapterVersion: string;
  gateway: PaymentCheckoutGateway;
  /** M6-T09: refunds of payments captured on this hub's own Stripe account. */
  refunds: CardRefundGateway;
  /**
   * The configured reader for the header light, asked at most once per
   * READER_STATUS_TTL_MS however many terminals poll (failures too: UNKNOWN).
   */
  readerStatus(): Promise<CardReaderStatus>;
}

/** How long one reader read answers every terminal's header light. */
export const READER_STATUS_TTL_MS = 15_000;

export type TransportFactory = (
  key: string,
  binding: ProviderBinding,
  clock: Clock,
) => PaymentOperationTransport;

const stripeSandbox: TransportFactory = (key, binding, clock) =>
  new StripeSandboxTransport(key, binding, clock);

function sameBinding(a: ProviderBinding, b: ProviderBinding): boolean {
  return (
    a.provider === b.provider &&
    a.environment === b.environment &&
    a.accountId === b.accountId &&
    a.terminalLocationId === b.terminalLocationId &&
    a.readerId === b.readerId
  );
}

export function cardPayments(
  config: AppConfig,
  db: Db | undefined,
  clock: Clock,
  ids: IdGen,
  factory: TransportFactory = stripeSandbox,
): CardPayments | undefined {
  if (config.CARD_PAYMENTS !== 'sandbox' || db === undefined) return undefined;
  const key = config.STRIPE_RESTRICTED_KEY;
  const { STRIPE_ACCOUNT_ID, STRIPE_TERMINAL_LOCATION_ID, STRIPE_READER_ID } = config;
  // loadConfig already requires these together; this keeps the types honest.
  if (
    key === undefined ||
    STRIPE_ACCOUNT_ID === undefined ||
    STRIPE_TERMINAL_LOCATION_ID === undefined ||
    STRIPE_READER_ID === undefined
  )
    return undefined;
  const binding: ProviderBinding = {
    provider: 'stripe',
    environment: 'TEST',
    accountId: STRIPE_ACCOUNT_ID,
    terminalLocationId: STRIPE_TERMINAL_LOCATION_ID,
    readerId: STRIPE_READER_ID,
  };
  let transport: PaymentOperationTransport | undefined;
  const shared = () => (transport ??= factory(key, binding, clock));
  const gateway = new PaymentCheckoutGateway(db, clock, ids, (saved, adapterVersion) => {
    if (!sameBinding(saved, binding)) return null;
    if (adapterVersion !== undefined && adapterVersion !== STRIPE_OPERATION_VERSION) return null;
    return { adapterVersion: STRIPE_OPERATION_VERSION, transport: shared() };
  });
  // A refund needs only the payment's account: the reader or Terminal location it was taken
  // on may have changed since. Another account, or another refund version, is not ours.
  const refunds = new CardRefundGateway(db, clock, ids, (saved, adapterVersion) => {
    if (
      saved.provider !== binding.provider ||
      saved.environment !== binding.environment ||
      saved.accountId !== binding.accountId
    )
      return null;
    if (adapterVersion !== undefined && adapterVersion !== STRIPE_REFUND_VERSION) return null;
    return { adapterVersion: STRIPE_REFUND_VERSION, transport: shared() };
  });
  let cached: { at: number; status: CardReaderStatus } | undefined;
  let inFlight: Promise<CardReaderStatus> | undefined;
  const readerStatus = (): Promise<CardReaderStatus> => {
    const now = clock.now().getTime();
    if (cached && now - cached.at < READER_STATUS_TTL_MS && now >= cached.at)
      return Promise.resolve(cached.status);
    inFlight ??= (async () => {
      const checkedAt = clock.now();
      let state: CardReaderStatus['state'] = 'UNKNOWN';
      try {
        const reader = shared();
        if (reader.readerHealth !== undefined) {
          const health = await reader.readerHealth();
          // Busy also while an open card payment holds the hub's claim on the reader
          // (after a decline Stripe shows no action, but a new payment would wait).
          state =
            health.status === 'OFFLINE'
              ? 'OFFLINE'
              : health.busy || (await gateway.readerHeld(binding))
                ? 'BUSY'
                : 'ONLINE';
        }
      } catch {
        // Provider and database details never reach the terminal; the light says unknown.
      }
      const status: CardReaderStatus = { state, checkedAt: checkedAt.toISOString() };
      cached = { at: checkedAt.getTime(), status };
      return status;
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
  return { binding, adapterVersion: STRIPE_OPERATION_VERSION, gateway, refunds, readerStatus };
}
