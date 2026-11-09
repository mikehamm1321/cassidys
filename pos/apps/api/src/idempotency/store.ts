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
 */
export interface IdempotencyStore {
  claim(input: {
    scope: string;
    key: string;
    requestHash: string;
    expiresAt: Date;
  }): Promise<ClaimResult>;
  /** Record the response so later retries can replay it. */
  complete(
    scope: string,
    key: string,
    status: number,
    body: unknown,
    expiresAt: Date,
  ): Promise<void>;
  /** Drop a claim whose request failed server-side, so a retry may run again. */
  release(scope: string, key: string): Promise<void>;
  /** Remove expired rows; returns how many were removed. */
  purgeExpired(now: Date): Promise<number>;
}
