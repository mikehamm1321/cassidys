import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { outboxRetentionDaysFrom, privacySweepCommand } from '../src/customers/sweep-command';

/**
 * Quality review 2026-11-15, left after wave 25: `pnpm privacy:sweep` ran the privacy sweep
 * but not the queue retention the hub runs right after it every day. By hand it now does
 * both, with the hub's own rules for the setting.
 */
describe('OUTBOX_RETENTION_DAYS, read as the hub reads it', () => {
  it('unset, empty or 0 is off; 7 to 3650 is that many days', () => {
    for (const off of [undefined, '', '  ', '0']) expect(outboxRetentionDaysFrom(off)).toBe(0);
    expect(outboxRetentionDaysFrom('7')).toBe(7);
    expect(outboxRetentionDaysFrom('30')).toBe(30);
    expect(outboxRetentionDaysFrom('3650')).toBe(3650);
  });

  it('refuses anything else, so a typing mistake deletes nothing', () => {
    for (const bad of ['1', '6', '-7', '7.5', 'soon', '4000', '30 days'])
      expect(() => outboxRetentionDaysFrom(bad), bad).toThrow(RangeError);
  });
});

const base = testDatabaseBaseUrl();
const NOW = '2026-11-23T20:00:00.000Z';
const DAY = 86_400_000;
describe.skipIf(!base)('pnpm privacy:sweep runs the queue retention too', () => {
  let db: Db;
  const loc = systemIdGen.next();
  const device = systemIdGen.next();
  const clock = fakeClock(NOW);
  const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_sweep_command'),
      max: 2,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'sweep_command',
        name: 'Sweep shop',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: device,
        location_id: loc,
        name: 'Counter 1',
        kind: 'TERMINAL',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
  });
  beforeEach(async () => {
    await db.deleteFrom('outbox_events').execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** A message the queue sent `days` ago (or, with `sent` false, one still waiting). */
  async function message(days: number, sent = true): Promise<string> {
    const id = systemIdGen.next();
    await db
      .insertInto('outbox_events')
      .values({
        id,
        location_id: loc,
        topic: `menu.${loc}`,
        event_type: 'MenuChanged',
        payload: '{}',
        created_at: ago(days),
        available_at: ago(days),
        attempts: 0,
        last_error: null,
        locked_by: null,
        locked_at: null,
        published_at: sent ? ago(days) : null,
        dead_at: null,
      })
      .execute();
    return id;
  }
  const left = async () =>
    new Set((await db.selectFrom('outbox_events').select('id').execute()).map((r) => r.id));

  it('with the setting on: old sent messages go, and the answer counts them', async () => {
    const old = await message(60);
    const recent = await message(5);
    const waiting = await message(60, false);
    const said = await privacySweepCommand(db, { OUTBOX_RETENTION_DAYS: '30' }, clock);
    expect(await left()).toEqual(new Set([recent, waiting]));
    expect(await left()).not.toContain(old);
    const lines = said.trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^privacy sweep \(caller records older than 90 days\): 0 caller-ID/);
    expect(lines[1]).toBe(
      'queue retention (sent messages older than 30 days): 1 deleted of 3 looked at',
    );
  });

  it('with the setting unset: nothing in the queue is touched, and the answer says it is off', async () => {
    const old = await message(600);
    const said = await privacySweepCommand(db, {}, clock);
    expect(await left()).toEqual(new Set([old]));
    expect(said.trimEnd().split('\n')[1]).toBe(
      'queue retention: off (OUTBOX_RETENTION_DAYS is not set), nothing deleted',
    );
  });

  it('a setting the hub would refuse stops the command before anything is deleted', async () => {
    const old = await message(600);
    await db
      .insertInto('incoming_calls')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        source: 'SIMULATOR',
        external_id: 'sweep-1',
        line_label: 'Line 1',
        occurred_at: ago(400),
        received_at: ago(400),
        caller: JSON.stringify({ phone: '+18315550147' }),
        device_id: device,
        employee_id: null,
      })
      .execute();
    await expect(privacySweepCommand(db, { OUTBOX_RETENTION_DAYS: '3' }, clock)).rejects.toThrow(
      RangeError,
    );
    expect(await left()).toEqual(new Set([old]));
    // The privacy half did not run either: one bad setting, nothing half done.
    expect(await db.selectFrom('incoming_calls').select('id').execute()).toHaveLength(1);
  });
});
