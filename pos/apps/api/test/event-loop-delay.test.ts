import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { Uuid } from '@cassidys/domain';
import { fakeClock } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import {
  EventLoopDelayMonitor,
  type DelayHistogram,
  type EventLoopDelaySource,
} from '../src/health/event-loop';
import { InternetMonitor } from '../src/health/internet';
import { healthRoutes } from '../src/routes/health';

/**
 * Support S0 "hub hanging": how late the hub's own event loop runs, for the monitor. A fake
 * histogram stands in for Node's; the window turns over when the test says so.
 */
const MS = 1_000_000; // the histogram counts nanoseconds

class FakeHistogram implements DelayHistogram {
  samples: number[] = [];
  enabled = false;
  enable(): boolean {
    this.enabled = true;
    return true;
  }
  disable(): boolean {
    this.enabled = false;
    return true;
  }
  reset(): void {
    this.samples = [];
  }
  get count(): number {
    return this.samples.length;
  }
  get max(): number {
    return Math.max(0, ...this.samples);
  }
  percentile(p: number): number {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
  }
  /** One timer tick that ran `lateMs` late (Node records the whole interval). */
  tick(lateMs: number, times = 1): void {
    for (let i = 0; i < times; i++) this.samples.push((20 + lateMs) * MS + 123);
  }
}

function fakeMonitor() {
  const histogram = new FakeHistogram();
  const monitor = new EventLoopDelayMonitor({ createHistogram: () => histogram });
  return { histogram, monitor };
}

describe('event-loop delay (Support S0, hub hanging)', () => {
  it('reports nothing until the loop has been measured', () => {
    const { monitor } = fakeMonitor();
    monitor.start();
    expect(monitor.snapshot()).toBeNull();
    monitor.stop();
  });

  it('reports whole milliseconds of lateness: p50, p99 and the longest', () => {
    const { histogram, monitor } = fakeMonitor();
    monitor.start();
    expect(histogram.enabled).toBe(true);
    histogram.tick(0, 98);
    histogram.tick(300);
    histogram.tick(1234);
    // The 20 ms the timer was meant to wait is not lateness.
    expect(monitor.snapshot()).toEqual({ p50: 0, p99: 300, max: 1234 });
    monitor.stop();
    expect(histogram.enabled).toBe(false);
  });

  it('forgets an old spike after the next full window', () => {
    const { histogram, monitor } = fakeMonitor();
    monitor.start();
    histogram.tick(0, 50);
    histogram.tick(900);
    monitor.rotate(); // the minute with the spike is over: it is still reported for a minute
    expect(histogram.count).toBe(0);
    histogram.tick(5, 10);
    expect(monitor.snapshot()).toEqual({ p50: 5, p99: 900, max: 900 });
    monitor.rotate(); // a quiet minute has passed since
    histogram.tick(5, 10);
    expect(monitor.snapshot()).toEqual({ p50: 5, p99: 5, max: 5 });
    monitor.rotate();
    monitor.rotate(); // two windows with nothing measured: nothing to say
    expect(monitor.snapshot()).toBeNull();
    monitor.stop();
  });

  it('a hold-up that ends as the window turns is not lost', () => {
    const { histogram, monitor } = fakeMonitor();
    monitor.start();
    histogram.tick(0, 40);
    monitor.rotate(1500); // the window timer itself ran 1.5 s late
    expect(monitor.snapshot()).toEqual({ p50: 0, p99: 0, max: 1500 });
    monitor.rotate(0);
    expect(monitor.snapshot()).toBeNull();
    monitor.stop();
  });

  it('the window turns every minute on its own timer, counting that timer running late', () => {
    vi.useFakeTimers();
    try {
      const histogram = new FakeHistogram();
      let t = 0;
      const monitor = new EventLoopDelayMonitor({ createHistogram: () => histogram, now: () => t });
      monitor.start();
      histogram.tick(0, 10);
      t = 61_500; // the loop was held up 1.5 s just as the minute ended
      vi.advanceTimersByTime(60_000);
      expect(histogram.count).toBe(0);
      expect(monitor.snapshot()).toEqual({ p50: 0, p99: 0, max: 1500 });
      t += 60_000;
      vi.advanceTimersByTime(60_000);
      expect(monitor.snapshot()).toBeNull();
      monitor.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a spike in the current window shows at once', () => {
    const { histogram, monitor } = fakeMonitor();
    monitor.start();
    histogram.tick(1, 30);
    monitor.rotate();
    histogram.tick(2000);
    expect(monitor.snapshot()?.max).toBe(2000);
    monitor.stop();
  });

  it('the real Node histogram starts, measures and stops without keeping the process alive', async () => {
    const monitor = new EventLoopDelayMonitor({ windowMs: 2000 });
    monitor.start();
    monitor.start(); // a second start is ignored
    await new Promise((done) => setTimeout(done, 200));
    const blockedUntil = Date.now() + 120;
    while (Date.now() < blockedUntil) {
      // hold the loop
    }
    await new Promise((done) => setTimeout(done, 40));
    const seen = monitor.snapshot();
    expect(seen).not.toBeNull();
    expect(Number.isInteger(seen?.p50)).toBe(true);
    expect(Number.isInteger(seen?.p99)).toBe(true);
    expect(seen?.max ?? 0).toBeGreaterThanOrEqual(60);
    monitor.stop();
    monitor.stop();
  });
});

describe('GET /v1/health eventLoopDelayMs', () => {
  function bareHealthApp(source: EventLoopDelaySource) {
    const app = Fastify();
    const clock = fakeClock('2026-11-16T19:00:00.000Z');
    app.decorate('clock', clock);
    app.decorate('config', loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_x' }));
    app.decorate('locationId', 'loc_x');
    app.decorate('location', {
      name: 'X',
      timeZone: 'America/Los_Angeles',
      businessDayCutoff: '04:00',
    });
    app.decorate('startedAt', clock.now());
    app.decorate('db', undefined);
    app.decorate('cards', undefined);
    app.decorate('onlineIntake', undefined);
    app.decorate('internet', new InternetMonitor({ url: undefined }));
    void app.register(healthRoutes, { prefix: '/v1', eventLoopDelay: source });
    return app;
  }

  it('shows the measured delay, starts the source with the app and stops it on close', async () => {
    const calls: string[] = [];
    let value: { p50: number; p99: number; max: number } | null = null;
    const app = bareHealthApp({
      start: () => calls.push('start'),
      stop: () => calls.push('stop'),
      snapshot: () => value,
    });
    await app.ready();
    expect(calls).toEqual(['start']);
    let res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.json<Record<string, unknown>>()['eventLoopDelayMs']).toBeNull();
    value = { p50: 3, p99: 2400, max: 5100 };
    res = await app.inject({ method: 'GET', url: '/v1/health' });
    // A slow loop is a number for the monitor: it does not change the status by itself.
    expect(res.statusCode).toBe(200);
    expect(res.json<Record<string, unknown>>()).toMatchObject({
      status: 'ok',
      eventLoopDelayMs: { p50: 3, p99: 2400, max: 5100 },
    });
    await app.close();
    expect(calls).toEqual(['start', 'stop']);
  });

  it('a source that throws leaves the field empty and health still answers', async () => {
    const app = bareHealthApp({
      start: () => undefined,
      stop: () => undefined,
      snapshot: () => {
        throw new Error('histogram broke');
      },
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/v1/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json<Record<string, unknown>>()['eventLoopDelayMs']).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('the full hub app answers with the field (whole numbers or null) and closes cleanly', async () => {
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test', APP_VERSION: '9.9.9' }),
      clock: fakeClock('2026-11-16T19:00:00.000Z'),
      idGen: { next: () => 'req-generated' as Uuid },
    });
    await app.ready();
    try {
      await new Promise((done) => setTimeout(done, 80));
      const res = await app.inject({ method: 'GET', url: '/v1/health' });
      const field = res.json<Record<string, unknown>>()['eventLoopDelayMs'];
      if (field !== null) {
        const { p50, p99, max } = field as Record<string, unknown>;
        for (const n of [p50, p99, max]) expect(Number.isInteger(n)).toBe(true);
      }
    } finally {
      await app.close();
    }
  });
});
