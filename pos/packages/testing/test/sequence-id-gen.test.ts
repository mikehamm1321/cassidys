import { isUuid, isUuidV7, uuidv7TimestampMs } from '@cassidys/domain';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SEQUENCE_TIMESTAMP_MS, SequenceIdGen, fixedIdGen } from '../src/ids/index';

describe('SequenceIdGen', () => {
  it('yields valid, readable UUIDv7-shaped IDs starting at 1', () => {
    const gen = new SequenceIdGen();
    const first = gen.next();
    expect(first).toBe('01a1b761-c380-7000-8000-000000000001');
    expect(isUuidV7(first)).toBe(true);
    expect(gen.next()).toBe('01a1b761-c380-7000-8000-000000000002');
    expect(uuidv7TimestampMs(first)).toBe(DEFAULT_SEQUENCE_TIMESTAMP_MS);
    expect(DEFAULT_SEQUENCE_TIMESTAMP_MS).toBe(Date.parse('2026-11-07T19:00:00.000Z'));
  });

  it('is strictly increasing and unique', () => {
    const gen = new SequenceIdGen();
    const ids: string[] = [];
    for (let i = 0; i < 5000; i++) ids.push(gen.next());
    for (let i = 1; i < ids.length; i++) {
      expect((ids[i] ?? '') > (ids[i - 1] ?? '')).toBe(true);
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => isUuidV7(id))).toBe(true);
  });

  it('carries the counter across hex digit boundaries', () => {
    const gen = new SequenceIdGen({ start: 0xfff });
    expect(gen.next()).toBe('01a1b761-c380-7000-8000-000000000fff');
    expect(gen.next()).toBe('01a1b761-c380-7000-8000-000000001000');
  });

  it('peek() shows the next ID without consuming it', () => {
    const gen = new SequenceIdGen();
    expect(gen.peek()).toBe(gen.peek());
    const peeked = gen.peek();
    expect(gen.next()).toBe(peeked);
    expect(gen.peek()).not.toBe(peeked);
  });

  it('reset() replays the same sequence', () => {
    const gen = new SequenceIdGen({ start: 7 });
    const a = [gen.next(), gen.next(), gen.next()];
    gen.reset();
    const b = [gen.next(), gen.next(), gen.next()];
    expect(b).toEqual(a);
    expect(a[0]).toBe('01a1b761-c380-7000-8000-000000000007');
  });

  it('separate generators are independent and deterministic', () => {
    const a = new SequenceIdGen();
    const b = new SequenceIdGen();
    a.next();
    a.next();
    expect(b.next()).toBe('01a1b761-c380-7000-8000-000000000001');
  });

  it('honours a custom timestamp', () => {
    const gen = new SequenceIdGen({ timestampMs: 0 });
    const id = gen.next();
    expect(id).toBe('00000000-0000-7000-8000-000000000001');
    expect(isUuidV7(id)).toBe(true);
    expect(uuidv7TimestampMs(id)).toBe(0);

    const max = new SequenceIdGen({ timestampMs: 2 ** 48 - 1 }).next();
    expect(max.startsWith('ffffffff-ffff-7000-8000-')).toBe(true);
    expect(isUuidV7(max)).toBe(true);
  });

  it('rejects out-of-range options and exhaustion', () => {
    expect(() => new SequenceIdGen({ timestampMs: -1 })).toThrow(RangeError);
    expect(() => new SequenceIdGen({ timestampMs: 2 ** 48 })).toThrow(RangeError);
    expect(() => new SequenceIdGen({ timestampMs: 1.5 })).toThrow(RangeError);
    expect(() => new SequenceIdGen({ start: -1 })).toThrow(RangeError);
    expect(() => new SequenceIdGen({ start: 2 ** 48 })).toThrow(RangeError);

    const nearEnd = new SequenceIdGen({ start: 2 ** 48 - 1 });
    expect(nearEnd.next()).toBe('01a1b761-c380-7000-8000-ffffffffffff');
    expect(() => nearEnd.peek()).toThrow(RangeError);
    expect(() => nearEnd.next()).toThrow(RangeError);
  });
});

describe('fixedIdGen', () => {
  const ids = [
    '0199e3a6-9d40-7abc-9def-000000000001',
    '0199e3a6-9d40-7abc-9def-000000000002',
    '3b241101-e2bb-4255-8caf-4136c566a962', // v4 is fine, any version
  ];

  it('returns the given IDs in order', () => {
    const gen = fixedIdGen(ids);
    expect(gen.next()).toBe(ids[0]);
    expect(gen.next()).toBe(ids[1]);
    expect(gen.next()).toBe(ids[2]);
    expect(ids.every((id) => isUuid(id))).toBe(true);
  });

  it('throws when exhausted', () => {
    const gen = fixedIdGen(ids.slice(0, 1));
    gen.next();
    expect(() => gen.next()).toThrow(/exhausted after 1 ID/);
    expect(() => gen.next()).toThrow(/exhausted/);
    expect(() => fixedIdGen([]).next()).toThrow(/exhausted after 0 ID/);
  });

  it('does not share state between instances or mutate its input', () => {
    const input = [...ids];
    const a = fixedIdGen(input);
    const b = fixedIdGen(input);
    expect(a.next()).toBe(ids[0]);
    expect(b.next()).toBe(ids[0]);
    expect(input).toEqual(ids);
  });

  it('rejects IDs that are not canonical UUIDs', () => {
    expect(() => fixedIdGen(['order-1'])).toThrow(TypeError);
    expect(() => fixedIdGen([ids[0]?.toUpperCase() ?? ''])).toThrow(TypeError);
  });
});
