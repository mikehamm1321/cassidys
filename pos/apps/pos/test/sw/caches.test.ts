import { describe, expect, it } from 'vitest';
import {
  CACHE_PREFIX,
  buildIdOfCache,
  cacheName,
  cachesToDelete,
  nextInstallNumber,
  notePath,
  parseNote,
  pickShell,
  type SavedShell,
} from '../../src/sw/caches';

/** Backlog 3: one saved shell per build, and which ones to use and to delete. */
const shell = (buildId: string, installed?: number): SavedShell => ({
  name: cacheName(buildId),
  ...(installed === undefined ? {} : { note: { buildId, installed } }),
});

describe('the POS worker caches', () => {
  it('names each cache after its build, and knows its own from other caches on the hub', () => {
    expect(cacheName('abc123')).toBe(`${CACHE_PREFIX}abc123`);
    expect(buildIdOfCache(cacheName('abc123'))).toBe('abc123');
    expect(buildIdOfCache(CACHE_PREFIX)).toBeUndefined();
    expect(buildIdOfCache('cassidys-admin-shell-abc')).toBeUndefined();
    expect(buildIdOfCache('mapbox-tiles')).toBeUndefined();
    expect(notePath('/pos/')).toBe('/pos/__shell-note__');
  });

  it('reads a note back, and counts anything malformed as an incomplete cache', () => {
    expect(parseNote({ buildId: 'a', installed: 2 })).toEqual({ buildId: 'a', installed: 2 });
    for (const bad of [
      undefined,
      null,
      'a',
      {},
      { buildId: '', installed: 1 },
      { buildId: 'a', installed: 0 },
      { buildId: 'a', installed: 1.5 },
      { buildId: 'a', installed: '2' },
      { buildId: 7, installed: 1 },
    ])
      expect(parseNote(bad)).toBeUndefined();
  });

  it('numbers a new install one past the highest note, ignoring incomplete caches', () => {
    expect(nextInstallNumber([])).toBe(1);
    expect(nextInstallNumber([shell('a', 3), shell('b'), shell('c', 1)])).toBe(4);
  });

  describe('which saved page opens the POS when the hub does not answer', () => {
    it('its own build when that is all there is', () => {
      expect(pickShell([shell('a', 1)], 'a')).toBe(cacheName('a'));
    });

    it('a newer build already installed and waiting, over its own (no step back a build)', () => {
      expect(pickShell([shell('a', 1), shell('b', 2)], 'a')).toBe(cacheName('b'));
    });

    it('a build put back by a rollback, installed last, over the one that was newer', () => {
      // Build a (1), then b (2) installed and waiting, then the hub went back to a: a was
      // installed again and its note renumbered (3).
      expect(pickShell([shell('a', 3), shell('b', 2)], 'b')).toBe(cacheName('a'));
    });

    it('never an incomplete cache, nor one whose note names another build', () => {
      expect(pickShell([shell('a', 1), shell('b')], 'a')).toBe(cacheName('a'));
      expect(
        pickShell(
          [shell('a', 1), { name: cacheName('b'), note: { buildId: 'c', installed: 9 } }],
          'a',
        ),
      ).toBe(cacheName('a'));
      expect(pickShell([shell('b')], 'a')).toBeUndefined();
      expect(pickShell([], 'a')).toBeUndefined();
    });

    it('its own on a tie', () => {
      expect(pickShell([shell('b', 2), shell('a', 2)], 'a')).toBe(cacheName('a'));
    });
  });

  describe('cleanup when a build takes over', () => {
    it('deletes the caches of builds installed before it, and only those', () => {
      const saved = [shell('old1', 1), shell('old2', 2), shell('mine', 3), shell('newer', 4)];
      expect(cachesToDelete(saved, { buildId: 'mine', installed: 3 })).toEqual([
        cacheName('old1'),
        cacheName('old2'),
      ]);
    });

    it('keeps a cache being filled right now (no note yet) and never names another app’s cache', () => {
      const saved: SavedShell[] = [
        shell('filling'),
        { name: 'cassidys-admin-shell-x' },
        { name: 'other', note: { buildId: 'other', installed: 1 } },
        shell('mine', 2),
      ];
      expect(cachesToDelete(saved, { buildId: 'mine', installed: 2 })).toEqual([]);
    });

    it('never deletes its own cache', () => {
      expect(cachesToDelete([shell('mine', 1)], { buildId: 'mine', installed: 5 })).toEqual([]);
    });
  });
});
