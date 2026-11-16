import { buildVersion, createHubSend, createSupportReporter } from '@cassidys/ui/support-reporter';
import { version } from '../package.json';
import { DEVICE } from './api';

/**
 * Support S0: the kitchen screen tells the hub when it crashes, hits an error or freezes, and
 * checks in every 30 seconds. Invisible to staff.
 */
const deviceToken = (): string | undefined => {
  try {
    return localStorage.getItem(DEVICE) ?? undefined;
  } catch {
    return undefined;
  }
};

export const supportReporter = createSupportReporter({
  app: 'KDS',
  appVersion: buildVersion(version, import.meta.url),
  send: createHubSend({ deviceToken }),
  screen: () => 'kitchen',
  deviceToken,
  hubUrl: window.location.origin,
});
