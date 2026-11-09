import { describe, expect, it } from 'vitest';
import {
  emptyAlertState,
  evaluateAlerts,
  type AlertState,
  type CheckResult,
} from '../src/monitoring/alerts';

/**
 * M10-T07: when the monitor tells the owner's phone. A blip is not an alert (seen twice in a
 * row first), a real problem is sent once and then reminded hourly while critical, getting
 * worse is sent at once, and the fix is sent too. Checks that did not run change nothing.
 */
const t = (minute: number) => new Date(Date.UTC(2026, 10, 9, 19, minute)).toISOString();
const check = (id: string, severity: CheckResult['severity'], summary = `${id} ${severity}`) => ({
  id,
  severity,
  summary,
});

function run(results: CheckResult[][], start: AlertState = emptyAlertState()) {
  let state = start;
  const sent: string[] = [];
  results.forEach((r, minute) => {
    const out = evaluateAlerts(state, r, t(minute));
    state = out.state;
    for (const n of out.notifications) sent.push(`${String(minute)} ${n.kind} ${n.checkId}`);
  });
  return { state, sent };
}

describe('alert rules (M10-T07)', () => {
  it('ignores a single blip, alerts on the second bad run, and says when it is fixed', () => {
    const { sent } = run([
      [check('hub', 'critical')],
      [check('hub', 'ok')],
      [check('hub', 'critical')],
      [check('hub', 'critical')],
      [check('hub', 'critical')],
      [check('hub', 'ok')],
    ]);
    expect(sent).toEqual(['3 FIRING hub', '5 RESOLVED hub']);
  });

  it('reminds hourly while critical, never for a warning', () => {
    const bad = Array.from({ length: 125 }, () => [
      check('disk', 'critical'),
      check('queue', 'warning'),
    ]);
    const { sent } = run(bad);
    expect(sent).toEqual([
      '1 FIRING disk',
      '1 FIRING queue',
      '61 REMINDER disk',
      '121 REMINDER disk',
    ]);
  });

  it('sends a change for the worse at once, and a change for the better without a new alarm', () => {
    const { sent, state } = run([
      [check('backups', 'warning')],
      [check('backups', 'warning')],
      [check('backups', 'critical')],
      [check('backups', 'warning')],
    ]);
    expect(sent).toEqual(['1 FIRING backups', '2 ESCALATED backups']);
    expect(state.alerts['backups']).toMatchObject({ severity: 'warning', since: t(0) });
  });

  it('keeps an alert as it was when its check could not run this time', () => {
    const first = run([[check('outbox', 'critical')], [check('outbox', 'critical')]]);
    const out = evaluateAlerts(first.state, [check('hub', 'ok')], t(5));
    expect(out.notifications).toEqual([]);
    expect(out.state.alerts['outbox']).toEqual(first.state.alerts['outbox']);
  });

  it('carries the summary and the time the problem started', () => {
    const out = run([
      [check('hub', 'critical', 'The hub does not answer')],
      [check('hub', 'critical', 'The hub does not answer (2 minutes)')],
    ]);
    const n = evaluateAlerts(
      run([[check('hub', 'critical', 'a')]]).state,
      [check('hub', 'critical', 'The hub does not answer')],
      t(1),
    ).notifications[0];
    expect(n).toMatchObject({
      kind: 'FIRING',
      checkId: 'hub',
      severity: 'critical',
      summary: 'The hub does not answer',
      since: t(0),
    });
    expect(out.state.alerts['hub']?.summary).toBe('The hub does not answer (2 minutes)');
  });

  it('a problem that clears before it was ever sent sends nothing', () => {
    const { sent, state } = run([[check('hub', 'critical')], [check('hub', 'ok')]]);
    expect(sent).toEqual([]);
    expect(state).toEqual(emptyAlertState());
  });
});
