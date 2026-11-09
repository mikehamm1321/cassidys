import { sql } from 'kysely';
import type { Clock } from '@cassidys/domain';
import type { Db } from '../db';

/**
 * Risk R-09: a lease so one hub process at a time runs a hub-wide job. A process that starts
 * takes the lease over (the newest wins: an older one may be a stale process left running);
 * `holds()` renews it for the holder, and lets another process take it only once it has
 * expired (the holder stopped renewing: it died).
 */
export class HubLease {
  constructor(
    private readonly db: Db,
    private readonly name: string,
    private readonly holder: string,
    private readonly clock: Clock,
    private readonly ttlMs = 30_000,
  ) {}

  /** Take the lease whoever holds it (a starting process). */
  async takeOver(): Promise<void> {
    const now = this.clock.now();
    const expires = new Date(now.getTime() + this.ttlMs);
    await sql`
      INSERT INTO hub_leases (name, holder, expires_at, taken_at)
      VALUES (${this.name}, ${this.holder}, ${expires}, ${now})
      ON CONFLICT (name) DO UPDATE
        SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at,
            taken_at = EXCLUDED.taken_at`.execute(this.db);
  }

  /** Whether this process holds the lease now: renews it, or takes it once it expired. */
  async holds(): Promise<boolean> {
    const now = this.clock.now();
    const expires = new Date(now.getTime() + this.ttlMs);
    const rows = (
      await sql<{ holder: string }>`
        INSERT INTO hub_leases (name, holder, expires_at, taken_at)
        VALUES (${this.name}, ${this.holder}, ${expires}, ${now})
        ON CONFLICT (name) DO UPDATE
          SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at,
              taken_at = CASE WHEN hub_leases.holder = EXCLUDED.holder
                              THEN hub_leases.taken_at ELSE EXCLUDED.taken_at END
          WHERE hub_leases.holder = EXCLUDED.holder OR hub_leases.expires_at <= ${now}
        RETURNING holder`.execute(this.db)
    ).rows;
    return rows.length === 1;
  }
}
