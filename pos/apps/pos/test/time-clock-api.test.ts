import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { timeClockPunch } from '../src/api/time-clock';
import { DEVICE_TOKEN, DOWN, envelope, FakeHub } from './fake-hub';

/** Wave 24: a punch carries an Idempotency-Key, and a lost reply is resent with the same key. */
const PUNCHED = {
  employee: { id: '019a0000-0000-7000-8000-00000000000a', displayName: 'Owner (dev)' },
  status: 'WORKING',
  shift: {
    id: '019a0000-0000-7000-8000-0000000000b1',
    clockInAt: '2026-11-09T18:02:00.000Z',
    clockOutAt: null,
    breaks: [],
    workedMinutes: 0,
  },
  punched: { action: 'CLOCK_IN', at: '2026-11-09T18:02:00.000Z' },
};

describe('timeClockPunch', () => {
  let hub: FakeHub;
  beforeEach(() => {
    hub = new FakeHub();
    localStorage.clear();
    localStorage.setItem('cassidys.pos.deviceToken', DEVICE_TOKEN);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resends a punch whose reply was lost with the same key', async () => {
    let calls = 0;
    hub.on('POST', '/v1/time-clock/punch', () =>
      ++calls === 1 ? DOWN : { status: 200, body: PUNCHED },
    );
    hub.install();
    const after = await timeClockPunch('1234', 'CLOCK_IN');
    expect(after.status).toBe('WORKING');
    const sent = hub.callsTo('POST', '/v1/time-clock/punch');
    expect(sent).toHaveLength(2);
    const key = sent[0]?.headers['idempotency-key'];
    expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(sent[1]?.headers['idempotency-key']).toBe(key);
  });

  it('does not resend a refusal, and a new tap gets a new key', async () => {
    hub.on('POST', '/v1/time-clock/punch', envelope(409, 'ALREADY_CLOCKED_IN', 'Already in'));
    hub.install();
    await expect(timeClockPunch('1234', 'CLOCK_IN')).rejects.toMatchObject({ status: 409 });
    await expect(timeClockPunch('1234', 'CLOCK_IN')).rejects.toMatchObject({ status: 409 });
    const sent = hub.callsTo('POST', '/v1/time-clock/punch');
    expect(sent).toHaveLength(2);
    expect(sent[0]?.headers['idempotency-key']).not.toBe(sent[1]?.headers['idempotency-key']);
  });
});
