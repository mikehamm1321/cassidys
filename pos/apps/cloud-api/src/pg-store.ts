import type pg from 'pg';
import type {
  AiCart,
  AiRelayResult,
  AiRelayStatus,
  OnlineOrderRequest,
  OnlineOrderResult,
  OnlineOrderStatus,
} from '@cassidys/contracts';
import {
  PhoneLimitReached,
  type AiFulfillment,
  type AiRelayStore,
  type OrderingStore,
  type StoredAiOrder,
  type StoredMenu,
  type StoredOrder,
} from '@cassidys/ordering';

/**
 * M8-T01b: the ordering service's own small PostgreSQL store (ADR-0015). Three tables: the
 * menu the hub last published, its last heartbeat, and the orders that are open or closed
 * within the keeping time. Each promise of the store is one statement, so two requests
 * arriving together cannot break it: one order per key, a claim only inside the time
 * limit, one answer.
 */

/** Creates what is missing. Safe to run at every start. */
export async function migrateOrdering(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ordering_schema (version integer PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS ordering_menu (
      only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
      version_id uuid NOT NULL,
      version integer NOT NULL CHECK (version >= 1),
      published_at timestamptz NOT NULL,
      store_name text NOT NULL,
      phone text,
      time_zone text NOT NULL,
      document jsonb NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ordering_heartbeat (
      only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
      at timestamptz NOT NULL,
      accepting boolean NOT NULL,
      delivery boolean NOT NULL
    );
    -- M8-T07b: whether the hub can text a customer about their order. A database made before
    -- it gains the column; no word from the hub yet means it cannot.
    ALTER TABLE ordering_heartbeat ADD COLUMN IF NOT EXISTS texts boolean NOT NULL DEFAULT false;
    ALTER TABLE ordering_heartbeat ADD COLUMN IF NOT EXISTS phone_orders boolean;
    CREATE TABLE IF NOT EXISTS ordering_orders (
      id uuid PRIMARY KEY,
      key_hash text NOT NULL UNIQUE,
      body_hash text NOT NULL,
      received_at timestamptz NOT NULL,
      closed_at timestamptz,
      status text NOT NULL CHECK (status IN ('RECEIVED','CLAIMED','ACCEPTED','REFUSED','EXPIRED')),
      menu_version_id uuid NOT NULL,
      quoted_total_cents bigint NOT NULL CHECK (quoted_total_cents >= 0),
      request jsonb NOT NULL,
      result jsonb,
      CHECK ((status IN ('RECEIVED','CLAIMED')) = (closed_at IS NULL)),
      CHECK ((status IN ('ACCEPTED','REFUSED')) = (result IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS ordering_orders_open
      ON ordering_orders (status, received_at) WHERE status IN ('RECEIVED','CLAIMED');
    CREATE INDEX IF NOT EXISTS ordering_orders_closed
      ON ordering_orders (closed_at) WHERE closed_at IS NOT NULL;
    -- 3 (w87): when the hub claimed an order, so one it took and never answered is closed
    -- after a while and forgotten like any closed order; and a keyed hash of the customer's
    -- phone, for "one waiting order per number". Older rows keep NULL in both.
    ALTER TABLE ordering_orders ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
    ALTER TABLE ordering_orders ADD COLUMN IF NOT EXISTS phone_hash text;
    CREATE INDEX IF NOT EXISTS ordering_orders_open_phone
      ON ordering_orders (phone_hash) WHERE status IN ('RECEIVED','CLAIMED');
    -- 4 (M7-T13, ADR-0018): AI phone orders on their way to the hub. One row per try under a
    -- call id; at most one of them open or placed. The caller's name and phone go with the
    -- row, the keeping time after it closes.
    CREATE TABLE IF NOT EXISTS ordering_ai_orders (
      id uuid PRIMARY KEY,
      key_id text NOT NULL,
      external_order_id text NOT NULL,
      attempt integer NOT NULL CHECK (attempt >= 0),
      request_hash text NOT NULL,
      status text NOT NULL
        CHECK (status IN ('RECEIVED','CLAIMED','PLACED','REFUSED','WITHDRAWN')),
      received_at timestamptz NOT NULL,
      claimed_at timestamptz,
      closed_at timestamptz,
      caller_name text,
      caller_phone text,
      fulfillment jsonb NOT NULL,
      cart jsonb NOT NULL,
      menu_version_id uuid NOT NULL,
      quoted_total_cents bigint NOT NULL CHECK (quoted_total_cents >= 0),
      result jsonb,
      UNIQUE (key_id, external_order_id, attempt),
      CHECK ((status IN ('PLACED','REFUSED')) = (result IS NOT NULL)),
      CHECK (status NOT IN ('PLACED','REFUSED','WITHDRAWN') OR closed_at IS NOT NULL),
      CHECK (status <> 'RECEIVED' OR closed_at IS NULL)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ordering_ai_orders_active
      ON ordering_ai_orders (key_id, external_order_id)
      WHERE status IN ('RECEIVED','CLAIMED','PLACED');
    CREATE INDEX IF NOT EXISTS ordering_ai_orders_received
      ON ordering_ai_orders (received_at) WHERE status = 'RECEIVED';
    CREATE INDEX IF NOT EXISTS ordering_ai_orders_closed
      ON ordering_ai_orders (closed_at) WHERE closed_at IS NOT NULL;
    INSERT INTO ordering_schema (version) VALUES (1), (2), (3), (4) ON CONFLICT DO NOTHING;
  `);
}

interface OrderRow {
  id: string;
  key_hash: string;
  body_hash: string;
  received_at: Date;
  claimed_at: Date | null;
  closed_at: Date | null;
  phone_hash: string | null;
  status: OnlineOrderStatus;
  menu_version_id: string;
  quoted_total_cents: string;
  request: OnlineOrderRequest;
  result: OnlineOrderResult | null;
}

const toOrder = (row: OrderRow): StoredOrder => ({
  id: row.id,
  keyHash: row.key_hash,
  bodyHash: row.body_hash,
  receivedAt: row.received_at,
  claimedAt: row.claimed_at,
  closedAt: row.closed_at,
  phoneHash: row.phone_hash,
  status: row.status,
  menuVersionId: row.menu_version_id,
  quotedTotalCents: Number(row.quoted_total_cents),
  request: row.request,
  result: row.result,
});

/** RECEIVED orders at or past the cutoff become EXPIRED, for good. */
const EXPIRE = `
  UPDATE ordering_orders SET status = 'EXPIRED', closed_at = $2
  WHERE status = 'RECEIVED' AND received_at <= $1`;

/**
 * One statement closes both kinds of overdue order: never taken ($1), and taken but never
 * answered ($2, counted from the claim; a row from before claimed_at counts from when it
 * was received). The claim time is kept, so the status page can tell the two apart.
 */
const CLOSE_OVERDUE = `
  UPDATE ordering_orders SET
    status = 'EXPIRED',
    closed_at = $3,
    claimed_at = CASE WHEN status = 'CLAIMED' THEN COALESCE(claimed_at, received_at) ELSE claimed_at END
  WHERE (status = 'RECEIVED' AND received_at <= $1)
     OR (status = 'CLAIMED' AND COALESCE(claimed_at, received_at) <= $2)`;

const WAITING_FOR_PHONE = `
  SELECT count(*) AS n FROM ordering_orders
  WHERE phone_hash = $1
    AND (status = 'CLAIMED' OR (status = 'RECEIVED' AND received_at > $2))`;

/** First key of the per-phone advisory lock: keeps it apart from any other lock in the database. */
const PHONE_LOCK = 0x0a6_03a;

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export function pgOrderingStore(pool: pg.Pool): OrderingStore {
  const one = async (sql: string, values: unknown[]): Promise<StoredOrder | undefined> => {
    const found = await pool.query<OrderRow>(sql, values);
    return found.rows[0] === undefined ? undefined : toOrder(found.rows[0]);
  };
  return {
    menu: async () => {
      const found = await pool.query<{
        version_id: string;
        version: number;
        published_at: Date;
        store_name: string;
        phone: string | null;
        time_zone: string;
        document: StoredMenu['document'];
      }>('SELECT * FROM ordering_menu');
      const row = found.rows[0];
      return row === undefined
        ? undefined
        : {
            versionId: row.version_id,
            version: row.version,
            publishedAt: row.published_at.toISOString(),
            storeName: row.store_name,
            phone: row.phone,
            timeZone: row.time_zone,
            document: row.document,
          };
    },
    saveMenu: async (menu) => {
      // One statement: kept only when it is not older than what is there.
      const saved = await pool.query(
        `INSERT INTO ordering_menu (version_id, version, published_at, store_name, phone, time_zone, document)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT (only_row) DO UPDATE SET
           version_id = EXCLUDED.version_id, version = EXCLUDED.version,
           published_at = EXCLUDED.published_at, store_name = EXCLUDED.store_name,
           phone = EXCLUDED.phone, time_zone = EXCLUDED.time_zone, document = EXCLUDED.document
         WHERE EXCLUDED.version >= ordering_menu.version
         RETURNING version`,
        [
          menu.versionId,
          menu.version,
          menu.publishedAt,
          menu.storeName,
          menu.phone,
          menu.timeZone,
          JSON.stringify(menu.document),
        ],
      );
      return saved.rowCount === 1;
    },
    heartbeat: async () => {
      const found = await pool.query<{
        at: Date;
        accepting: boolean;
        delivery: boolean;
        texts: boolean;
        phone_orders: boolean | null;
      }>('SELECT at, accepting, delivery, texts, phone_orders FROM ordering_heartbeat');
      const row = found.rows[0];
      return row === undefined
        ? undefined
        : {
            at: row.at,
            accepting: row.accepting,
            delivery: row.delivery,
            texts: row.texts,
            ...(row.phone_orders === null ? {} : { phoneOrders: row.phone_orders }),
          };
    },
    saveHeartbeat: async (beat) => {
      await pool.query(
        `INSERT INTO ordering_heartbeat (at, accepting, delivery, texts, phone_orders)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (only_row) DO UPDATE SET
           at = EXCLUDED.at, accepting = EXCLUDED.accepting, delivery = EXCLUDED.delivery,
           texts = EXCLUDED.texts, phone_orders = EXCLUDED.phone_orders
         WHERE EXCLUDED.at >= ordering_heartbeat.at`,
        [beat.at, beat.accepting, beat.delivery, beat.texts, beat.phoneOrders ?? null],
      );
    },
    createOrder: async (order, phoneLimit) => {
      const insert = (db: Queryable) =>
        db.query<OrderRow>(
          `INSERT INTO ordering_orders
             (id, key_hash, body_hash, received_at, closed_at, status, menu_version_id,
              quoted_total_cents, request, result, claimed_at, phone_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)
           ON CONFLICT (key_hash) DO NOTHING
           RETURNING *`,
          [
            order.id,
            order.keyHash,
            order.bodyHash,
            order.receivedAt,
            order.closedAt,
            order.status,
            order.menuVersionId,
            order.quotedTotalCents,
            JSON.stringify(order.request),
            order.result === null ? null : JSON.stringify(order.result),
            order.claimedAt,
            order.phoneHash,
          ],
        );
      const byKey = (db: Queryable) =>
        db.query<OrderRow>('SELECT * FROM ordering_orders WHERE key_hash = $1', [order.keyHash]);
      const settle = async (made: pg.QueryResult<OrderRow>, db: Queryable) => {
        if (made.rows[0] !== undefined) return { order: toOrder(made.rows[0]), created: true };
        // The key was taken by a copy of this press that got there first.
        const existing = (await byKey(db)).rows[0];
        if (existing === undefined) throw new Error('order vanished between insert and read');
        return { order: toOrder(existing), created: false };
      };
      if (phoneLimit === undefined || order.phoneHash === null)
        return settle(await insert(pool), pool);
      // A6 3a: count and insert under one lock per phone hash, held to the commit, so two
      // presses from one phone at once are counted one after the other. Read committed: each
      // statement after the lock sees what the other press committed.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
          PHONE_LOCK,
          order.phoneHash,
        ]);
        const prior = (await byKey(client)).rows[0];
        if (prior !== undefined) {
          await client.query('COMMIT');
          return { order: toOrder(prior), created: false };
        }
        const counted = await client.query<{ n: string }>(WAITING_FOR_PHONE, [
          order.phoneHash,
          phoneLimit.cutoff,
        ]);
        if (Number(counted.rows[0]?.n ?? 0) >= phoneLimit.max) throw new PhoneLimitReached();
        const made = await insert(client);
        await client.query('COMMIT');
        return await settle(made, pool);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    order: async (id, cutoff, now) => {
      await pool.query(EXPIRE, [cutoff, now]);
      return one('SELECT * FROM ordering_orders WHERE id = $1', [id]);
    },
    orderByKey: (keyHash) => one('SELECT * FROM ordering_orders WHERE key_hash = $1', [keyHash]),
    // N-11 (S-2): every order the shop has not answered, also the ones the hub claimed. The
    // partial index `ordering_orders_open` (status, received_at) covers exactly these rows.
    waiting: async (cutoff) => {
      const found = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM ordering_orders
         WHERE (status = 'CLAIMED' AND result IS NULL)
            OR (status = 'RECEIVED' AND received_at > $1)`,
        [cutoff],
      );
      return Number(found.rows[0]?.n ?? 0);
    },
    waitingForPhone: async (phoneHash, cutoff) => {
      const found = await pool.query<{ n: string }>(WAITING_FOR_PHONE, [phoneHash, cutoff]);
      return Number(found.rows[0]?.n ?? 0);
    },
    closeOverdue: async (cutoff, staleBefore, now) =>
      (await pool.query(CLOSE_OVERDUE, [cutoff, staleBefore, now])).rowCount ?? 0,
    openOrders: async (cutoff, now, limit) => {
      await pool.query(EXPIRE, [cutoff, now]);
      const of = async (status: OnlineOrderStatus) =>
        (
          await pool.query<OrderRow>(
            `SELECT * FROM ordering_orders WHERE status = $1 ORDER BY received_at, id LIMIT $2`,
            [status, limit],
          )
        ).rows.map(toOrder);
      return { received: await of('RECEIVED'), claimed: await of('CLAIMED') };
    },
    claimOrder: async (id, cutoff, now) =>
      // One statement decides: inside the time limit it is claimed, past it it is expired.
      // Any other status is left as it is, and read afterwards (a fresh look, so a change
      // that won a race is what is answered).
      (await one(
        `UPDATE ordering_orders SET
           status = CASE WHEN received_at > $2 THEN 'CLAIMED' ELSE 'EXPIRED' END,
           closed_at = CASE WHEN received_at > $2 THEN NULL ELSE $3::timestamptz END,
           claimed_at = CASE WHEN received_at > $2 THEN $3::timestamptz ELSE NULL END
         WHERE id = $1 AND status = 'RECEIVED'
         RETURNING *`,
        [id, cutoff, now],
      )) ?? one('SELECT * FROM ordering_orders WHERE id = $1', [id]),
    settleOrder: async (id, result, now) =>
      // Only a claimed order takes an answer, and only one: a second answer changes nothing
      // and is shown the first.
      (await one(
        `UPDATE ordering_orders SET status = $2, result = $3::jsonb, closed_at = $4
         WHERE id = $1 AND status = 'CLAIMED'
         RETURNING *`,
        [id, result.outcome, JSON.stringify(result), now],
      )) ?? one('SELECT * FROM ordering_orders WHERE id = $1', [id]),
    purgeClosedBefore: async (before) => {
      const gone = await pool.query(
        'DELETE FROM ordering_orders WHERE closed_at IS NOT NULL AND closed_at <= $1',
        [before],
      );
      return gone.rowCount ?? 0;
    },
  };
}

interface AiOrderRow {
  id: string;
  key_id: string;
  external_order_id: string;
  attempt: number;
  request_hash: string;
  status: AiRelayStatus;
  received_at: Date;
  claimed_at: Date | null;
  closed_at: Date | null;
  caller_name: string | null;
  caller_phone: string | null;
  fulfillment: AiFulfillment;
  cart: AiCart;
  menu_version_id: string;
  quoted_total_cents: string;
  result: AiRelayResult | null;
}

const toAiOrder = (row: AiOrderRow): StoredAiOrder => ({
  id: row.id,
  keyId: row.key_id,
  externalOrderId: row.external_order_id,
  attempt: row.attempt,
  requestHash: row.request_hash,
  status: row.status,
  receivedAt: row.received_at,
  claimedAt: row.claimed_at,
  closedAt: row.closed_at,
  callerName: row.caller_name,
  callerPhone: row.caller_phone,
  fulfillment: row.fulfillment,
  cart: row.cart,
  menuVersionId: row.menu_version_id,
  quotedTotalCents: Number(row.quoted_total_cents),
  result: row.result,
});

const ACTIVE_AI = `status IN ('RECEIVED','CLAIMED','PLACED')`;

/**
 * M7-T13: AI phone orders in PostgreSQL. Each transition is one UPDATE guarded by the status
 * it starts from, so a claim and the agent's timeout arriving together (on one instance or
 * two) end as exactly one of them: the loser's UPDATE finds no row and reads the winner's.
 * A partial unique index keeps one open or placed order per (key, call id).
 */
export function pgAiRelayStore(pool: pg.Pool): AiRelayStore {
  const one = async (sql: string, values: unknown[]): Promise<StoredAiOrder | undefined> => {
    const found = await pool.query<AiOrderRow>(sql, values);
    return found.rows[0] === undefined ? undefined : toAiOrder(found.rows[0]);
  };
  const byId = (id: string) => one('SELECT * FROM ordering_ai_orders WHERE id = $1', [id]);
  const active = (keyId: string, externalOrderId: string) =>
    one(
      `SELECT * FROM ordering_ai_orders
       WHERE key_id = $1 AND external_order_id = $2 AND ${ACTIVE_AI}`,
      [keyId, externalOrderId],
    );
  return {
    activeAiOrder: active,
    nextAiAttempt: async (keyId, externalOrderId) => {
      const found = await pool.query<{ next: number }>(
        `SELECT COALESCE(max(attempt) + 1, 0)::integer AS next FROM ordering_ai_orders
         WHERE key_id = $1 AND external_order_id = $2`,
        [keyId, externalOrderId],
      );
      return found.rows[0]?.next ?? 0;
    },
    createAiOrder: async (order) => {
      // Any unique rule (the id, the try number, one active per call id) makes it a no-op.
      const made = await one(
        `INSERT INTO ordering_ai_orders
           (id, key_id, external_order_id, attempt, request_hash, status, received_at,
            claimed_at, closed_at, caller_name, caller_phone, fulfillment, cart,
            menu_version_id, quoted_total_cents, result)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15,
                 $16::jsonb)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          order.id,
          order.keyId,
          order.externalOrderId,
          order.attempt,
          order.requestHash,
          order.status,
          order.receivedAt,
          order.claimedAt,
          order.closedAt,
          order.callerName,
          order.callerPhone,
          JSON.stringify(order.fulfillment),
          JSON.stringify(order.cart),
          order.menuVersionId,
          order.quotedTotalCents,
          order.result === null ? null : JSON.stringify(order.result),
        ],
      );
      if (made !== undefined) return { order: made, created: true };
      return { order: await active(order.keyId, order.externalOrderId), created: false };
    },
    aiOrder: byId,
    receivedAiOrders: async (after, limit) =>
      (
        await pool.query<AiOrderRow>(
          `SELECT * FROM ordering_ai_orders WHERE status = 'RECEIVED' AND received_at > $1
           ORDER BY received_at, id LIMIT $2`,
          [after, limit],
        )
      ).rows.map(toAiOrder),
    claimAiOrder: async (id, after, now) =>
      (await one(
        `UPDATE ordering_ai_orders SET
           status = CASE WHEN received_at > $2 THEN 'CLAIMED' ELSE 'WITHDRAWN' END,
           claimed_at = CASE WHEN received_at > $2 THEN $3::timestamptz ELSE NULL END,
           closed_at = CASE WHEN received_at > $2 THEN NULL ELSE $3::timestamptz END
         WHERE id = $1 AND status = 'RECEIVED'
         RETURNING *`,
        [id, after, now],
      )) ?? byId(id),
    withdrawAiOrder: async (id, now) =>
      (await one(
        `UPDATE ordering_ai_orders SET status = 'WITHDRAWN', closed_at = $2
         WHERE id = $1 AND status = 'RECEIVED'
         RETURNING *`,
        [id, now],
      )) ?? byId(id),
    settleAiOrder: async (id, result, now) =>
      (await one(
        `UPDATE ordering_ai_orders SET
           status = $2, result = $3::jsonb, closed_at = COALESCE(closed_at, $4)
         WHERE id = $1 AND status = 'CLAIMED'
         RETURNING *`,
        [id, result.outcome, JSON.stringify(result), now],
      )) ?? byId(id),
    waitingAiOrders: async (receivedAfter, claimedAfter) => {
      const found = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM ordering_ai_orders
         WHERE (status = 'RECEIVED' AND received_at > $1)
            OR (status = 'CLAIMED' AND closed_at IS NULL
                AND COALESCE(claimed_at, received_at) > $2)`,
        [receivedAfter, claimedAfter],
      );
      return Number(found.rows[0]?.n ?? 0);
    },
    closeOverdueAiOrders: async (receivedBefore, claimedBefore, now) =>
      (
        await pool.query(
          `UPDATE ordering_ai_orders SET
             status = CASE WHEN status = 'RECEIVED' THEN 'WITHDRAWN' ELSE status END,
             closed_at = $3
           WHERE (status = 'RECEIVED' AND received_at <= $1)
              OR (status = 'CLAIMED' AND closed_at IS NULL
                  AND COALESCE(claimed_at, received_at) <= $2)`,
          [receivedBefore, claimedBefore, now],
        )
      ).rowCount ?? 0,
    purgeAiOrdersClosedBefore: async (before) =>
      (
        await pool.query(
          'DELETE FROM ordering_ai_orders WHERE closed_at IS NOT NULL AND closed_at <= $1',
          [before],
        )
      ).rowCount ?? 0,
  };
}
