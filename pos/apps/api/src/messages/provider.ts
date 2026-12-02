import type { OrderTextsProvider } from '@cassidys/contracts';
import type { MessageProvider } from '@cassidys/domain';
import type { AppConfig } from '../config';
import { FakeMessageProvider } from './fake-provider';
import { TwilioMessageProvider, type TwilioProviderOptions } from './twilio-provider';

/**
 * M8-T07b, Q-65: which provider sends order texts on this hub. Sending customers' numbers to
 * another company is an owner decision (docs/security/PRIVACY.md); the owner chose Twilio.
 *
 * - A production hub has Twilio, and only when `CUSTOMER_MESSAGES_PROVIDER=twilio` with all
 *   its settings present; otherwise none. It never takes the fake or a handed-in provider.
 * - Anywhere else: the provider a test hands in, else Twilio or the fake (which sends
 *   nothing anywhere) when the setting asks for one, else none.
 *
 * Having a provider sends nothing by itself: a text is queued only while the shop's own
 * switch (`customerMessages.enabled`) is on (`CustomerMessages.enqueue`).
 */
export function messageProviderFor(
  config: Pick<
    AppConfig,
    | 'NODE_ENV'
    | 'CUSTOMER_MESSAGES_PROVIDER'
    | 'TWILIO_ACCOUNT_SID'
    | 'TWILIO_API_KEY_SID'
    | 'TWILIO_API_KEY_SECRET'
    | 'TWILIO_FROM'
    | 'TWILIO_MESSAGING_SERVICE_SID'
  >,
  injected?: MessageProvider | null,
  twilio?: TwilioProviderOptions,
): MessageProvider | null {
  if (config.NODE_ENV !== 'production' && injected !== undefined) return injected;
  if (config.CUSTOMER_MESSAGES_PROVIDER === 'twilio') return twilioFor(config, twilio);
  if (config.NODE_ENV === 'production') return null;
  return config.CUSTOMER_MESSAGES_PROVIDER === 'fake' ? new FakeMessageProvider() : null;
}

/**
 * The provider's name for the admin Settings tab, and nothing else about it (never a key, an
 * account or a number). Anything that is not Twilio is a stand-in that sends nothing
 * anywhere: the fake, or a test's own; a production hub never has one (`messageProviderFor`).
 */
export function messageProviderName(
  provider: MessageProvider | null | undefined,
): OrderTextsProvider {
  if (provider === null || provider === undefined) return 'NONE';
  return provider instanceof TwilioMessageProvider ? 'TWILIO' : 'FAKE';
}

/** Twilio only when every setting is there (the configuration check refuses less anyway). */
function twilioFor(
  config: Parameters<typeof messageProviderFor>[0],
  options: TwilioProviderOptions | undefined,
): MessageProvider | null {
  const { TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET } = config;
  if (
    TWILIO_ACCOUNT_SID === undefined ||
    TWILIO_API_KEY_SID === undefined ||
    TWILIO_API_KEY_SECRET === undefined ||
    (config.TWILIO_FROM === undefined) === (config.TWILIO_MESSAGING_SERVICE_SID === undefined)
  )
    return null;
  return new TwilioMessageProvider(
    {
      accountSid: TWILIO_ACCOUNT_SID,
      apiKeySid: TWILIO_API_KEY_SID,
      apiKeySecret: TWILIO_API_KEY_SECRET,
      from: config.TWILIO_FROM,
      messagingServiceSid: config.TWILIO_MESSAGING_SERVICE_SID,
    },
    options,
  );
}
