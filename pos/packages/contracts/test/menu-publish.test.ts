import { describe, expect, it } from 'vitest';
import { MENU_PUBLISH_ERROR_CODES, MenuPublishRequestSchema } from '../src/index';

describe('MenuPublishRequestSchema (w89: publish only the reviewed draft)', () => {
  it('needs the draft revision that was reviewed', () => {
    expect(MenuPublishRequestSchema.parse({ expectedRevision: 3 })).toEqual({
      expectedRevision: 3,
    });
    expect(MenuPublishRequestSchema.parse({ expectedRevision: 3, notes: 'Winter' })).toEqual({
      expectedRevision: 3,
      notes: 'Winter',
    });
    for (const bad of [
      {},
      { notes: 'no revision' },
      { expectedRevision: 0 },
      { expectedRevision: 2.5 },
      { expectedRevision: '3' },
      { expectedRevision: 3, notes: 'x'.repeat(501) },
      { expectedRevision: 3, document: {} },
    ]) {
      expect(MenuPublishRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('names its refusals', () => {
    expect(MENU_PUBLISH_ERROR_CODES).toEqual(['NO_DRAFT', 'DRAFT_CHANGED']);
  });
});
