import { describe, expect, it } from 'vitest';
import { HUB_TOUCH_LAG_MS, IdleTracker, idleTimes } from '../src/state/idle';

const S = 1000;

describe('the back office follows the hub idle rule (wave 25)', () => {
  it('with the two-minute default: locks at 110 s, warns 30 s before, tells the hub once a minute', () => {
    expect(idleTimes(120)).toEqual({
      idleMs: 120 * S,
      slackMs: 10 * S,
      warnMs: 30 * S,
      keepAliveEveryMs: 60 * S,
    });
    const t = new IdleTracker(0, idleTimes(120));
    expect(t.phase(79 * S)).toBe('active');
    expect(t.phase(80 * S)).toBe('warning');
    expect(t.phase(110 * S)).toBe('expired');
  });

  it('turns a burst of typing into one request now and one trailing request a minute later', () => {
    const t = new IdleTracker(0, idleTimes(120));
    expect(t.activity(5 * S)).toEqual({ kind: 'at', at: 60 * S });
    expect(t.activity(30 * S)).toEqual({ kind: 'none' });
    t.keptAlive(60 * S);
    expect(t.activity(61 * S)).toEqual({ kind: 'at', at: 120 * S });
    t.keptAlive(120 * S);
    expect(t.activity(200 * S)).toEqual({ kind: 'now' });
    // Activity moves the lock: 110 s after the last touch.
    expect(t.lockAt()).toBe(310 * S);
  });

  it('short hub limits still leave room for the notice and the keep-alive', () => {
    const times = idleTimes(10);
    expect(times.slackMs).toBeGreaterThan(0);
    expect(times.warnMs).toBeGreaterThan(0);
    expect(times.keepAliveEveryMs).toBeLessThan(times.idleMs - times.slackMs);
  });

  // The hub ends a session once lastSeen + idle has passed, and only moves lastSeen when 10 s
  // passed since the last move. Whatever the person does, the screen locks before the hub
  // refuses, and an untouched screen locks no later than the idle time after the last touch.
  it('never lets the hub end a session the screen still shows as signed in', () => {
    let locks = 0;
    for (const idleSeconds of [120, 30, 300]) {
      const times = idleTimes(idleSeconds);
      let seed = idleSeconds;
      const random = () => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed / 2 ** 31;
      };
      for (let run = 0; run < 50; run++) {
        const t = new IdleTracker(0, times);
        let hubSeen = 0;
        let scheduled: number | undefined;
        let lastTouch = 0;
        // Spells of work and of quiet, each up to 200 s: some quiet spells are long enough to lock.
        let working = true;
        let spellEnds = 0;
        const request = (now: number) => {
          if (now - hubSeen >= HUB_TOUCH_LAG_MS) hubSeen = now;
          t.keptAlive(now);
        };
        for (let now = 0; now < 900 * S; now += 500) {
          if (t.phase(now) === 'expired') {
            expect(now - lastTouch).toBeLessThanOrEqual(times.idleMs);
            locks++;
            break;
          }
          // The hub would refuse a request now: the screen must already be locked.
          expect(hubSeen + times.idleMs).toBeGreaterThan(now);
          if (scheduled !== undefined && now >= scheduled) {
            scheduled = undefined;
            request(now);
          }
          if (now >= spellEnds) {
            working = !working;
            spellEnds = now + Math.floor(random() * 200) * S;
          }
          if (working && random() < 0.2) {
            lastTouch = now;
            const next = t.activity(now);
            if (next.kind === 'now') request(now);
            else if (next.kind === 'at') scheduled = next.at;
          }
        }
      }
    }
    // The quiet spells did lock some sessions, so the checks above ran on both sides.
    expect(locks).toBeGreaterThan(20);
  });
});
