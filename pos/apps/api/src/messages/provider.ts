import type { MessageProvider } from '@cassidys/domain';
import type { AppConfig } from '../config';
import { FakeMessageProvider } from './fake-provider';

/**
 * M8-T07b which provider sends order texts on this hub. No real provider is chosen yet (an
 * owner decision: it costs money and sends customers' numbers to another company), so:
 *
 * - a production hub has none, whatever it is configured or handed: nothing is queued,
 *   nothing is sent, and the website never shows its "Text me" box;
 * - anywhere else, the fake (which sends nothing anywhere) only when
 *   `CUSTOMER_MESSAGES_PROVIDER=fake` asks for it, or the one a test hands in.
 *
 * Choosing a real provider means changing this function on purpose, with the review that
 * decision needs (docs/security/PRIVACY.md).
 */
export function messageProviderFor(
  config: Pick<AppConfig, 'NODE_ENV' | 'CUSTOMER_MESSAGES_PROVIDER'>,
  injected?: MessageProvider | null,
): MessageProvider | null {
  if (config.NODE_ENV === 'production') return null;
  if (injected !== undefined) return injected;
  return config.CUSTOMER_MESSAGES_PROVIDER === 'fake' ? new FakeMessageProvider() : null;
}
