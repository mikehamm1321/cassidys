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

/** Number words a caller says for the digits in a name ("two liter" = "2 Liter Soda"). */
const NUMBER_WORDS: Readonly<Record<string, string>> = {
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
};

/**
 * The forms one normalized word may stand for: itself with number words as digits and
 * "litre" as "liter", and the same without a plural ending (trailing s or es), so
 * "olives" meets "olive" and "tomatoes" meets "tomato". Words of three letters or fewer
 * keep their s ("gas" stays "gas").
 */
function forms(word: string): Set<string> {
  const w = (NUMBER_WORDS[word] ?? word).replace(/^litre(s?)$/, 'liter$1');
  const out = new Set([w]);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) out.add(w.slice(0, -1));
  if (w.length > 4 && w.endsWith('es')) out.add(w.slice(0, -2));
  return out;
}
const sameWord = (a: Set<string>, b: Set<string>) => [...a].some((f) => b.has(f));
const words = (key: string) =>
  key
    .split(' ')
    .filter((w) => w !== '')
    .map(forms);

/** Every spoken word is the candidate's word in the same place (number words, plurals). */
function looseEqual(spoken: Set<string>[], candidate: string): boolean {
  const theirs = words(candidate);
  return (
    theirs.length === spoken.length && spoken.every((w, i) => sameWord(w, theirs[i] ?? new Set()))
  );
}
/** Every spoken word is one of the candidate's words ("wings" in "Buffalo Wings, 10 pc"). */
function looseWithin(spoken: Set<string>[], candidate: string): boolean {
  const theirs = words(candidate);
  return spoken.every((w) => theirs.some((t) => sameWord(w, t)));
}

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
 * joined words are tried ("breadsticks" = "bread sticks"), then number words one to twelve
 * for digits, plurals (trailing s or es) and "litre" ("two liters" = "2 Liter Soda"),
 * word for word and then as some of the entry's words ("wings"). A phrase that names more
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

  // Exact and joined words first; number words, plurals and "litre" only after those,
  // so whatever matched before still matches the same entry.
  const spoken = words(key);
  const passes: [(candidate: string) => boolean, 'name' | 'alias'][] = [
    [(c) => c === key, 'name'],
    [(c) => c === key, 'alias'],
    [(c) => squash(c) === squash(key), 'name'],
    [(c) => squash(c) === squash(key), 'alias'],
    [(c) => looseEqual(spoken, c), 'name'],
    [(c) => looseEqual(spoken, c), 'alias'],
    [(c) => looseWithin(spoken, c), 'name'],
    [(c) => looseWithin(spoken, c), 'alias'],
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
