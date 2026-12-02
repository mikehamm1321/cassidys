import { sql, type Kysely } from 'kysely';

/**
 * M8-T07 order texts to a customer: a durable, idempotent queue on the hub.
 *
 * - One row per (order, kind): a repeated or concurrent enqueue finds the row already there.
 * - `opt_in` is recorded with the row and must be true: a row exists only because the customer
 *   said yes for that order.
 * - `phone` is a US number in E.164; `phone` and `body` are cleared (and the row FAILED with
 *   ERASED) when the customer is erased, and the retention sweep deletes rows after 30 days.
 * - `error_code` is a short code, never a provider's text (it could hold the number).
 * - `order_id` has no foreign key: a web order the shop could not take may never have become a
 *   hub order, and the customer still gets told.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE customer_messages (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      order_id uuid NOT NULL,
      kind text NOT NULL
        CHECK (kind IN ('ACCEPTED_PICKUP', 'ACCEPTED_DELIVERY', 'ACCEPTED_LATER', 'NOT_TAKEN')),
      phone text CHECK (phone IS NULL OR phone ~ '^[+]1[2-9][0-9]{2}[2-9][0-9]{6}$'),
      body text CHECK (body IS NULL OR length(body) BETWEEN 1 AND 160),
      opt_in boolean NOT NULL CHECK (opt_in),
      status text NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'SENDING', 'SENT', 'FAILED', 'EXPIRED')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_try_at timestamptz NOT NULL,
      queued_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      locked_by text CHECK (locked_by IS NULL OR length(locked_by) BETWEEN 1 AND 128),
      locked_at timestamptz,
      sent_at timestamptz,
      provider_message_id text
        CHECK (provider_message_id IS NULL OR provider_message_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
      error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Z0-9_]{1,40}$'),
      updated_at timestamptz NOT NULL,
      UNIQUE (order_id, kind),
      CHECK (expires_at > queued_at),
      -- Anything still to send has somewhere to send it and something to say.
      CHECK (status NOT IN ('QUEUED', 'SENDING') OR (phone IS NOT NULL AND body IS NOT NULL)),
      CHECK ((status = 'SENDING') = (locked_by IS NOT NULL AND locked_at IS NOT NULL)),
      CHECK ((status = 'SENT') = (sent_at IS NOT NULL))
    );
    CREATE INDEX customer_messages_due ON customer_messages(next_try_at)
      WHERE status IN ('QUEUED', 'SENDING');
    CREATE INDEX customer_messages_phone ON customer_messages(location_id, phone)
      WHERE phone IS NOT NULL;
    CREATE INDEX customer_messages_queued ON customer_messages(queued_at);
  `.execute(db);
}

// Development only: the table holds nothing the previous release reads.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS customer_messages`.execute(db);
}
