import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig } from '../src/config';
import { REDACT_PATHS } from '../src/logging';
import { FakeMessageProvider } from '../src/messages';
import { messageProviderFor } from '../src/messages/provider';
import {
  TwilioConfigError,
  TwilioMessageProvider,
  type TwilioProviderConfig,
} from '../src/messages/twilio-provider';

/**
 * Q-65 the Twilio provider, against a stubbed fetch only: no account, no key, no request
 * ever leaves this PC. Every value below is synthetic.
 */
const ACCOUNT = `AC${'1'.repeat(32)}`;
const KEY = `SK${'2'.repeat(32)}`;
const SECRET = 'SyntheticTwilioKeySecret0000abcd'; // secret-scan: allow
const SERVICE = `MG${'3'.repeat(32)}`;
const FROM = '+18315550100';
const TO = '+18315550199';
const BODY = "Cassidy's Pizza: order #12 is in. Pay $18.42 at pickup.";
const KEY_ID = 'msg_0001';
const MESSAGE_SID = `SM${'a'.repeat(32)}`;

const CONFIG: TwilioProviderConfig = {
  accountSid: ACCOUNT,
  apiKeySid: KEY,
  apiKeySecret: SECRET,
  from: FROM,
};

interface Call {
  url: string;
  init: RequestInit;
}

/** The request's form body as text (the provider always sends a string). */
function bodyOf(init: RequestInit | undefined): string {
  const body = init?.body;
  if (typeof body !== 'string') throw new Error('expected a string body');
  return body;
}

/** A fetch that answers `respond` and records what it was asked. */
function stub(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = vi.fn((input: string, init?: RequestInit) => {
    const call = { url: input, init: init ?? {} };
    calls.push(call);
    return Promise.resolve(respond(call));
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Twilio's error answers quote the number in `message`; none of it may come back out. */
function twilioError(status: number, code: number): Response {
  return json(status, {
    code,
    message: `The 'To' number ${TO} is not valid. Body was: ${BODY}`,
    more_info: `https://www.twilio.com/docs/errors/${String(code)}`,
    status,
  });
}

async function sendWith(response: Response | (() => Promise<Response>), config = CONFIG) {
  const { fetch, calls } = stub(() => (typeof response === 'function' ? response() : response));
  const provider = new TwilioMessageProvider(config, { fetch, timeoutMs: 50 });
  const result = await provider.send({ to: TO, body: BODY, idempotencyKey: KEY_ID });
  return { result, calls };
}

function expectNothingPrivate(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of [
    TO,
    TO.slice(2),
    BODY,
    SECRET,
    Buffer.from(`${KEY}:${SECRET}`).toString('base64'),
  ])
    expect(text).not.toContain(secret);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the request Twilio receives (Q-65)', () => {
  it('posts the form to the account Messages URL, the secret only in Authorization', async () => {
    const { result, calls } = await sendWith(json(201, { sid: MESSAGE_SID, status: 'queued' }));
    expect(result).toEqual({ ok: true, providerMessageId: MESSAGE_SID });
    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls as [Call];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`,
    );
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    // No unverified duplicate-guard header: a text is sent at most once instead.
    expect(headers.get('i-twilio-idempotency-token')).toBeNull();
    expect([...headers.keys()].sort()).toEqual(['accept', 'authorization', 'content-type']);
    const form = new URLSearchParams(bodyOf(init));
    expect([...form.keys()].sort()).toEqual(['Body', 'From', 'To']);
    expect(form.get('To')).toBe(TO);
    expect(form.get('From')).toBe(FROM);
    expect(form.get('Body')).toBe(BODY);
    // The secret appears nowhere but the Authorization header.
    expect(url).not.toContain(SECRET);
    expect(bodyOf(init)).not.toContain(SECRET);
    for (const [name, value] of headers)
      if (name !== 'authorization') expect(value).not.toContain(SECRET);
  });

  it('sends a messaging service instead of a number when that is configured', async () => {
    const { calls } = await sendWith(json(201, { sid: MESSAGE_SID }), {
      ...CONFIG,
      from: undefined,
      messagingServiceSid: SERVICE,
    });
    const form = new URLSearchParams(bodyOf(calls[0]?.init));
    expect(form.get('MessagingServiceSid')).toBe(SERVICE);
    expect(form.has('From')).toBe(false);
  });

  it('the row id is not sent to Twilio in any form', async () => {
    const { calls } = await sendWith(json(201, { sid: MESSAGE_SID }));
    const [{ url, init }] = calls as [Call];
    expect(url).not.toContain(KEY_ID);
    expect(bodyOf(init)).not.toContain(KEY_ID);
    for (const [, value] of new Headers(init.headers)) expect(value).not.toContain(KEY_ID);
  });
});

describe("Twilio's answers, as the sender's results (Q-65)", () => {
  it('accepted with an id it does not recognise: still sent, never retried', async () => {
    const { result } = await sendWith(json(201, { sid: 'not a sid' }));
    expect(result).toEqual({ ok: true, providerMessageId: 'UNKNOWN' });
    const empty = await sendWith(new Response('', { status: 201 }));
    expect(empty.result).toEqual({ ok: true, providerMessageId: 'UNKNOWN' });
  });

  it.each([
    [429, 20429, 'TWILIO_RATE_LIMITED'],
    [500, 20500, 'TWILIO_UNAVAILABLE'],
    [503, 20503, 'TWILIO_UNAVAILABLE'],
    [400, 20429, 'TWILIO_RATE_LIMITED'],
    // Twilio answered that it timed out reading the request: nothing was created.
    [408, 20408, 'TWILIO_TIMEOUT'],
  ])('retryable: HTTP %i (code %i) is %s', async (status, code, expected) => {
    const { result } = await sendWith(twilioError(status, code));
    expect(result).toEqual({ ok: false, code: expected, retryable: true });
    expectNothingPrivate(result);
  });

  it.each([
    [400, 21211, 'TWILIO_INVALID_NUMBER'],
    [400, 21614, 'TWILIO_NOT_MOBILE'],
    [400, 21612, 'TWILIO_UNREACHABLE'],
    [400, 21408, 'TWILIO_REGION_BLOCKED'],
    [400, 21610, 'TWILIO_UNSUBSCRIBED'],
    [400, 21606, 'TWILIO_SENDER_REFUSED'],
    [400, 21212, 'TWILIO_SENDER_REFUSED'],
    [400, 21660, 'TWILIO_SENDER_REFUSED'],
    [400, 30034, 'TWILIO_SENDER_UNREGISTERED'],
    [401, 20003, 'TWILIO_AUTH_FAILED'],
    [400, 21617, 'TWILIO_21617'],
  ])('refused for good: HTTP %i (code %i) is %s', async (status, code, expected) => {
    const { result } = await sendWith(twilioError(status, code));
    expect(result).toEqual({ ok: false, code: expected, retryable: false });
    expectNothingPrivate(result);
  });

  it('an error without a usable code keeps only the HTTP status', async () => {
    expect((await sendWith(new Response('<html>nope</html>', { status: 403 }))).result).toEqual({
      ok: false,
      code: 'TWILIO_AUTH_FAILED',
      retryable: false,
    });
    expect((await sendWith(json(404, { code: 'oops', message: TO }))).result).toEqual({
      ok: false,
      code: 'TWILIO_HTTP_404',
      retryable: false,
    });
  });

  it('every code is a plain short code', async () => {
    for (const response of [
      twilioError(400, 999_999),
      twilioError(400, 21610),
      json(418, {}),
      twilioError(502, 1),
    ]) {
      const { result } = await sendWith(response);
      if (!result.ok) expect(result.code).toMatch(/^[A-Z0-9_]{1,40}$/);
    }
  });

  it('a redirect is refused, never followed', async () => {
    const { result } = await sendWith(
      new Response(null, { status: 307, headers: { Location: 'https://elsewhere.example/' } }),
    );
    expect(result).toEqual({ ok: false, code: 'TWILIO_REDIRECT_REFUSED', retryable: false });
  });

  it('a network failure (or a redirect fetch refused) is never sent again: nobody knows if it went', async () => {
    const { fetch } = stub(() => {
      throw new TypeError(`fetch failed for ${TO} with ${SECRET}: redirect mode is set to error`);
    });
    const provider = new TwilioMessageProvider(CONFIG, { fetch });
    const result = await provider.send({ to: TO, body: BODY, idempotencyKey: KEY_ID });
    expect(result).toEqual({
      ok: false,
      code: 'TWILIO_NETWORK_OUTCOME_UNKNOWN',
      retryable: false,
    });
    expectNothingPrivate(result);
  });

  it('no answer within the timeout: the request is aborted and never sent again', async () => {
    let signal: AbortSignal | null | undefined;
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal;
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    ) as unknown as typeof globalThis.fetch;
    const provider = new TwilioMessageProvider(CONFIG, { fetch, timeoutMs: 20 });
    const result = await provider.send({ to: TO, body: BODY, idempotencyKey: KEY_ID });
    expect(result).toEqual({
      ok: false,
      code: 'TWILIO_TIMEOUT_OUTCOME_UNKNOWN',
      retryable: false,
    });
    expect(signal?.aborted).toBe(true);
  });

  it('one deadline covers the whole request: 201 headers and a body that stalls end at it', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      // The headers come after 20 ms; the body starts, then never finishes and ignores the abort.
      const fetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            signal = init?.signal;
            setTimeout(() => {
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{"sid":"SM'));
                },
              });
              resolve(new Response(body, { status: 201 }));
            }, 20);
          }),
      ) as unknown as typeof globalThis.fetch;
      const provider = new TwilioMessageProvider(CONFIG, { fetch, timeoutMs: 30 });
      let result: unknown;
      void provider.send({ to: TO, body: BODY, idempotencyKey: KEY_ID }).then((r) => {
        result = r;
      });
      await vi.advanceTimersByTimeAsync(29);
      expect(result).toBeUndefined();
      // 30 ms from the start, not 30 ms from the headers.
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({
        ok: false,
        code: 'TWILIO_TIMEOUT_OUTCOME_UNKNOWN',
        retryable: false,
      });
      expect(signal?.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the whole request is given 15 s by default, inside the sender`s 20 s', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(
        () => new Promise<Response>(() => undefined),
      ) as unknown as typeof globalThis.fetch;
      const provider = new TwilioMessageProvider(CONFIG, { fetch });
      let result: unknown;
      void provider.send({ to: TO, body: BODY, idempotencyKey: KEY_ID }).then((r) => {
        result = r;
      });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ code: 'TWILIO_TIMEOUT_OUTCOME_UNKNOWN', retryable: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never throws and never writes to the console, whatever comes back', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const answers: (() => Promise<Response>)[] = [
      () => Promise.resolve(twilioError(400, 21211)),
      () => Promise.resolve(new Response('not json', { status: 400 })),
      () => Promise.resolve(json(500, { message: TO })),
      () => Promise.reject(new Error(`boom ${TO} ${BODY} ${SECRET}`)),
    ];
    for (const answer of answers) {
      const { result } = await sendWith(answer);
      expect(result.ok).toBe(false);
      expectNothingPrivate(result);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('building the provider (Q-65)', () => {
  it('refuses bad settings without echoing them', () => {
    const bad: TwilioProviderConfig[] = [
      { ...CONFIG, accountSid: 'AC123' },
      { ...CONFIG, apiKeySid: ACCOUNT },
      { ...CONFIG, apiKeySecret: 'short' },
      { ...CONFIG, from: undefined },
      { ...CONFIG, messagingServiceSid: SERVICE },
      { ...CONFIG, from: '831-555-0100' },
      { ...CONFIG, from: undefined, messagingServiceSid: 'MG1' },
    ];
    for (const config of bad) {
      let caught: unknown;
      try {
        new TwilioMessageProvider(config);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TwilioConfigError);
      expectNothingPrivate((caught as Error).message);
      expect((caught as Error).message).not.toContain('short');
    }
  });

  it('keeps the secret off its own enumerable state (a logged provider shows no secret)', () => {
    const provider = new TwilioMessageProvider(CONFIG, { fetch: stub(() => json(201, {})).fetch });
    expect(JSON.stringify(Object.keys(provider))).not.toContain(SECRET);
    // The header value is held, base64'd: redaction covers `authorization` in log objects.
    expect(REDACT_PATHS).toContain('authorization');
    expect(REDACT_PATHS).toContain('TWILIO_API_KEY_SECRET');
    expect(REDACT_PATHS).toContain('*.apiKeySecret');
  });
});

const TWILIO_ENV = {
  CUSTOMER_MESSAGES_PROVIDER: 'twilio',
  TWILIO_ACCOUNT_SID: ACCOUNT,
  TWILIO_API_KEY_SID: KEY,
  TWILIO_API_KEY_SECRET: SECRET, // secret-scan: allow
  TWILIO_FROM: FROM,
} as const;

function problems(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

describe('Twilio settings (Q-65)', () => {
  it('a complete set loads, in development and on a production hub', () => {
    for (const NODE_ENV of ['development', 'production'] as const) {
      const config = loadConfig({ NODE_ENV, ...TWILIO_ENV });
      const provider = messageProviderFor(config, undefined, {
        fetch: stub(() => json(201, {})).fetch,
      });
      expect(provider).toBeInstanceOf(TwilioMessageProvider);
    }
    expect(
      loadConfig({ ...TWILIO_ENV, TWILIO_FROM: undefined, TWILIO_MESSAGING_SERVICE_SID: SERVICE })
        .TWILIO_MESSAGING_SERVICE_SID,
    ).toBe(SERVICE);
  });

  it.each(['TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET'] as const)(
    'refused without %s',
    (key) => {
      const found = problems({ NODE_ENV: 'production', ...TWILIO_ENV, [key]: undefined });
      expect(found).toEqual([`CUSTOMER_MESSAGES_PROVIDER: twilio needs ${key}`]);
    },
  );

  it('refused with neither, or both, of a number and a messaging service', () => {
    const neither = problems({ ...TWILIO_ENV, TWILIO_FROM: undefined });
    const both = problems({ ...TWILIO_ENV, TWILIO_MESSAGING_SERVICE_SID: SERVICE });
    for (const found of [neither, both])
      expect(found).toEqual([
        'CUSTOMER_MESSAGES_PROVIDER: twilio needs exactly one of TWILIO_FROM and TWILIO_MESSAGING_SERVICE_SID',
      ]);
  });

  it('malformed values are named, never echoed', () => {
    const found = problems({
      ...TWILIO_ENV,
      TWILIO_ACCOUNT_SID: 'AC-wrong',
      TWILIO_API_KEY_SECRET: 'has a space in it ok', // secret-scan: allow (a fake, malformed value)
      TWILIO_FROM: '8315550100',
    });
    expect(found.map((p) => p.split(':')[0]).sort()).toEqual([
      'TWILIO_ACCOUNT_SID',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_FROM',
    ]);
    expect(found.join('\n')).not.toMatch(/AC-wrong|has a space|8315550100/);
  });

  it('the Twilio settings alone choose nothing; the fake stays refused in production', () => {
    const { CUSTOMER_MESSAGES_PROVIDER: _ignored, ...settingsOnly } = TWILIO_ENV;
    expect(messageProviderFor(loadConfig({ NODE_ENV: 'production', ...settingsOnly }))).toBeNull();
    expect(problems({ NODE_ENV: 'production', CUSTOMER_MESSAGES_PROVIDER: 'fake' })).toHaveLength(
      1,
    );
  });

  it('a production hub ignores a handed-in provider, Twilio or not', () => {
    const config = loadConfig({ NODE_ENV: 'production', ...TWILIO_ENV });
    const fake = new FakeMessageProvider();
    expect(messageProviderFor(config, fake)).toBeInstanceOf(TwilioMessageProvider);
    // Even if the configuration check were bypassed with an incomplete set.
    expect(messageProviderFor({ ...config, TWILIO_API_KEY_SECRET: undefined }, fake)).toBeNull();
  });
});
