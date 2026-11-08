import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { assertDispatchBench } from './dispatch-bench';
import { createDb } from '../src/db';
import { OrderStore } from '../src/orders/store';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';

/** Test fixture only: no provider, keys, card data or network payment call. */
export function assertCashBench(env: Record<string, string | undefined>, args: string[]) {
  assertDispatchBench(env, args.slice(0, 1));
  const id = args[2];
  if (
    args.length !== 3 ||
    args[1] !== '--order' ||
    !id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new Error('Cash fixture requires --dev --order <synthetic-order-uuid>');
  return id;
}
async function main() {
  const orderId = assertCashBench(process.env, process.argv.slice(2));
  const manifest = JSON.parse(
    await readFile(new URL('../../../logs/dispatch-bench.json', import.meta.url), 'utf8'),
  ) as {
    synthetic?: boolean;
    locationId?: string;
    slug?: string;
    employees?: { id: string; roleId: string }[];
  };
  if (
    manifest.synthetic !== true ||
    !manifest.slug?.startsWith('dev-dispatch-') ||
    process.env['LOCATION_ID'] !== manifest.slug ||
    !manifest.locationId
  )
    throw new Error(
      'Cash fixture requires the matching synthetic dispatch manifest and hub location',
    );
  const db = createDb({
    connectionString: process.env['DATABASE_URL'] ?? '',
    max: 2,
    applicationName: 'cassidys-cash-bench',
  });
  try {
    const location = await db
      .selectFrom('locations')
      .select(['slug', 'name'])
      .where('id', '=', manifest.locationId)
      .executeTakeFirstOrThrow();
    if (location.slug !== manifest.slug || location.name !== 'DEV Dispatch Bench — synthetic')
      throw new Error('Not the synthetic bench');
    const order = await new OrderStore(db, systemClock, systemIdGen).get(orderId);
    const employeeId = manifest.employees?.find((e) => e.roleId === 'OWNER')?.id;
    if (
      !employeeId ||
      order?.locationId !== manifest.locationId ||
      order.fulfillment.type !== 'DELIVERY' ||
      !order.customer?.name.startsWith('DEV Dispatch Guest ') ||
      order.paymentStatus !== 'UNPAID' ||
      !order.quote.ok ||
      order.quote.totalCents <= 0
    )
      throw new Error('Cash fixture accepts only a fresh positive unpaid synthetic delivery order');
    await new ConfirmedCardStore(db, systemClock, systemIdGen).record(
      manifest.locationId,
      {
        status: 'CAPTURED',
        orderId,
        expectedRevision: order.revision,
        providerAccountId: 'synthetic-cash-bench',
        providerRef: `synthetic:${orderId}`,
        amountCents: order.quote.totalCents,
        tipCents: 3500,
        capturedAt: systemClock.nowIso(),
      },
      { actor: { employeeId, deviceId: 'synthetic-cash-bench' } },
    );
    process.stdout.write(
      'Recorded one synthetic captured card fact with3500 tip cents. No provider contacted.\n',
    );
  } finally {
    await db.destroy();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Cash fixture failed'}\n`);
    process.exitCode = 1;
  });
