import { describe, expect, it } from 'vitest';
import {
  MENU_CHANGED_EVENT,
  MenuChangedPayloadSchema,
  TOPIC_PREFIXES,
  TopicSchema,
  topic,
} from '../src/ws';

describe('menu realtime topic (M8-T08c)', () => {
  it('is a location topic like the others', () => {
    expect(TOPIC_PREFIXES).toContain('menu');
    expect(topic('menu', 'loc_1')).toBe('menu.loc_1');
    expect(TopicSchema.safeParse('menu.loc_1').success).toBe(true);
    expect(TopicSchema.safeParse('menus.loc_1').success).toBe(false);
    expect(TopicSchema.safeParse('menu.').success).toBe(false);
  });

  it('carries the new version and nothing else', () => {
    expect(MENU_CHANGED_EVENT).toBe('menu.changed');
    expect(MenuChangedPayloadSchema.parse({ menuVersionId: 'v1', version: 3 })).toEqual({
      menuVersionId: 'v1',
      version: 3,
    });
    expect(
      MenuChangedPayloadSchema.safeParse({ menuVersionId: 'v1', version: 3, document: {} }).success,
    ).toBe(false);
    expect(MenuChangedPayloadSchema.safeParse({ menuVersionId: '', version: 3 }).success).toBe(
      false,
    );
    expect(MenuChangedPayloadSchema.safeParse({ menuVersionId: 'v1', version: 0 }).success).toBe(
      false,
    );
  });
});
