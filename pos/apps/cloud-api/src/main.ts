import { systemClock } from '@cassidys/domain';
import { existsSync } from 'node:fs';
import pg from 'pg';
import {
  buildOrderingApp,
  memoryAiRelayStore,
  memoryOrderingStore,
  sweepOrders,
} from '@cassidys/ordering';
import { ConfigError, loadConfig, type CloudConfig } from './config';
import { migrateOrdering, pgAiRelayStore, pgOrderingStore } from './pg-store';
import { loadSite } from './site';

/**
 * Runs the ordering service (M8, ADR-0015). Settings come from the environment: see
 * `config.ts` for each one.
 */
let config: CloudConfig;
try {
  config = loadConfig(process.env);
} catch (error) {
  // Our own words only: the message names the setting, never its value.
  console.error(error instanceof ConfigError ? error.message : 'The settings could not be read');
  process.exit(1);
}
// With a database (on Replit: its PostgreSQL, DATABASE_URL) open orders and the menu
// survive a restart or a deploy. Without one everything is in memory: fine on a
// developer's PC, where the hub sends the menu again by itself.
let pool: pg.Pool | undefined;
if (config.databaseUrl !== undefined) {
  pool = new pg.Pool({ connectionString: config.databaseUrl, max: 5 });
  await migrateOrdering(pool);
}
// The customer pages: the built storefront (apps/ordering/dist), when it is there.
const site = existsSync(config.siteDir) ? loadSite(config.siteDir) : undefined;
const store = pool === undefined ? memoryOrderingStore() : pgOrderingStore(pool);
// M7-T13: AI phone orders on their way to the hub. With PostgreSQL several instances may
// serve the agent and the hub: a waiting create reads its order again every 150 ms, so an
// answer that came in through another instance is seen (one instance wakes it at once).
const aiStore = pool === undefined ? memoryAiRelayStore() : pgAiRelayStore(pool);
const app = buildOrderingApp({
  ...(site === undefined ? {} : { site }),
  store,
  clock: systemClock,
  hubKey: config.hubKey,
  ...(config.statusSecret === undefined ? {} : { statusSecret: config.statusSecret }),
  ...(config.trustProxy === undefined ? {} : { trustProxy: config.trustProxy }),
  claimedStaleMs: config.claimedStaleMs,
  // The AI phone agent's routes exist only with its own key (never logged).
  ...(config.agentKey === undefined ? {} : { agentKey: config.agentKey }),
  aiStore,
  aiSettings: config.ai,
  // Without customer data, secrets or request bodies (packages/ordering/src/logging.ts).
  logger: { level: config.logLevel },
});
await app.listen({ port: config.port, host: config.host });
app.log.info(
  {
    event: 'ordering_started',
    store: pool === undefined ? 'memory' : 'postgres',
    pages: site?.size ?? 0,
    aiAgent: config.agentKey !== undefined,
  },
  'ordering service started',
);
// The hub's heartbeat closes and forgets old orders; this does the same when the hub is
// gone for good, so customer data never waits for a hub that is not coming back.
const sweep = setInterval(() => {
  sweepOrders(store, systemClock, { claimedStaleMs: config.claimedStaleMs, aiStore }).then(
    ({ closed, forgotten }) => {
      if (closed + forgotten > 0) app.log.info({ closed, forgotten }, 'orders swept');
    },
    (error: unknown) => {
      app.log.error({ err: error }, 'order sweep failed');
    },
  );
}, config.sweepEveryMs);
sweep.unref();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    clearInterval(sweep);
    void app
      .close()
      .then(() => pool?.end())
      .finally(() => process.exit(0));
  });
