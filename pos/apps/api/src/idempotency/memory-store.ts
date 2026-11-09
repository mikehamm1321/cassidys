import type { ClaimResult, IdempotencyRecord, IdempotencyStore } from './store';

/**
 * In-memory store for tests and for running the API without a database.
 * Not for production: claims do not survive a restart, so a retry after a
 * crash could run twice. `buildApp` refuses it when NODE_ENV=production.
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly rows = new Map<string, IdempotencyRecord>();

  private static id(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
  }

  claim(input: {
    scope: string;
    key: string;
    requestHash: string;
    expiresAt: Date;
  }): Promise<ClaimResult> {
    const id = MemoryIdempotencyStore.id(input.scope, input.key);
    const existing = this.rows.get(id);
    if (existing !== undefined) return Promise.resolve({ kind: 'existing', record: existing });
    this.rows.set(id, { ...input, responseStatus: null, responseBody: null });
    return Promise.resolve({ kind: 'claimed' });
  }

  complete(
    scope: string,
    key: string,
    status: number,
    body: unknown,
    expiresAt: Date,
  ): Promise<void> {
    const row = this.rows.get(MemoryIdempotencyStore.id(scope, key));
    if (row !== undefined) {
      row.responseStatus = status;
      row.responseBody = body;
      row.expiresAt = expiresAt;
    }
    return Promise.resolve();
  }

  release(scope: string, key: string): Promise<void> {
    this.rows.delete(MemoryIdempotencyStore.id(scope, key));
    return Promise.resolve();
  }

  purgeExpired(now: Date): Promise<number> {
    let n = 0;
    for (const [id, row] of this.rows) {
      if (row.expiresAt.getTime() <= now.getTime()) {
        this.rows.delete(id);
        n++;
      }
    }
    return Promise.resolve(n);
  }

  /** Test helper. */
  size(): number {
    return this.rows.size;
  }
}
