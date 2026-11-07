import type { MenuDocument, PublishedMenu } from '@cassidys/contracts';
import { MenuStore, type Db } from '@cassidys/database';
import type { Clock, IdGen } from '@cassidys/domain';

/**
 * Where the API gets the menu it serves and prices against (ADR-0010).
 * Production reads published versions from Postgres; tests inject an
 * in-memory source so the quote route can be exercised without a database.
 */
export interface MenuSource {
  latest(locationId: string): Promise<PublishedMenu | undefined>;
  byId(menuVersionId: string): Promise<PublishedMenu | undefined>;
}

export class PgMenuSource implements MenuSource {
  private readonly store: MenuStore;
  constructor(db: Db, clock: Clock, idGen: IdGen) {
    this.store = new MenuStore(db, clock, idGen);
  }
  latest(locationId: string): Promise<PublishedMenu | undefined> {
    return this.store.getLatestPublished(locationId);
  }
  byId(menuVersionId: string): Promise<PublishedMenu | undefined> {
    return this.store.getPublishedById(menuVersionId);
  }
}

/** Test double: one published version per location, pinned by a synthetic id. */
export class MemoryMenuSource implements MenuSource {
  private readonly versions = new Map<string, PublishedMenu>();

  publish(
    document: MenuDocument,
    id = `mem-${document.locationId}-${this.versions.size + 1}`,
  ): PublishedMenu {
    const existing = [...this.versions.values()].filter(
      (v) => v.document.locationId === document.locationId,
    );
    const published: PublishedMenu = {
      id,
      version: existing.length + 1,
      publishedAt: '2026-11-07T00:00:00.000Z',
      publishedBy: null,
      checksum: '0'.repeat(64),
      document,
    };
    this.versions.set(id, published);
    return published;
  }

  latest(locationId: string): Promise<PublishedMenu | undefined> {
    const mine = [...this.versions.values()].filter((v) => v.document.locationId === locationId);
    return Promise.resolve(mine.sort((a, b) => b.version - a.version)[0]);
  }

  byId(menuVersionId: string): Promise<PublishedMenu | undefined> {
    return Promise.resolve(this.versions.get(menuVersionId));
  }
}
