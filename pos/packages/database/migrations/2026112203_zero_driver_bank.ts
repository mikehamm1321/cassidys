import { sql, type Kysely } from 'kysely';

/**
 * A $0 starting bank (owner, 2026-11-22, Q-82). A driver leaves on a run only once a bank is
 * recorded; a shop that sends a driver out with no cash records a bank of $0.00. That bank
 * moves no money, so it has no journal (the ledger refuses zero postings): a BANK_ISSUED fact
 * of 0 cents with no journal, and only that.
 *
 * Replaces the two driver_cash_movements checks from their latest definition
 * (2026110814_driver_tip_payouts):
 * - cash_payload_amount: BANK_ISSUED may be 0 cents; every other amount stays 1 or more.
 * - cash_payload_shape: BANK_ISSUED/CASH_HANDED_IN need a journal, except a 0-cent
 *   BANK_ISSUED, which must have none. A bank above 0 still needs its journal.
 * validate_cash_movement (2026110810) already checks the journal only when there is one, and
 * validate_driver_settlement (2026110814) sums the bank as before; neither changes.
 */
// rollback-safe: both checks only allow more (a 0-cent bank with no journal); the previous code never writes one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_amount, DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_amount CHECK(COALESCE(
      (payload->>'type'='CARD_TIP_PAID' AND jsonb_typeof(payload->'allocations')='array' AND jsonb_array_length(payload->'allocations') BETWEEN 1 AND 100) OR
      (payload->>'type' NOT IN ('VARIANCE_ACCEPTED','CARD_TIP_PAID') AND jsonb_typeof(payload->'amountCents')='number'
        AND (payload->>'amountCents')::numeric BETWEEN CASE WHEN payload->>'type'='BANK_ISSUED' THEN 0 ELSE 1 END AND 9007199254740991
        AND (payload->>'amountCents')::numeric=trunc((payload->>'amountCents')::numeric)) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND jsonb_typeof(payload->'deltaCents')='number'
        AND (payload->>'deltaCents')::numeric BETWEEN -9007199254740991 AND 9007199254740991
        AND (payload->>'deltaCents')::numeric<>0 AND (payload->>'deltaCents')::numeric=trunc((payload->>'deltaCents')::numeric)),false));
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL AND payload-'type'-'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND payment_id IS NULL
        AND (journal_id IS NOT NULL) = (payload->>'type'='CASH_HANDED_IN' OR (payload->>'amountCents')::numeric<>0)
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'amountCents'-'drawerId'='{}'::jsonb) OR
      (payload->>'type' IN ('CASH_CAPTURED','CARD_TIP_EARNED') AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload-'type'-'deltaCents'-'reason'='{}'::jsonb) OR
      (payload->>'type'='CARD_TIP_PAID' AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'drawerId'-'allocations'='{}'::jsonb),false));
  `.execute(db);
}

/**
 * Back to the 2026110814 checks. NOT VALID: a $0 bank recorded meanwhile is an append-only
 * fact and stays; new rows are held to the old checks again.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_amount, DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_amount CHECK(COALESCE(
      (payload->>'type'='CARD_TIP_PAID' AND jsonb_typeof(payload->'allocations')='array' AND jsonb_array_length(payload->'allocations') BETWEEN 1 AND 100) OR
      (payload->>'type' NOT IN ('VARIANCE_ACCEPTED','CARD_TIP_PAID') AND jsonb_typeof(payload->'amountCents')='number'
        AND (payload->>'amountCents')::numeric BETWEEN 1 AND 9007199254740991 AND (payload->>'amountCents')::numeric=trunc((payload->>'amountCents')::numeric)) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND jsonb_typeof(payload->'deltaCents')='number'
        AND (payload->>'deltaCents')::numeric BETWEEN -9007199254740991 AND 9007199254740991
        AND (payload->>'deltaCents')::numeric<>0 AND (payload->>'deltaCents')::numeric=trunc((payload->>'deltaCents')::numeric)),false)) NOT VALID;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL AND payload-'type'-'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'amountCents'-'drawerId'='{}'::jsonb) OR
      (payload->>'type' IN ('CASH_CAPTURED','CARD_TIP_EARNED') AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload-'type'-'deltaCents'-'reason'='{}'::jsonb) OR
      (payload->>'type'='CARD_TIP_PAID' AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'drawerId'-'allocations'='{}'::jsonb),false)) NOT VALID;
  `.execute(db);
}
