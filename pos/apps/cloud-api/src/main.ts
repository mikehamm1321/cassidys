import { systemClock } from '@cassidys/domain';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildOrderingApp, memoryOrderingStore } from '@cassidys/ordering';
import { migrateOrdering, pgOrderingStore } from './pg-store';
import { loadSite } from './site';

/**
 * Runs the ordering service (M8, ADR-0015). Configuration comes from the environment (on
 * Replit: Secrets), never from a file in the repository:
 *   ORDERING_HUB_KEY        the secret shared with the shop's hub (32+ characters)
 *   ORDERING_STATUS_SECRET  optional: keeps customers' status links across a hub key change
 *   DATABASE_URL            PostgreSQL (or ORDERING_DATABASE_URL); unset: in memory
 *   STOREFRONT_DIR          the built customer pages (default: apps/ordering/dist)
 *   PORT, HOST              where to listen (default 127.0.0.1:4100; a host sets its own)
 *   TRUST_PROXY             the proxy's address or network, so limits see the customer
 */
const hubKey = process.env['ORDERING_HUB_KEY'];
if (hubKey === undefined || hubKey.length < 32) {
  console.error('ORDERING_HUB_KEY must be set (32 characters or more)');
  process.exit(1);
}
const statusSecret = process.env['ORDERING_STATUS_SECRET'];
const trustProxy = process.env['TRUST_PROXY'];
// With a database (on Replit: its PostgreSQL, DATABASE_URL) open orders and the menu
// survive a restart or a deploy. Without one everything is in memory: fine on a
// developer's PC, where the hub sends the menu again by itself.
const databaseUrl = process.env['ORDERING_DATABASE_URL'] ?? process.env['DATABASE_URL'];
let pool: pg.Pool | undefined;
if (databaseUrl !== undefined) {
  pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  await migrateOrdering(pool);
}
// The customer pages: the built storefront (apps/ordering/dist), when it is there.
const siteDir =
  process.env['STOREFRONT_DIR'] ?? fileURLToPath(new URL('../../ordering/dist', import.meta.url));
const site = existsSync(siteDir) ? loadSite(siteDir) : undefined;
const app = buildOrderingApp({
  ...(site === undefined ? {} : { site }),
  store: pool === undefined ? memoryOrderingStore() : pgOrderingStore(pool),
  clock: systemClock,
  hubKey,
  ...(statusSecret === undefined ? {} : { statusSecret }),
  ...(trustProxy === undefined ? {} : { trustProxy }),
  logger: true,
});
const port = Number(process.env['PORT'] ?? 4100);
await app.listen({ port, host: process.env['HOST'] ?? '127.0.0.1' });
console.info(
  JSON.stringify({
    event: 'ordering_started',
    port,
    store: pool === undefined ? 'memory' : 'postgres',
    pages: site?.size ?? 0,
  }),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app
      .close()
      .then(() => pool?.end())
      .finally(() => process.exit(0));
  });
