import { sql, type Kysely } from 'kysely';

/**
 * Owner, 2026-11-22 (Q-81): an order a manager cancels after the sale gives its money back by
 * undoing the payment, not by a refund, so its loyalty points stayed with the customer. Until
 * now a REVERSE entry had to name a refund (`loyalty_entries_check1`, 2026111017).
 *
 * - The REVERSE check is replaced by one that also allows the reversal of a cancelled order:
 *   no refund (`refund_id` and `refund_cents` NULL) and `reason` = 'ORDER_CANCELLED'. A
 *   refund's reversal is checked exactly as before.
 * - At most one such entry per order (`loyalty_one_cancel_reverse_per_order`).
 * - A trigger lets it in only for an order that is CANCELLED and has an EARN for the same
 *   customer, and never for more points (taken back plus clamped) than that EARN.
 *
 * Written so it can run again on a hub that already has it (a restore of an older backup
 * keeps these objects but not the kysely_migration row).
 */
// rollback-safe: the REVERSE check is replaced by a looser one (it allows what the previous release never writes: a reversal with no refund on a cancelled order), and a unique index and an insert trigger are added that only look at such rows. DATA written by this release (a REVERSE with reason ORDER_CANCELLED and no refund) is read by the previous release as a reversal on that order with no refund; its sweep and settle never write one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- IS NOT DISTINCT FROM: a NULL reason must fail the check, not pass it as unknown.
    ALTER TABLE loyalty_entries
      DROP CONSTRAINT IF EXISTS loyalty_entries_check1,
      DROP CONSTRAINT IF EXISTS loyalty_entries_reverse_check,
      ADD CONSTRAINT loyalty_entries_reverse_check CHECK (kind <> 'REVERSE' OR (points <= 0
        AND (points < 0 OR clamped_points > 0) AND order_id IS NOT NULL
        AND order_total_cents IS NOT NULL AND request_key IS NULL
        AND ((refund_id IS NOT NULL AND refund_cents IS NOT NULL AND reason IS NULL)
          OR (refund_id IS NULL AND refund_cents IS NULL AND reason IS NOT DISTINCT FROM 'ORDER_CANCELLED'))));

    CREATE UNIQUE INDEX IF NOT EXISTS loyalty_one_cancel_reverse_per_order
      ON loyalty_entries(order_id) WHERE kind = 'REVERSE' AND refund_id IS NULL;

    CREATE OR REPLACE FUNCTION loyalty_cancel_reverse_valid() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.kind = 'REVERSE' AND NEW.refund_id IS NULL AND (
        NOT EXISTS(SELECT 1 FROM orders o WHERE o.location_id = NEW.location_id
          AND o.id = NEW.order_id AND o.fulfillment_status = 'CANCELLED')
        OR NOT EXISTS(SELECT 1 FROM loyalty_entries e WHERE e.location_id = NEW.location_id
          AND e.order_id = NEW.order_id AND e.kind = 'EARN' AND e.customer_id = NEW.customer_id
          AND -NEW.points + NEW.clamped_points <= e.points)
      ) THEN
        RAISE EXCEPTION 'A loyalty reversal without a refund is only for a cancelled order that earned points'
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS loyalty_entries_cancel_reverse ON loyalty_entries;
    CREATE TRIGGER loyalty_entries_cancel_reverse BEFORE INSERT ON loyalty_entries
      FOR EACH ROW EXECUTE FUNCTION loyalty_cancel_reverse_valid();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The check as 2026111017 wrote it. Reversals of cancelled orders written meanwhile stay
  // (append-only): the old check then holds for new rows only (NOT VALID), and is validated
  // when there are none.
  await sql`
    DROP TRIGGER IF EXISTS loyalty_entries_cancel_reverse ON loyalty_entries;
    DROP FUNCTION IF EXISTS loyalty_cancel_reverse_valid();
    DROP INDEX IF EXISTS loyalty_one_cancel_reverse_per_order;
    ALTER TABLE loyalty_entries
      DROP CONSTRAINT IF EXISTS loyalty_entries_reverse_check,
      DROP CONSTRAINT IF EXISTS loyalty_entries_check1,
      ADD CONSTRAINT loyalty_entries_check1 CHECK (kind <> 'REVERSE' OR (points <= 0
        AND (points < 0 OR clamped_points > 0) AND order_id IS NOT NULL
        AND refund_id IS NOT NULL AND refund_cents IS NOT NULL
        AND order_total_cents IS NOT NULL AND reason IS NULL AND request_key IS NULL)) NOT VALID;
    DO $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM loyalty_entries WHERE kind = 'REVERSE' AND refund_id IS NULL) THEN
        ALTER TABLE loyalty_entries VALIDATE CONSTRAINT loyalty_entries_check1;
      END IF;
    END $$;
  `.execute(db);
}
