import { describe, expect, it } from 'vitest';
import { MemoryIdempotencyStore } from '../src/idempotency';

/** Wave 24 review: the in-memory store keeps the same claim-token rules as Postgres. */
describe('MemoryIdempotencyStore claim tokens', () => {
  const at = (iso: string) => new Date(iso);
  const scope = 'POST /v1/things';

  it('takes over only a lapsed claim, and only when told the time', async () => {
    const store = new MemoryIdempotencyStore();
    const first = at('2026-11-15T19:02:00Z');
    await store.claim({ scope, key: 'k', requestHash: 'h', expiresAt: first });
    const early = await store.claim({
      scope,
      key: 'k',
      requestHash: 'h',
      expiresAt: at('2026-11-15T19:03:00Z'),
      now: at('2026-11-15T19:01:00Z'),
    });
    expect(early.kind).toBe('existing');
    const noClock = await store.claim({ scope, key: 'k', requestHash: 'h', expiresAt: first });
    expect(noClock.kind).toBe('existing');
    const late = await store.claim({
      scope,
      key: 'k',
      requestHash: 'h',
      expiresAt: at('2026-11-15T19:04:00Z'),
      now: at('2026-11-15T19:02:00Z'),
    });
    expect(late.kind).toBe('claimed');
  });

  it("an old claim's release and completion leave the newer claim alone", async () => {
    const store = new MemoryIdempotencyStore();
    const first = at('2026-11-15T19:02:00Z');
    const second = at('2026-11-15T19:04:01Z');
    await store.claim({ scope, key: 'k', requestHash: 'h', expiresAt: first });
    await store.claim({
      scope,
      key: 'k',
      requestHash: 'h',
      expiresAt: second,
      now: at('2026-11-15T19:02:01Z'),
    });
    await store.release(scope, 'k', first);
    await store.complete(scope, 'k', 201, { run: 1 }, at('2026-11-16T19:00:00Z'), first);
    expect(store.size()).toBe(1);
    const seen = await store.claim({ scope, key: 'k', requestHash: 'h', expiresAt: second });
    expect(seen).toMatchObject({ kind: 'existing', record: { responseStatus: null } });
    await store.release(scope, 'k', second);
    expect(store.size()).toBe(0);
  });
});
