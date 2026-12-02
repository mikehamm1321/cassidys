import {
  CUSTOMER_MESSAGE_PHONE_DAILY_LIMIT,
  CUSTOMER_MESSAGE_PHONE_WINDOW_MS,
  EnqueueCustomerMessageSchema,
  type EnqueueCustomerMessage,
  type EnqueueCustomerMessageResult,
} from '@cassidys/contracts';
import {
  CustomerMessageStore,
  readCustomerMessageSettings,
  type Db,
  type Executor,
} from '@cassidys/database';
import {
  isUsE164,
  renderCustomerMessage,
  type Clock,
  type IdGen,
  type MessageProvider,
} from '@cassidys/domain';

/**
 * M8-T07 the one call the online intake makes to text a customer about their order.
 *
 * Writes a queue row only when every rule holds: the customer opted in for this order, the
 * shop switched messages on (`locations.settings.customerMessages.enabled`, off by default),
 * a provider is configured, the number is a US number in E.164, and that number has had
 * fewer than 3 texts from this shop in the last 24 hours (anyone can type any number on the
 * website). Otherwise it writes nothing and answers why. Repeating the call (or two at once)
 * leaves one row per order and kind. It never logs: the input holds a phone number.
 */
export class CustomerMessages {
  constructor(
    private readonly deps: {
      db: Db;
      clock: Clock;
      ids: IdGen;
      /** Null or undefined: no provider configured, nothing is queued. */
      provider?: MessageProvider | null;
    },
  ) {}

  /**
   * Queue one message. Pass `executor` (the caller's transaction) for the row to commit with
   * the caller's own write; by default it is written on its own.
   */
  async enqueue(
    input: EnqueueCustomerMessage,
    executor: Executor = this.deps.db,
  ): Promise<EnqueueCustomerMessageResult> {
    const request = EnqueueCustomerMessageSchema.parse(input);
    if (!request.optIn) return { outcome: 'SKIPPED', reason: 'NO_OPT_IN' };
    if (this.deps.provider === undefined || this.deps.provider === null)
      return { outcome: 'SKIPPED', reason: 'NO_PROVIDER' };
    if (!(await readCustomerMessageSettings(executor, request.locationId)).enabled)
      return { outcome: 'SKIPPED', reason: 'SWITCHED_OFF' };
    if (!isUsE164(request.phone)) return { outcome: 'SKIPPED', reason: 'PHONE_NOT_US_E164' };
    const row = await CustomerMessageStore.insertWithinLimit(
      executor,
      {
        id: this.deps.ids.next(),
        locationId: request.locationId,
        orderId: request.orderId,
        kind: request.content.kind,
        phone: request.phone,
        body: renderCustomerMessage(request.shop, request.content),
        now: this.deps.clock.now(),
      },
      { limit: CUSTOMER_MESSAGE_PHONE_DAILY_LIMIT, windowMs: CUSTOMER_MESSAGE_PHONE_WINDOW_MS },
    );
    if (row === null) return { outcome: 'SKIPPED', reason: 'PHONE_DAILY_LIMIT' };
    return row.created
      ? { outcome: 'QUEUED', id: row.id }
      : { outcome: 'ALREADY_QUEUED', id: row.id };
  }
}
