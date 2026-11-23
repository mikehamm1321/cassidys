/**
 * R-81: the topics this service's job runner handles itself. None yet: printing went to
 * `services/hardware`, and the realtime topics (orders, kitchen, dispatch, printers, system)
 * are pumped by the API process. A runner with nothing of its own must not run: it claims
 * every waiting job, fails it ("no handler"), and after ten tries the job is dead, timed
 * kitchen sends included. Add a topic here in the commit that registers its handler.
 */
export const WORKER_TOPICS: readonly string[] = [];

/** Why the job runner may not start, or undefined when it has work of its own. */
export function startRefusal(topics: readonly string[] = WORKER_TOPICS): string | undefined {
  return topics.length > 0
    ? undefined
    : 'worker: not started. This service handles no jobs yet, and running it would take the hub\'s own jobs and fail them. The hub uses only "monitor" and "diagnose" from this package.';
}
