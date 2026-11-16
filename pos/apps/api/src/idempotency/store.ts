export interface IdempotencyRecord {
  scope: string;
  key: string;
  requestHash: string;
  /** null while the original request is still being processed. */
  responseStatus: number | null;
  responseBody: unknown;
  expiresAt: Date;
}

export type ClaimResult = { kind: 'claimed' } | { kind: 'existing'; record: IdempotencyRecord };

/**
 * Storage for Idempotency-Key handling (BLUEPRINT §11.1, M1-T09).
 *
 * `claim` must be atomic across concurrent requests: exactly one caller gets
 * `claimed` for a given (scope, key); the rest see `existing`.
 *
 * A claim is identified by its `expiresAt` (the claim token). A row can only be claimed again
 * once its expiry has passed, and the new claim expires later still, so two claims on one key
 * never share an expiry. `release` and `complete` given that token touch only that claim: a
 * request whose claim lapsed and was taken over can never delete or overwrite the newer one.
 */
export interface IdempotencyStore {
  claim(input: {
    scope: string;
    key: string;
    requestHash: string;
    expiresAt: Date;
    /**
     * When given, a row whose expiry is at or before `now` is taken over in the same atomic
     * step (a claim left by a hub that died mid-request, or an answer past its TTL).
     * Without it an existing row is always reported as `existing`.
     */
    now?: Date;
  }): Promise<ClaimResult>;
  /**
   * Record the response so later retries can replay it. With `claimExpiresAt`, only while
   * that claim is still the unfinished one on the row.
   */
  complete(
    scope: string,
    key: string,
    status: number,
    body: unknown,
    expiresAt: Date,
    claimExpiresAt?: Date,
  ): Promise<void>;
  /**
   * Drop a claim whose request failed server-side, so a retry may run again. With
   * `claimExpiresAt`, only that unfinished claim; without, the row whatever it holds.
   */
  release(scope: string, key: string, claimExpiresAt?: Date): Promise<void>;
  /** Remove expired rows; returns how many were removed. */
  purgeExpired(now: Date): Promise<number>;
}
