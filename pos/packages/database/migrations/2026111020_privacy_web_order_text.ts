import { sql, type Kysely } from 'kysely';

/**
 * Privacy (ADR-0013, docs/security/PRIVACY.md): what a web or AI phone customer typed must not
 * outlive their contact details.
 *
 * - Item notes ("no onions, it's for Dana") are free text a customer typed. They sit on each
 *   line of an order: `cart.lines[].note`, the priced copy `quote.lines[].kitchen.note`, the
 *   kitchen copy `lines[].kitchen.note` (production events), and `line.note` in LineAdded and
 *   LineChanged events. Split-pizza sections and modifiers carry no free text.
 *   `privacy_redact_order_json` (erasure) now removes every one of them as well.
 * - `privacy_redact_typed_text_json(jsonb)`: the retention sweep's form. It keeps the order and
 *   the shop's own words in the order note and removes only what the customer typed: a web
 *   order note keeps "WEB ORDER · NOT PAID: … · quoted $x.yy" and loses " · for <name> · note:
 *   <typed>"; an AI phone order note becomes "AI phone order"; any other note on such an order
 *   goes (it cannot be told apart from typed text). Item notes go. Customer, delivery and money
 *   are left exactly as they were.
 * - The append-only guard accepts, with `cassidys.privacy_redaction = 'on'`, an UPDATE that
 *   writes exactly either redacted form of the old value, and nothing else.
 */
// rollback-safe: only function bodies change, and the guard only allows one more exact redacted form; the previous release's erasure and sweep keep working.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION privacy_strip_line_note(l jsonb) RETURNS jsonb AS $fn$
    DECLARE
      r jsonb := l;
    BEGIN
      IF r IS NULL OR jsonb_typeof(r) <> 'object' THEN
        RETURN r;
      END IF;
      r := r - 'note';
      IF jsonb_typeof(r -> 'kitchen') = 'object' THEN
        r := jsonb_set(r, '{kitchen}', (r -> 'kitchen') - 'note');
      END IF;
      RETURN r;
    END;
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION privacy_strip_lines_notes(a jsonb) RETURNS jsonb AS $fn$
      SELECT CASE
        WHEN a IS NULL OR jsonb_typeof(a) <> 'array' THEN a
        ELSE coalesce(
          (SELECT jsonb_agg(privacy_strip_line_note(t.e) ORDER BY t.i)
             FROM jsonb_array_elements(a) WITH ORDINALITY AS t(e, i)),
          '[]'::jsonb)
      END
    $fn$ LANGUAGE sql IMMUTABLE;

    CREATE OR REPLACE FUNCTION privacy_strip_item_notes(o jsonb) RETURNS jsonb AS $fn$
    DECLARE
      r jsonb := o;
      k text;
    BEGIN
      IF r IS NULL OR jsonb_typeof(r) <> 'object' THEN
        RETURN r;
      END IF;
      IF jsonb_typeof(r -> 'lines') = 'array' THEN
        r := jsonb_set(r, '{lines}', privacy_strip_lines_notes(r -> 'lines'));
      END IF;
      IF jsonb_typeof(r -> 'line') = 'object' THEN
        r := jsonb_set(r, '{line}', privacy_strip_line_note(r -> 'line'));
      END IF;
      FOREACH k IN ARRAY ARRAY['cart', 'quote'] LOOP
        IF jsonb_typeof(r -> k) = 'object' AND jsonb_typeof(r -> k -> 'lines') = 'array' THEN
          r := jsonb_set(r, ARRAY[k, 'lines'], privacy_strip_lines_notes(r -> k -> 'lines'));
        END IF;
      END LOOP;
      RETURN r;
    END;
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION privacy_redact_order_object(o jsonb) RETURNS jsonb AS $fn$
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
      RETURN privacy_strip_item_notes(r);
    END;
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    -- The shop's own words of an order note, or NULL when nothing in it is safely ours.
    -- Applying it twice gives the same answer.
    CREATE OR REPLACE FUNCTION privacy_shop_note(note text) RETURNS text AS $fn$
    DECLARE
      cut integer;
      kept text;
    BEGIN
      IF note IS NULL THEN
        RETURN NULL;
      END IF;
      IF note LIKE 'AI phone order%' THEN
        RETURN 'AI phone order';
      END IF;
      IF note LIKE 'WEB ORDER%' THEN
        cut := position(' · for ' IN note);
        kept := CASE WHEN cut > 0 THEN left(note, cut - 1) ELSE note END;
        IF kept ~ '^WEB ORDER( · DELIVERY)? · NOT PAID: [^·]+ · quoted [$][0-9]+[.][0-9]{2}$' THEN
          RETURN kept;
        END IF;
      END IF;
      RETURN NULL;
    END;
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION privacy_redact_typed_text_object(o jsonb) RETURNS jsonb AS $fn$
    DECLARE
      r jsonb := o;
      kept text;
    BEGIN
      IF r IS NULL OR jsonb_typeof(r) <> 'object' THEN
        RETURN r;
      END IF;
      IF jsonb_typeof(r -> 'fulfillment') = 'object' AND (r -> 'fulfillment') ? 'note' THEN
        kept := privacy_shop_note(r -> 'fulfillment' ->> 'note');
        IF kept IS NULL THEN
          r := jsonb_set(r, '{fulfillment}', (r -> 'fulfillment') - 'note');
        ELSE
          r := jsonb_set(r, '{fulfillment,note}', to_jsonb(kept));
        END IF;
      END IF;
      RETURN privacy_strip_item_notes(r);
    END;
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION privacy_redact_typed_text_json(j jsonb) RETURNS jsonb AS $fn$
    DECLARE
      r jsonb := privacy_redact_typed_text_object(j);
    BEGIN
      IF r IS NOT NULL AND jsonb_typeof(r) = 'object' AND jsonb_typeof(r -> 'order') = 'object' THEN
        r := jsonb_set(r, '{order}', privacy_redact_typed_text_object(r -> 'order'));
      END IF;
      RETURN r;
    END;
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION forbid_mutation_except_redaction() RETURNS trigger AS $fn$
    DECLARE
      col text := TG_ARGV[0];
    BEGIN
      IF TG_OP = 'UPDATE'
        AND current_setting('cassidys.privacy_redaction', true) = 'on'
        AND (to_jsonb(NEW) - col) = (to_jsonb(OLD) - col)
        AND ((to_jsonb(NEW) -> col) = privacy_redact_order_json(to_jsonb(OLD) -> col)
          OR (to_jsonb(NEW) -> col) = privacy_redact_typed_text_json(to_jsonb(OLD) -> col))
      THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END;
    $fn$ LANGUAGE plpgsql;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The previous bodies (2026110908); history already redacted stays redacted.
  await sql`
    CREATE OR REPLACE FUNCTION forbid_mutation_except_redaction() RETURNS trigger AS $fn$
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
    $fn$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION privacy_redact_order_object(o jsonb) RETURNS jsonb AS $fn$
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
    $fn$ LANGUAGE plpgsql IMMUTABLE;

    DROP FUNCTION IF EXISTS privacy_redact_typed_text_json(jsonb);
    DROP FUNCTION IF EXISTS privacy_redact_typed_text_object(jsonb);
    DROP FUNCTION IF EXISTS privacy_shop_note(text);
    DROP FUNCTION IF EXISTS privacy_strip_item_notes(jsonb);
    DROP FUNCTION IF EXISTS privacy_strip_lines_notes(jsonb);
    DROP FUNCTION IF EXISTS privacy_strip_line_note(jsonb);
  `.execute(db);
}
