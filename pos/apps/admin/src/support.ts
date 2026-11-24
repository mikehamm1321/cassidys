import { buildVersion, createHubSend, createSupportReporter } from '@cassidys/ui/support-reporter';
import { version } from '../package.json';
import { deviceToken } from './api/session';

/**
 * Support S0: the back office tells the hub when it crashes, hits an error or freezes, and
 * checks in every 30 seconds. Invisible to staff.
 */
export const supportReporter = createSupportReporter({
  app: 'ADMIN',
  appVersion: buildVersion(version, import.meta.url),
  send: createHubSend({ deviceToken }),
  screen: () => 'back-office',
  deviceToken,
  hubUrl: window.location.origin,
});
