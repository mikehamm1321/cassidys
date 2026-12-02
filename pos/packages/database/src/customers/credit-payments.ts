import { cents, type IdGen } from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';

/**
 * ADR-0019: the credit ledger's side of a payment by customer credit (TenderStore): the
 * balance a payment may take, the USE entry written with the payment row, and the RETURN
 * entry written with the row that takes it back. Giving, removing and reading credit are the
 * customer credits store's; nothing here is called on its own.
 *
 * Whole cents only. The ledger's own rules (migration 2026112401) refuse a balance below
 * zero and an entry that does not mirror its payment row, whatever this code does.
 */

/** Why an order cannot be paid with customer credit; the route answers each with its own code. */
export class CreditPaymentError extends Error {
  constructor(
    readonly kind: 'SHORT' | 'NEEDS_CUSTOMER' | 'OTHER_CUSTOMER',
    /** SHORT: what the customer's file holds now. */
    readonly balanceCents?: number,
  ) {
    super(
      {
        SHORT: "The customer's file does not hold that much credit",
        NEEDS_CUSTOMER:
          'Customer credit pays an order only when the order has a customer from the file',
        OTHER_CUSTOMER:
          "This order has already used another customer's credit, so it cannot take this customer's. Pay the rest another way",
      }[kind],
    );
    this.name = 'CreditPaymentError';
  }
}

/**
 * The ledger refused the entry (PostgreSQL check_violation). The transaction is gone by the
 * time this is caught: the caller reads what is on the file then and decides what to answer.
 */
export class CreditLedgerRefusal extends Error {
  constructor(
    readonly customerId: string,
    options: { cause: unknown },
  ) {
    super('The customer credit ledger refused the entry', options);
    this.name = 'CreditLedgerRefusal';
  }
}

/**
 * What is on a customer's file now: the sum of every entry. A sum of BIGINT is NUMERIC, which
 * the driver hands over as text, so it is read as text and checked into a whole number of
 * cents (never a float, never beyond the safe range).
 */
export async function creditBalance(
  db: Db,
  locationId: string,
  customerId: string,
): Promise<number> {
  const row = await db
    .selectFrom('customer_credit_entries')
    .select(sql<string>`COALESCE(sum(cents),0)::text`.as('balance'))
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .executeTakeFirstOrThrow();
  return cents(Number(row.balance));
}

/**
 * The balance for a writer: the customer's row is locked first, with the lock the ledger's own
 * rule takes for every entry, so the sum stays true until this transaction ends and two
 * terminals cannot both spend the same credit. Null when the file does not exist.
 * Lock order: the order, the shop, then the customer (as an order save takes them).
 */
export async function lockedCreditBalance(
  trx: Transaction<Database>,
  locationId: string,
  customerId: string,
): Promise<number | null> {
  const customer = await trx
    .selectFrom('customers')
    .select('id')
    .where('location_id', '=', locationId)
    .where('id', '=', customerId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  return customer ? creditBalance(trx, locationId, customerId) : null;
}

/**
 * Whether the order has already taken (or been given back) another customer's credit. The
 * ledger keeps an order to one customer's credit for good, so a second customer's is refused
 * before a manager is asked to approve it.
 */
export async function usedOtherCustomersCredit(
  db: Db,
  locationId: string,
  orderId: string,
  customerId: string,
): Promise<boolean> {
  const other = await db
    .selectFrom('customer_credit_entries')
    .select('id')
    .where('location_id', '=', locationId)
    .where('order_id', '=', orderId)
    .where('kind', 'in', ['USE', 'RETURN'])
    .where('customer_id', '!=', customerId)
    .limit(1)
    .executeTakeFirst();
  return other !== undefined;
}

/** The customer whose credit paid `paymentId`, from the payment's own USE entry. */
export async function creditPaidBy(db: Db, paymentId: string): Promise<string | undefined> {
  const entry = await db
    .selectFrom('customer_credit_entries')
    .select('customer_id')
    .where('payment_id', '=', paymentId)
    .where('kind', '=', 'USE')
    .executeTakeFirst();
  return entry?.customer_id;
}

interface EntryInput {
  locationId: string;
  customerId: string;
  orderId: string;
  /** USE: the payment row. RETURN: the row that takes that payment back. */
  paymentId: string;
  /** Always positive: the entry's sign follows its kind. */
  amountCents: number;
  now: Date;
}

async function writeEntry(
  trx: Transaction<Database>,
  ids: IdGen,
  kind: 'USE' | 'RETURN',
  input: EntryInput,
): Promise<string> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 1)
    throw new RangeError('A credit entry needs a positive whole number of cents');
  const id = ids.next();
  await trx
    .insertInto('customer_credit_entries')
    .values({
      id,
      location_id: input.locationId,
      customer_id: input.customerId,
      kind,
      cents: kind === 'USE' ? -input.amountCents : input.amountCents,
      order_id: input.orderId,
      payment_id: input.paymentId,
      // Who pressed and who approved are on the payment's command and its audit row; the
      // reason, the request key and the approval are a grant's and a removal's (the table's
      // own checks refuse them here).
      reason: null,
      employee_id: null,
      approved_by_employee_id: null,
      override_id: null,
      device_id: null,
      request_key: null,
      created_at: input.now,
    })
    .execute();
  return id;
}

/**
 * The USE entry for a payment row just written in this transaction: minus the amount, off
 * the file. The ledger refuses it when the file no longer holds that much (a race lost in
 * spite of the lock above): that comes back as `CreditLedgerRefusal`, never as a bare
 * database error.
 */
export async function writeCreditUse(
  trx: Transaction<Database>,
  ids: IdGen,
  input: EntryInput,
): Promise<string> {
  try {
    return await writeEntry(trx, ids, 'USE', input);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '23514')
      throw new CreditLedgerRefusal(input.customerId, { cause: error });
    throw error;
  }
}

/** The RETURN entry for a reversal row just written in this transaction: the credit is back. */
export function writeCreditReturn(
  trx: Transaction<Database>,
  ids: IdGen,
  input: EntryInput,
): Promise<string> {
  return writeEntry(trx, ids, 'RETURN', input);
}
