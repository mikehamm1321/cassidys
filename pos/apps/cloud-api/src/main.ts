import { systemClock } from '@cassidys/domain';
import { buildOrderingApp, memoryOrderingStore } from '@cassidys/ordering';

/**
 * Runs the ordering service (M8, ADR-0015). Configuration comes from the environment (on
 * Replit: Secrets), never from a file in the repository:
 *   ORDERING_HUB_KEY        the secret shared with the shop's hub (32+ characters)
 *   ORDERING_STATUS_SECRET  optional: keeps customers' status links across a hub key change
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
const app = buildOrderingApp({
  // In memory until the PostgreSQL store (M8-T01b): a restart forgets open orders; the hub
  // sends the menu again by itself.
  store: memoryOrderingStore(),
  clock: systemClock,
  hubKey,
  ...(statusSecret === undefined ? {} : { statusSecret }),
  ...(trustProxy === undefined ? {} : { trustProxy }),
  logger: true,
});
const port = Number(process.env['PORT'] ?? 4100);
await app.listen({ port, host: process.env['HOST'] ?? '127.0.0.1' });
