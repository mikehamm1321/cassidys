/**
 * TEST-SANDBOX ONLY: "tap" Stripe's documented default test card on the simulated reader
 * that a running dev hub (CARD_PAYMENTS=sandbox) is waiting on (M6-T05c browser check).
 *
 *   pnpm --filter @cassidys/app-api sandbox:tap -- --confirm-sandbox
 *
 * This stands in for the customer: the cashier starts "Pay by card" on the POS, the hub
 * sends the amount to the simulated reader, and this command presents the card. It is a
 * script, never a hub route (the hub runtime may not import @cassidys/payments/sandbox).
 *
 * Guards: refuses without --confirm-sandbox; restricted TEST keys only (config and the
 * Stripe client both refuse live or secret keys); the reply must be a test-mode reader;
 * no card data is sent (the request body is empty); touches no database; never prints
 * the key. It presents whatever action is on the reader, so run it only against the
 * isolated development sandbox.
 */
import { presentSandboxTestCard } from '@cassidys/payments/sandbox';
import { loadConfig } from '../src/config';

function fail(message: string): never {
  process.stderr.write(`sandbox:tap refused: ${message}\n`);
  process.exit(1);
}

async function main() {
  if (!process.argv.includes('--confirm-sandbox'))
    fail('pass --confirm-sandbox (Stripe TEST sandbox, simulated reader only)');
  const config = loadConfig({ ...process.env, CARD_PAYMENTS: 'sandbox' });
  const key = config.STRIPE_RESTRICTED_KEY;
  const reader = config.STRIPE_READER_ID;
  if (key === undefined || reader === undefined)
    fail('STRIPE_RESTRICTED_KEY and STRIPE_READER_ID are expected in .env.stripe-sandbox');
  try {
    const result = await presentSandboxTestCard(key, reader);
    process.stdout.write(
      `presented the default test card on ${result.readerId}; reader action ${result.actionStatus ?? 'none'}\n`,
    );
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    fail(`Stripe refused (${typeof code === 'string' ? code : 'UNKNOWN'})`);
  }
}

void main();
