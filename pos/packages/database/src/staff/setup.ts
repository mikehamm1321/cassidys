import type { IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { hashPin, verifyPin } from './crypto';

/**
 * M10-T03b: setting up a shop hub for the first time, in production (threat T-07, risk R-26:
 * until now only the development seed could make an owner, with PIN 1234). Run by the person
 * installing the hub (`pnpm hub:setup`); the hub never does this by itself.
 */
export class SetupError extends Error {
  constructor(
    readonly kind: 'INVALID' | 'OWNER_EXISTS' | 'NO_LOCATION' | 'PIN_IN_USE',
    message: string,
  ) {
    super(message);
  }
}

/** The shop's location row: created when missing, never changed when present. */
export async function ensureLocation(
  db: Db,
  input: {
    slug: string;
    name: string;
    timeZone: string;
    cutoff: string;
    ids: IdGen;
  },
): Promise<{ id: string; created: boolean }> {
  if (!/^[a-z0-9_]{2,40}$/.test(input.slug))
    throw new SetupError('INVALID', 'The location id is 2 to 40 lowercase letters, digits or _');
  const name = input.name.trim();
  if (name.length < 1 || name.length > 80)
    throw new SetupError('INVALID', 'The shop name is 1 to 80 characters');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input.timeZone });
  } catch {
    throw new SetupError('INVALID', `Unknown time zone ${input.timeZone}`);
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.cutoff))
    throw new SetupError('INVALID', 'The business-day cutoff is HH:MM, like 04:00');
  const existing = await db
    .selectFrom('locations')
    .select('id')
    .where('slug', '=', input.slug)
    .executeTakeFirst();
  if (existing) return { id: existing.id, created: false };
  const id = input.ids.next();
  await db
    .insertInto('locations')
    .values({
      id,
      slug: input.slug,
      name,
      timezone: input.timeZone,
      business_day_cutoff: input.cutoff,
      currency: 'USD',
      settings: JSON.stringify({}),
    })
    .onConflict((oc) => oc.column('slug').doNothing())
    .execute();
  const row = await db
    .selectFrom('locations')
    .select('id')
    .where('slug', '=', input.slug)
    .executeTakeFirstOrThrow();
  return { id: row.id, created: row.id === id };
}

/** PINs people pick most often that no rule below catches (keypad columns, dates, jokes). */
const COMMON = new Set(['2580', '0852', '1004', '2000', '1010', '6969', '1379', '1590', '7777']);

/**
 * A PIN anyone would try first is refused for the owner: the same digit repeated (0000), a run
 * up or down (1234, 9876, also 7890), two digits taking turns (1212), pairs (1122), and a few
 * common ones (2580). Q-49: PINs are 4 digits for now; up to 6 are accepted.
 */
export function obviousPin(pin: string): boolean {
  // Digits only (checked before), so one character per digit.
  const digits = pin.split('').map(Number);
  const same = digits.every((d) => d === digits[0]);
  const step = (dir: number) =>
    digits.every((d, i) => i === 0 || d === ((digits[i - 1] ?? 0) + dir + 10) % 10);
  const alternating = digits.every((d, i) => d === digits[i % 2]);
  const pairs =
    digits.length % 2 === 0 && digits.every((d, i) => i % 2 === 0 || d === digits[i - 1]);
  return same || step(1) || step(-1) || alternating || pairs || COMMON.has(pin);
}

/**
 * The first owner, with the PIN they chose. Refused when the location already has an active
 * owner: more staff are added by the owner in the app (STAFF_MANAGE), never by this command.
 */
export async function createFirstOwner(
  db: Db,
  input: {
    locationId: string;
    displayName: string;
    pin: string;
    now: Date;
    ids: IdGen;
  },
): Promise<{ employeeId: string }> {
  const displayName = input.displayName.trim();
  if (displayName.length < 1 || displayName.length > 60)
    throw new SetupError('INVALID', 'The owner name is 1 to 60 characters');
  if (!/^\d{4,6}$/.test(input.pin)) throw new SetupError('INVALID', 'The PIN is 4 to 6 digits');
  if (obviousPin(input.pin))
    throw new SetupError(
      'INVALID',
      'Choose a PIN that is not a repeated digit or a run like 1234 (anyone would try those)',
    );
  const pinHash = await hashPin(input.pin);
  return db.transaction().execute(async (trx) => {
    // One setup at a time per location: a second run waits, then finds the owner.
    const location = await trx
      .selectFrom('locations')
      .select('id')
      .where('id', '=', input.locationId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!location) throw new SetupError('NO_LOCATION', 'Create the location first');
    const owner = await trx
      .selectFrom('employees')
      .select('id')
      .where('location_id', '=', input.locationId)
      .where('role_id', '=', 'OWNER')
      .where('active', '=', true)
      .executeTakeFirst();
    if (owner)
      throw new SetupError(
        'OWNER_EXISTS',
        'This shop already has an owner; add staff from the app (Staff), not with setup',
      );
    // Sign-in is by PIN alone: two people with one PIN would sign in as each other (review
    // finding; the app checks the same when a PIN is set).
    const staff = await trx
      .selectFrom('employees')
      .select('pin_hash')
      .where('location_id', '=', input.locationId)
      .where('active', '=', true)
      .execute();
    for (const e of staff)
      if (await verifyPin(input.pin, e.pin_hash))
        throw new SetupError('PIN_IN_USE', 'Someone already uses that PIN; choose another');
    const employeeId = input.ids.next();
    await trx
      .insertInto('employees')
      .values({
        id: employeeId,
        location_id: input.locationId,
        display_name: displayName,
        role_id: 'OWNER',
        pin_hash: pinHash,
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: input.now,
        updated_at: input.now,
      })
      .execute();
    await trx
      .insertInto('audit_logs')
      .values({
        id: input.ids.next(),
        location_id: input.locationId,
        occurred_at: input.now,
        actor_employee_id: null,
        device_id: null,
        action: 'FIRST_OWNER_CREATED',
        target_type: 'employee',
        target_id: employeeId,
        reason: 'hub setup',
        request_id: null,
        details: JSON.stringify({}),
      })
      .execute();
    return { employeeId };
  });
}
