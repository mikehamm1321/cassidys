/**
 * `@cassidys/ui/support-reporter`: Support S0, screens report crashes, uncaught errors,
 * unhandled promises and freezes to the hub, and check in every 30 seconds.
 */
export {
  createSupportReporter,
  BATCH_EVERY_MS,
  REPORTS_PER_MINUTE,
  PENDING_MAX,
  CHECK_IN_PATH,
  CLIENT_ERRORS_PATH,
} from './reporter';
export type { SupportReporter, SupportReporterOptions, SupportSend } from './reporter';
export { createHubSend, buildVersion } from './hubSend';
export type { HubSendOptions } from './hubSend';
export { scrubText, scrubUrl } from './report';
export type { WorkerLike } from './watchdog';
