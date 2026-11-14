import { sql, type Kysely } from 'kysely';

/**
 * The owner's manager rules of 2026-11-14 (Q-73): "voids after send, opening tickets after
 * send to edit, no sales need manager."
 *
 * - Cashiers were given NO_SALE by 2026111003 on the earlier answer that it is pressed all
 *   day without a PIN (Q-55); they lose it, so each opening without a payment needs a
 *   manager's PIN and is logged with both names.
 * - ORDER_EDIT_SENT (add or change a line once the kitchen has the order) goes to managers
 *   and the owner.
 * Only these defaults change; anything else the owner edited on a role is left alone.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE roles SET permissions = permissions - 'NO_SALE' WHERE id = 'CASHIER';
    UPDATE roles SET permissions = permissions || '["ORDER_EDIT_SENT"]'::jsonb
      WHERE id IN ('MANAGER','OWNER') AND NOT permissions @> '["ORDER_EDIT_SENT"]'::jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE roles SET permissions = permissions - 'ORDER_EDIT_SENT';
    UPDATE roles SET permissions = permissions || '["NO_SALE"]'::jsonb
      WHERE id = 'CASHIER' AND NOT permissions @> '["NO_SALE"]'::jsonb;
  `.execute(db);
}
