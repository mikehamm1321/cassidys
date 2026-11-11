import {
  CUSTOMER_MESSAGE_ERROR_CODE,
  CUSTOMER_MESSAGE_MAX_LENGTH,
  US_E164_PATTERN,
  type CustomerMessageContent,
  type CustomerMessageShop,
} from '@cassidys/contracts';

/**
 * M8-T07 order texts: the words, the retry schedule and the provider boundary. Pure: the
 * queue lives in the database package, the sender on the hub.
 */

/** A message that would not fit in one plain SMS segment; a bug in a template or its limits. */
export class CustomerMessageTooLongError extends Error {
  constructor(readonly length: number) {
    super(`A customer message must be at most 160 characters (this one: ${String(length)})`);
  }
}

export function isUsE164(phone: string): boolean {
  return US_E164_PATTERN.test(phone);
}

/** $18.42 from 1842 cents. */
function dollars(cents: number): string {
  return `$${String(Math.trunc(cents / 100))}.${String(cents % 100).padStart(2, '0')}`;
}

/** (831) 555-0100 for a US number in E.164; any other number as the shop wrote it. */
function shopPhone(phone: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? `(${us[1] ?? ''}) ${us[2] ?? ''}-${us[3] ?? ''}` : phone;
}

/**
 * "Sat 6:30 PM" in the shop's time zone, built from parts with plain spaces: newer ICU puts a
 * narrow no-break space before PM, which is not a GSM character.
 */
function shortTime(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${part('weekday')} ${part('hour')}:${part('minute')} ${part('dayPeriod').toUpperCase()}`;
}

/**
 * The text of one message. Plain text, no links, at most 160 characters; never a name, an
 * address or the items. The shop's name and phone are parameters; amounts come in cents.
 */
export function renderCustomerMessage(
  shop: CustomerMessageShop,
  content: CustomerMessageContent,
): string {
  const from = shop.name.trim();
  let text: string;
  if (content.kind === 'NOT_TAKEN') {
    const call =
      shop.phone === null ? 'Please call the shop.' : `Please call ${shopPhone(shop.phone)}.`;
    text = `${from}: sorry, we could not take your order. ${call}`;
  } else {
    const order =
      content.displayNumber === null ? 'your order' : `order #${String(content.displayNumber)}`;
    const delivery =
      content.kind === 'ACCEPTED_DELIVERY' ||
      (content.kind === 'ACCEPTED_LATER' && content.fulfillment === 'DELIVERY');
    const amount = dollars(content.totalCents);
    const pay = content.paid
      ? `Paid ${amount}, thank you.`
      : delivery
        ? `Pay ${amount} to the driver.`
        : `Pay ${amount} at pickup.`;
    const when =
      content.kind === 'ACCEPTED_LATER'
        ? ` for ${shortTime(content.readyAt, content.timeZone)}`
        : '';
    text = `${from}: ${order} is in${when}. ${pay}`;
  }
  if (text.length > CUSTOMER_MESSAGE_MAX_LENGTH) throw new CustomerMessageTooLongError(text.length);
  return text;
}

/** Wait before the next try after `attempt` tries (1-based): 5 s, 15 s, 45 s, then every minute. */
export function customerMessageBackoffMs(attempt: number): number {
  if (attempt <= 1) return 5_000;
  if (attempt === 2) return 15_000;
  if (attempt === 3) return 45_000;
  return 60_000;
}

/**
 * The boundary a real SMS provider plugs into. `idempotencyKey` is the queue row's id. No
 * provider is relied on to drop a repeat: the sender never sends a row twice (a send with
 * no answer, or one a crash interrupted, is dropped as OUTCOME_UNKNOWN), so a provider may
 * ignore the key. `retryable` must be true only when the provider plainly did not take it.
 */
export interface MessageProvider {
  send(message: { to: string; body: string; idempotencyKey: string }): Promise<MessageSendResult>;
}

export type MessageSendResult =
  | { ok: true; providerMessageId: string }
  /** `code`: a short code of the provider's, never its text. `retryable`: worth trying again. */
  | { ok: false; code: string; retryable: boolean };

/** A provider error as kept on the row: the code if it is a plain code, else a generic one. */
export function safeMessageErrorCode(code: unknown): string {
  return typeof code === 'string' && CUSTOMER_MESSAGE_ERROR_CODE.test(code)
    ? code
    : 'PROVIDER_ERROR';
}

/** A provider's id as kept on the row; anything that is not a plain id is not kept. */
export function safeProviderMessageId(id: unknown): string | null {
  return typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : null;
}
