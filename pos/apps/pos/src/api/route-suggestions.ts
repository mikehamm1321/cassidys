import { RouteSuggestionsResponseSchema } from '@cassidys/contracts';
import { request } from './request';

/** M5-T13: a read-only hint for the dispatch board; callers treat any failure as "none". */
export async function getRouteSuggestions(signal?: AbortSignal) {
  return RouteSuggestionsResponseSchema.parse(
    await request('GET', '/v1/dispatch/route-suggestions', signal ? { signal } : {}),
  );
}
