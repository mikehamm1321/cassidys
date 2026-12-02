import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { deleteOutbox, openOutbox } from '../../src/outbox';
import { localOrder, newEntry, refusal, storeSuite, testMenu } from './store-suite';

let dbCounter = 0;
const opened: string[] = [];

/** A fresh database per test, so nothing leaks between cases. */
function freshName(): string {
  dbCounter += 1;
  const name = `outbox-test-${dbCounter}`;
  opened.push(name);
  return name;
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((name) => deleteOutbox(name)));
});

storeSuite(() => openOutbox(freshName()));

describe('IndexedDB outbox persistence', () => {
  it('keeps entries, the open order and the menu across close and reopen', async () => {
    const name = freshName();
    const first = await openOutbox(name);
    const a = await first.enqueue(newEntry({ orderId: 'ord_p' }));
    const b = await first.enqueue(newEntry({ orderId: 'ord_p' }));
    await first.recordAttempt(b.id, refusal());
    await first.saveOpenOrder(localOrder({ id: 'ord_p' }));
    await first.saveMenu(testMenu);
    first.close();

    const second = await openOutbox(name);
    const listed = await second.list();
    expect(listed.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(listed[1]?.attempts).toBe(1);
    expect(listed[1]?.lastError).toEqual(refusal());
    expect(await second.loadOpenOrder()).toEqual(localOrder({ id: 'ord_p' }));
    expect(await second.loadMenu()).toEqual(testMenu);
    second.close();
  });

  it('keeps a hub fault count across close and reopen, so a reload does not reset it (backlog 6)', async () => {
    const name = freshName();
    const first = await openOutbox(name);
    const a = await first.enqueue(newEntry({ orderId: 'ord_f' }));
    await first.recordAttempt(a.id, undefined, { count: 2, retryAt: '2026-11-07T18:01:00.000Z' });
    first.close();

    const second = await openOutbox(name);
    expect(await second.get(a.id)).toMatchObject({
      attempts: 1,
      serverFault: { count: 2, retryAt: '2026-11-07T18:01:00.000Z' },
    });
    second.close();
  });

  it('continues the seq counter after reopen and never reuses a seq, even once the queue is empty', async () => {
    const name = freshName();
    const first = await openOutbox(name);
    const a = await first.enqueue(newEntry());
    const b = await first.enqueue(newEntry());
    await first.remove(a.id);
    await first.remove(b.id);
    expect(await first.count()).toBe(0);
    first.close();

    const second = await openOutbox(name);
    const c = await second.enqueue(newEntry());
    expect(c.seq).toBeGreaterThan(b.seq);
    second.close();

    const third = await openOutbox(name);
    const d = await third.enqueue(newEntry());
    expect(d.seq).toBeGreaterThan(c.seq);
    expect((await third.list()).map((e) => e.seq)).toEqual([c.seq, d.seq]);
    third.close();
  });

  it('keeps databases with different names apart', async () => {
    const one = await openOutbox(freshName());
    const two = await openOutbox(freshName());
    await one.enqueue(newEntry());
    expect(await one.count()).toBe(1);
    expect(await two.count()).toBe(0);
    one.close();
    two.close();
  });

  it('deleteOutbox wipes everything, including the seq counter', async () => {
    const name = freshName();
    const first = await openOutbox(name);
    const a = await first.enqueue(newEntry());
    await first.saveOpenOrder(localOrder());
    await first.saveMenu(testMenu);
    first.close();

    await deleteOutbox(name);

    const second = await openOutbox(name);
    expect(await second.count()).toBe(0);
    expect(await second.loadOpenOrder()).toBeUndefined();
    expect(await second.loadMenu()).toBeUndefined();
    const fresh = await second.enqueue(newEntry());
    expect(fresh.seq).toBe(a.seq);
    second.close();
  });
});
