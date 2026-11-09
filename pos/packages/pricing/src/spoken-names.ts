import {
  normalizeSpokenName,
  type Channel,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
} from '@cassidys/contracts';
import { similarNames } from './engine/errors';

export interface SpokenNameMatch {
  id: string;
  name: string;
  /** Whether the caller said the entry's name or one of its aliases. */
  via: 'name' | 'alias';
}

export interface SpokenNameLookup {
  /** The one entry this phrase names, or null; never a guess. */
  match: SpokenNameMatch | null;
  /** True when the phrase names more than one entry in scope (ask the caller). */
  ambiguous: boolean;
  /** Names to offer back: the competing entries when ambiguous, else close names. */
  suggestions: string[];
}

export interface SpokenNameScope {
  /** Items: only those sold on this channel. */
  channel?: Channel;
  /** Options: only those this item offers (the same name can be a pizza and a sandwich option). */
  itemId?: string;
}

type Entry = Pick<MenuItem | MenuModifier, 'id' | 'name' | 'aliases'>;

const squash = (key: string) => key.replace(/ /g, '');

/** Every entry whose name (or alias) equals the key under `same`, without duplicates. */
function find(
  entries: readonly Entry[],
  same: (candidate: string) => boolean,
  via: 'name' | 'alias',
) {
  return entries.filter((e) =>
    via === 'name'
      ? same(normalizeSpokenName(e.name))
      : e.aliases.some((alias) => same(normalizeSpokenName(alias))),
  );
}

/**
 * Resolve what a caller said to one menu item or option (M7-T02). Names and aliases
 * compare after normalizeSpokenName; names win over aliases; when nothing matches,
 * joined words are tried ("breadsticks" = "bread sticks"). A phrase that names more
 * than one entry in scope is reported as ambiguous with those entries, never resolved
 * to one of them. Inactive entries are skipped.
 */
export function lookupSpokenName(
  menu: MenuDocument,
  text: string,
  kind: 'item' | 'option',
  scope: SpokenNameScope = {},
): SpokenNameLookup {
  const none: SpokenNameLookup = { match: null, ambiguous: false, suggestions: [] };
  const key = normalizeSpokenName(text);
  if (key === '') return none;

  let entries: Entry[];
  if (kind === 'item') {
    entries = menu.items.filter(
      (i) =>
        i.active &&
        (scope.channel === undefined ||
          i.channels === undefined ||
          i.channels.includes(scope.channel)),
    );
  } else if (scope.itemId !== undefined) {
    const item = menu.items.find((i) => i.id === scope.itemId);
    const offered = new Set(
      menu.modifierGroups
        .filter((g) => item?.modifierGroupIds.includes(g.id) === true)
        .flatMap((g) => g.modifierIds),
    );
    entries = menu.modifiers.filter((m) => m.active && offered.has(m.id));
  } else {
    entries = menu.modifiers.filter((m) => m.active);
  }

  const passes: [(candidate: string) => boolean, 'name' | 'alias'][] = [
    [(c) => c === key, 'name'],
    [(c) => c === key, 'alias'],
    [(c) => squash(c) === squash(key), 'name'],
    [(c) => squash(c) === squash(key), 'alias'],
  ];
  for (const [same, via] of passes) {
    const found = find(entries, same, via);
    if (found.length === 1 && found[0] !== undefined)
      return {
        match: { id: found[0].id, name: found[0].name, via },
        ambiguous: false,
        suggestions: [],
      };
    if (found.length > 1)
      return { match: null, ambiguous: true, suggestions: found.map((e) => e.name) };
  }
  return {
    ...none,
    suggestions: similarNames(
      key,
      entries.map((e) => e.name),
    ),
  };
}
