import { sql, type Kysely } from 'kysely';

/**
 * M10-T08 privacy (ADR-0013). Erasing a customer redacts their personal data inside the
 * append-only order history; nothing else there can change.
 *
 * - `privacy_redact_order_json(jsonb)`: the one redacted form. Wherever an order object
 *   appears (the value, or its `order` key), `customer` keeps only its id, version, the name
 *   "Erased customer" and no flags; `delivery.location` becomes null; `fulfillment.note` goes.
 * - `forbid_mutation_except_redaction(column)`: replaces `forbid_mutation` on
 *   order_revisions, order_events and production_events. DELETE is still refused, and so is
 *   every UPDATE except one made with `cassidys.privacy_redaction = 'on'` that leaves every
 *   other column alone and writes exactly `privacy_redact_order_json(old value)`.
 * - `privacy_erasures`: who was erased, when, by whom and why (a code), with no personal data;
 *   append-only. Re-applied after a restore.
 * - CUSTOMER_PRIVACY (export and erase) for the owner and managers.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION privacy_redact_order_object(o jsonb) RETURNS jsonb AS $$
    DECLARE
      r jsonb := o;
    BEGIN
      IF r IS NULL OR jsonb_typeof(r) <> 'object' THEN
        RETURN r;
      END IF;
      IF jsonb_typeof(r -> 'customer') = 'object' THEN
        r := jsonb_set(r, '{customer}', jsonb_strip_nulls(jsonb_build_object(
          'customerId', r -> 'customer' -> 'customerId',
          'customerVersion', r -> 'customer' -> 'customerVersion',
          'name', 'Erased customer',
          'flags', '[]'::jsonb)));
      END IF;
      IF jsonb_typeof(r -> 'delivery') = 'object' AND (r -> 'delivery') ? 'location' THEN
        r := jsonb_set(r, '{delivery,location}', 'null'::jsonb);
      END IF;
      IF jsonb_typeof(r -> 'fulfillment') = 'object' AND (r -> 'fulfillment') ? 'note' THEN
        r := jsonb_set(r, '{fulfillment}', (r -> 'fulfillment') - 'note');
      END IF;
      RETURN r;
    END;
    $$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION privacy_redact_order_json(j jsonb) RETURNS jsonb AS $$
    DECLARE
      r jsonb := privacy_redact_order_object(j);
    BEGIN
      IF r IS NOT NULL AND jsonb_typeof(r) = 'object' AND jsonb_typeof(r -> 'order') = 'object' THEN
        r := jsonb_set(r, '{order}', privacy_redact_order_object(r -> 'order'));
      END IF;
      RETURN r;
    END;
    $$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION forbid_mutation_except_redaction() RETURNS trigger AS $$
    DECLARE
      col text := TG_ARGV[0];
    BEGIN
      IF TG_OP = 'UPDATE'
        AND current_setting('cassidys.privacy_redaction', true) = 'on'
        AND (to_jsonb(NEW) - col) = (to_jsonb(OLD) - col)
        AND (to_jsonb(NEW) -> col) = privacy_redact_order_json(to_jsonb(OLD) -> col)
      THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER order_revisions_append_only ON order_revisions;
    CREATE TRIGGER order_revisions_append_only BEFORE UPDATE OR DELETE ON order_revisions
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation_except_redaction('snapshot');
    DROP TRIGGER order_events_append_only ON order_events;
    CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation_except_redaction('payload');
    DROP TRIGGER production_events_append_only ON production_events;
    CREATE TRIGGER production_events_append_only BEFORE UPDATE OR DELETE ON production_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation_except_redaction('payload');

    CREATE TABLE privacy_erasures (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      customer_id uuid NOT NULL,
      -- A code, never free text: a typed reason could hold the very name being erased.
      reason text NOT NULL CHECK (reason IN ('CUSTOMER_REQUEST', 'OWNER_DECISION')),
      orders_redacted integer NOT NULL CHECK (orders_redacted >= 0),
      device_id text NOT NULL,
      employee_id text NOT NULL,
      erased_at timestamptz NOT NULL,
      UNIQUE (location_id, customer_id)
    );
    CREATE TRIGGER privacy_erasures_append_only BEFORE UPDATE OR DELETE ON privacy_erasures
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

    UPDATE roles SET permissions = permissions || '["CUSTOMER_PRIVACY"]'::jsonb
      WHERE id IN ('OWNER', 'MANAGER') AND NOT permissions @> '["CUSTOMER_PRIVACY"]'::jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The register stays (it records erasures already made); history stays redacted.
  await sql`
    DROP TRIGGER order_revisions_append_only ON order_revisions;
    CREATE TRIGGER order_revisions_append_only BEFORE UPDATE OR DELETE ON order_revisions
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    DROP TRIGGER order_events_append_only ON order_events;
    CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    DROP TRIGGER production_events_append_only ON production_events;
    CREATE TRIGGER production_events_append_only BEFORE UPDATE OR DELETE ON production_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    UPDATE roles SET permissions = permissions - 'CUSTOMER_PRIVACY';
  `.execute(db);
}
