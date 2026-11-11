import type { MessageProvider, MessageSendResult } from '@cassidys/domain';

/**
 * Q-65 order texts through Twilio's Messages API. Plain `fetch` (injected, so tests never
 * reach the network), no SDK: the request is small and an SDK's errors and logs can quote
 * the customer's number.
 *
 * What never leaves this file: the number, the text, the key secret and Twilio's own error
 * text (its `message` field quotes the number). The caller gets only the result shape the
 * sender already understands: a message id, or a short code and whether to try again.
 *
 * Every point below marked ASSUMPTION (Twilio API) was written from memory, not checked
 * against Twilio's documentation; each must be checked before go-live.
 */

/** The fixed address. HTTPS only; never configurable, so the key cannot be sent elsewhere. */
// ASSUMPTION (Twilio API) A1: the endpoint is
// POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json
const TWILIO_API_ORIGIN = 'https://api.twilio.com';

// ASSUMPTION (Twilio API) A2: ids are two letters and 32 lowercase hex characters: AC account,
// SK API key, MG messaging service, SM/MM message.
export const TWILIO_ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
export const TWILIO_API_KEY_SID = /^SK[0-9a-f]{32}$/;
export const TWILIO_MESSAGING_SERVICE_SID = /^MG[0-9a-f]{32}$/;
const TWILIO_MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;
/** The shop's own sending number, in E.164. */
export const TWILIO_FROM_NUMBER = /^\+[1-9]\d{6,14}$/;

/**
 * A Twilio error code that means "this message will never go out as it is": named codes
 * the shop's records can be read by. Any other 4xx keeps its number (`TWILIO_21xxx`).
 */
// ASSUMPTION (Twilio API) A3: these error numbers and their meanings.
const FINAL_CODES: Readonly<Record<number, string>> = {
  21211: 'TWILIO_INVALID_NUMBER', // the To number is not a valid phone number
  21614: 'TWILIO_NOT_MOBILE', // the To number cannot receive texts (e.g. a landline)
  21612: 'TWILIO_UNREACHABLE', // Twilio cannot route to the To number
  21408: 'TWILIO_REGION_BLOCKED', // sending to that region is not enabled on the account
  21610: 'TWILIO_UNSUBSCRIBED', // the customer texted STOP to the shop's number
  21212: 'TWILIO_SENDER_REFUSED', // the From number is not valid
  21606: 'TWILIO_SENDER_REFUSED', // the From number is not one of the account's SMS numbers
  21660: 'TWILIO_SENDER_REFUSED', // the From number belongs to another account
  30034: 'TWILIO_SENDER_UNREGISTERED', // the number is not registered for A2P 10DLC
  20003: 'TWILIO_AUTH_FAILED', // the API key or its secret is wrong or revoked
};

export interface TwilioProviderConfig {
  accountSid: string;
  apiKeySid: string;
  apiKeySecret: string;
  /** Exactly one of the two: the shop's number, or a messaging service that picks it. */
  from?: string | undefined;
  messagingServiceSid?: string | undefined;
}

export interface TwilioProviderOptions {
  /** Injected so tests use a stub and nothing reaches Twilio. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Give up on one request after this long. Below the sender's own 20 s timeout on purpose. */
  timeoutMs?: number;
}

/** A refusal at construction: names the setting, never echoes its value. */
export class TwilioConfigError extends Error {
  override readonly name = 'TwilioConfigError';
}

export class TwilioMessageProvider implements MessageProvider {
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly url: string;
  private readonly authorization: string;
  private readonly sender: readonly [string, string];

  constructor(config: TwilioProviderConfig, options: TwilioProviderOptions = {}) {
    if (!TWILIO_ACCOUNT_SID.test(config.accountSid))
      throw new TwilioConfigError('TWILIO_ACCOUNT_SID is not a Twilio account id');
    if (!TWILIO_API_KEY_SID.test(config.apiKeySid))
      throw new TwilioConfigError('TWILIO_API_KEY_SID is not a Twilio API key id');
    if (config.apiKeySecret.length < 16 || /\s/.test(config.apiKeySecret))
      throw new TwilioConfigError('TWILIO_API_KEY_SECRET is not a Twilio API key secret');
    const from = config.from;
    const service = config.messagingServiceSid;
    if ((from === undefined) === (service === undefined))
      throw new TwilioConfigError(
        'set exactly one of TWILIO_FROM and TWILIO_MESSAGING_SERVICE_SID',
      );
    if (from !== undefined && !TWILIO_FROM_NUMBER.test(from))
      throw new TwilioConfigError('TWILIO_FROM is not a phone number in +1… form');
    if (service !== undefined && !TWILIO_MESSAGING_SERVICE_SID.test(service))
      throw new TwilioConfigError('TWILIO_MESSAGING_SERVICE_SID is not a messaging service id');

    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.url = `${TWILIO_API_ORIGIN}/2010-04-01/Accounts/${config.accountSid}/Messages.json`;
    // ASSUMPTION (Twilio API) A4: HTTP Basic with the API key's SID as the user and its
    // secret as the password is accepted for this account's Messages resource.
    this.authorization = `Basic ${Buffer.from(`${config.apiKeySid}:${config.apiKeySecret}`).toString('base64')}`;
    // ASSUMPTION (Twilio API) A5: form fields `To`, `Body`, and `From` or `MessagingServiceSid`.
    this.sender = from !== undefined ? ['From', from] : ['MessagingServiceSid', service ?? ''];
  }

  async send(message: {
    to: string;
    body: string;
    idempotencyKey: string;
  }): Promise<MessageSendResult> {
    const form = new URLSearchParams();
    form.set('To', message.to);
    form.set(this.sender[0], this.sender[1]);
    form.set('Body', message.body);

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetch(this.url, {
        method: 'POST',
        headers: {
          Authorization: this.authorization,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          // ASSUMPTION (Twilio API) A6: Twilio drops a repeated create that carries the same
          // `I-Twilio-Idempotency-Token` header. NOT CONFIRMED: Twilio documents this header
          // on the webhooks it sends; whether its Messages API honours it on requests must be
          // checked. If it does not, a send retried after a timeout can text a customer twice.
          'I-Twilio-Idempotency-Token': message.idempotencyKey,
        },
        body: form.toString(),
        // A redirect would carry the Authorization header somewhere we did not choose.
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      // The error's text is not kept: it can quote the request. A redirect refused by fetch
      // lands here too (a TypeError, indistinguishable from a dropped connection).
      // Lead's decision (2026-11-11): at most once. With no answer nobody knows whether
      // Twilio took the text, and its Messages API has no confirmed duplicate guard (A6), so
      // sending again could text the customer twice. A text that may be missing is the
      // smaller harm: the customer's order page still shows the answer.
      return controller.signal.aborted
        ? { ok: false, code: 'TWILIO_TIMEOUT_OUTCOME_UNKNOWN', retryable: false }
        : { ok: false, code: 'TWILIO_NETWORK_OUTCOME_UNKNOWN', retryable: false };
    } finally {
      clearTimeout(timer);
    }
    return this.answer(response, controller);
  }

  /** Map Twilio's answer to the sender's result. Reads only `sid` and the numeric `code`. */
  private async answer(
    response: Response,
    controller: AbortController,
  ): Promise<MessageSendResult> {
    const status = response.status;
    // A redirect that reached us anyway (a stub, or a fetch without redirect: 'error' support).
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400))
      return { ok: false, code: 'TWILIO_REDIRECT_REFUSED', retryable: false };
    if (status === 429) return { ok: false, code: 'TWILIO_RATE_LIMITED', retryable: true };
    if (status >= 500) return { ok: false, code: 'TWILIO_UNAVAILABLE', retryable: true };
    if (status === 408) return { ok: false, code: 'TWILIO_TIMEOUT', retryable: true };

    const json = await this.readJson(response, controller);
    if (status >= 200 && status < 300) {
      // ASSUMPTION (Twilio API) A7: a created message answers 201 with JSON holding `sid`.
      const sid = json?.sid;
      // Accepted by Twilio either way: a retry could text the customer twice, so this is a
      // success even when the id is not one we recognise (kept as UNKNOWN).
      return {
        ok: true,
        providerMessageId:
          typeof sid === 'string' && TWILIO_MESSAGE_SID.test(sid) ? sid : 'UNKNOWN',
      };
    }

    // ASSUMPTION (Twilio API) A8: an error answers JSON with a numeric `code` (and a
    // `message` we never read); 401 and 403 mean the key was refused.
    const code = json?.code;
    if (typeof code === 'number' && Number.isInteger(code)) {
      const named = FINAL_CODES[code];
      if (named !== undefined) return { ok: false, code: named, retryable: false };
      // ASSUMPTION (Twilio API) A9: Twilio's 20429 is its "too many requests" code.
      if (code === 20429) return { ok: false, code: 'TWILIO_RATE_LIMITED', retryable: true };
      if (code > 0 && code < 1_000_000)
        return { ok: false, code: `TWILIO_${String(code)}`, retryable: false };
    }
    if (status === 401 || status === 403)
      return { ok: false, code: 'TWILIO_AUTH_FAILED', retryable: false };
    return { ok: false, code: `TWILIO_HTTP_${String(status)}`, retryable: false };
  }

  /** The answer's JSON object, or null. Bounded by the same timeout as the request. */
  private async readJson(
    response: Response,
    controller: AbortController,
  ): Promise<{ sid?: unknown; code?: unknown } | null> {
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);
    try {
      const parsed: unknown = await response.json();
      return typeof parsed === 'object' && parsed !== null ? parsed : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
