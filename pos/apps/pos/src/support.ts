import { buildVersion, createHubSend, createSupportReporter } from '@cassidys/ui/support-reporter';
import { version } from '../package.json';
import { deviceToken } from './api/session';

/**
 * Support S0: this terminal tells the hub when it crashes, hits an error or freezes, and checks
 * in every 30 seconds. Invisible to staff. The device token is the one pairing gave this
 * terminal; nothing else is sent with it.
 */
export const supportReporter = createSupportReporter({
  app: 'POS',
  appVersion: buildVersion(version, import.meta.url),
  send: createHubSend({ deviceToken }),
  screen: () => 'order',
  deviceToken,
  hubUrl: window.location.origin,
});
