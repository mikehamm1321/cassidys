/**
 * M7-T11: personal and payment details are taken out of an AI phone call's transcript before
 * the hub keeps it. Pure and deterministic: no clock, no randomness, no logging. The original
 * text only ever passes through these functions; nothing here throws with it or keeps it.
 *
 * The rules err toward removing too much: a quantity or a price lost from a transcript costs a
 * reviewer a little context, a card number kept costs the shop far more. Names stay (the
 * reviewer needs to know who called). What each rule removes:
 *
 * - Any run of 5 or more digits, written ("4111 1111 …") or spoken ("four one one one …"),
 *   with spaces, dashes, dots, line breaks or "uh" between them: card, bank, social security,
 *   phone and zip numbers.
 * - Number groups close together that add up to 9 or more digits (a card read in groups with
 *   "okay" between them), and any 13 written digits within 64 characters, whatever is between.
 * - Near card words (card, visa, expires, CVV …) every number of 2 or more digits: the expiry
 *   and the security code. Near bank and ID words (account, routing, social security, PIN,
 *   code, born …) the same. Near phone words (phone, cell, number, call …) every number of 3 or
 *   more digits.
 * - Email addresses, written or spoken ("dana at gmail dot com"), and web addresses.
 * - Street addresses when a house number comes before a street name ("42 Oak Street",
 *   "one twenty three Calle Cebu"), with the apartment or unit; apartment, unit and PO box
 *   numbers on their own; the number said after "my address is" or "deliver to".
 */

export type RedactionKind = 'CARD' | 'PHONE' | 'EMAIL' | 'ADDRESS' | 'NUMBER';

/** What replaces removed text. No digits and no trigger words, so a second pass keeps them. */
export const REDACTION_MARKERS: Readonly<Record<RedactionKind, string>> = {
  CARD: '[card removed]',
  PHONE: '[phone removed]',
  EMAIL: '[email removed]',
  ADDRESS: '[address removed]',
  NUMBER: '[number removed]',
};

export type RedactionCounts = Record<RedactionKind, number>;

export interface RedactedTranscript {
  /** The lines with every removed part replaced by its marker, one entry per input line. */
  lines: string[];
  /** How many parts of each kind were removed (a part split across lines counts once). */
  counts: RedactionCounts;
}

// ---- Tokens -------------------------------------------------------------------------------

type TokenType = 'digits' | 'word' | 'space' | 'punct' | 'marker';

interface Token {
  type: TokenType;
  start: number;
  end: number;
  /** Lower-case text (words, curly apostrophes made straight), the text itself otherwise. */
  text: string;
  /** As written: "NE" (a direction) is told from "ne" this way. */
  raw: string;
}

const TOKEN =
  /(\[(?:card|phone|email|address|number) removed\])|(\p{Nd}+)|([\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*)|(\s+)|([\s\S])/gu;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const start = m.index;
    const end = start + m[0].length;
    const type: TokenType =
      m[1] !== undefined
        ? 'marker'
        : m[2] !== undefined
          ? 'digits'
          : m[3] !== undefined
            ? 'word'
            : m[4] !== undefined
              ? 'space'
              : 'punct';
    const text = type === 'word' ? m[0].toLowerCase().replaceAll('’', "'") : m[0];
    tokens.push({ type, start, end, text, raw: m[0] });
  }
  return tokens;
}

// ---- Word lists ---------------------------------------------------------------------------

const UNITS = new Set([
  'zero',
  'oh',
  'o',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'niner',
  // Spanish (a California shop): "una pizza", "dos sodas" alone stay; a run of them does not.
  'cero',
  'uno',
  'una',
  'un',
  'dos',
  'tres',
  'cuatro',
  'cinco',
  'seis',
  'siete',
  'ocho',
  'nueve',
]);
const TEENS = new Set([
  'diez',
  'once',
  'doce',
  'trece',
  'catorce',
  'quince',
  'dieciseis',
  'dieciséis',
  'diecisiete',
  'dieciocho',
  'diecinueve',
  'veintiuno',
  'veintiuna',
  'veintidos',
  'veintidós',
  'veintitres',
  'veintitrés',
  'veinticuatro',
  'veinticinco',
  'veintiseis',
  'veintiséis',
  'veintisiete',
  'veintiocho',
  'veintinueve',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
]);
const TENS = new Set([
  'twenty',
  'thirty',
  'forty',
  'fourty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
  'veinte',
  'treinta',
  'cuarenta',
  'cincuenta',
  'sesenta',
  'setenta',
  'ochenta',
  'noventa',
]);
/** Digits a word adds on its own ("hundred" makes "four hundred" three digits). */
const SCALES: Readonly<Record<string, number>> = {
  hundred: 2,
  thousand: 3,
  million: 6,
  cien: 3,
  ciento: 2,
  mil: 3,
  double: 1,
  triple: 2,
};
/** Speech-to-text writes these for digits ("for one one one"): digits only next to a number. */
const WEAK = new Set(['to', 'too', 'for', 'won', 'ate']);
/** Words a caller says between digits without ending the number. */
const FILLERS = new Set([
  'uh',
  'uhh',
  'um',
  'umm',
  'er',
  'erm',
  'ah',
  'ahh',
  'hmm',
  'mm',
  'mhm',
  'like',
  'and',
  'then',
  'dash',
  'hyphen',
  'space',
  'comma',
  'dot',
  'point',
  'slash',
  // Spanish: "treinta y cuatro", "eh", "este".
  'y',
  'eh',
  'este',
]);

const CARD_WORDS = new Set([
  'card',
  'cards',
  'credit',
  'debit',
  'visa',
  'mastercard',
  'amex',
  'discover',
  'cvv',
  'cvc',
  'csc',
  'cid',
  'expiration',
  'expiry',
  'expires',
  'expire',
  'expiring',
  'exp',
  'valid',
  'digit',
  'digits',
  // The security code said without a card word: "the verification is", "security is 31".
  'security',
  'verification',
  'tarjeta',
  'vence',
  'vencimiento',
  'seguridad',
]);
/** Phrases that name a card's security code ("the three numbers on the back"). */
const CARD_PHRASES: readonly (readonly string[])[] = [
  ['on', 'the', 'back'],
  ['back', 'of', 'the', 'card'],
  ['three', 'numbers'],
  ['four', 'numbers'],
  ['3', 'numbers'],
  ['4', 'numbers'],
  ['tres', 'números'],
  ['tres', 'numeros'],
];
/** Phrases after which a number is where the caller is: "I'm at 88 Pine". */
const PLACE_PHRASES: readonly (readonly string[])[] = [
  ['i', 'am', 'at'],
  ["i'm", 'at'],
  ['im', 'at'],
  ["we're", 'at'],
  ['we', 'are', 'at'],
  ['live', 'at'],
  ['lives', 'at'],
  ['living', 'at'],
  ['bring', 'it', 'to'],
  ['send', 'it', 'to'],
  ['take', 'it', 'to'],
  ['come', 'to'],
  ["it's", 'at'],
  ['its', 'at'],
  ['it', 'is', 'at'],
  ['house', 'is', 'at'],
  ['located', 'at'],
  ['deliver', 'to'],
  ['delivered', 'to'],
  ['delivering', 'to'],
  ['delivery', 'to'],
  ['drop', 'it', 'off', 'at'],
  ['estoy', 'en'],
  ['estamos', 'en'],
  ['vivo', 'en'],
];
/** A number before one of these is a size, an amount or a time, never part of a card. */
const MEASURES = new Set([
  'inch',
  'inches',
  'ounce',
  'ounces',
  'oz',
  'liter',
  'liters',
  'litre',
  'litres',
  'piece',
  'pieces',
  'wings',
  'slices',
  'am',
  'pm',
  'minutes',
  'minute',
  'mins',
  'min',
  'hours',
  'hour',
  "o'clock",
  'oclock',
  'minutos',
]);
const ID_WORDS = new Set([
  'ssn',
  'social',
  'account',
  'acct',
  'routing',
  'bank',
  'checking',
  'savings',
  'license',
  'licence',
  'passport',
  'pin',
  'password',
  'passcode',
  'code',
  'born',
  'birth',
  'birthday',
  'dob',
  'codigo',
  'código',
  'cuenta',
]);
const PHONE_WORDS = new Set([
  'phone',
  'cell',
  'cellphone',
  'mobile',
  'number',
  'call',
  'callback',
  'reach',
  'text',
  'landline',
  'ext',
  'extension',
  'fax',
  'numero',
  'número',
  'telefono',
  'teléfono',
  'celular',
]);

const STREET_SUFFIXES = new Set([
  'street',
  'st',
  'avenue',
  'ave',
  'av',
  'road',
  'rd',
  'drive',
  'dr',
  'lane',
  'ln',
  'way',
  'court',
  'ct',
  'circle',
  'cir',
  'boulevard',
  'blvd',
  'place',
  'pl',
  'terrace',
  'ter',
  'parkway',
  'pkwy',
  'highway',
  'hwy',
  'trail',
  'trl',
  'loop',
  'alley',
  'aly',
  'square',
  'sq',
  'crescent',
  'cres',
  'row',
  'path',
  'pike',
  'plaza',
  'plz',
  'expressway',
  'freeway',
  'route',
  'rte',
  'close',
  'grove',
  'heights',
  'hts',
  'park',
  'point',
  'pt',
  'ridge',
  'walk',
  'crossing',
  'xing',
  'commons',
  'bend',
  'cove',
  'glen',
  'hill',
  'hollow',
  'junction',
  'landing',
  'meadow',
  'meadows',
  'mews',
  'oval',
  'pass',
  'spur',
  'view',
  'vista',
  'estates',
]);
/** Street names that come first: "123 Calle Cebu", "40 Highway 1". */
const STREET_PREFIXES = new Set([
  'calle',
  'camino',
  'avenida',
  'paseo',
  'via',
  'rancho',
  'highway',
  'hwy',
  'route',
  'rte',
  'county',
]);
/** Words that show a number before them is a quantity, not a house number. */
const NOT_A_STREET = new Set([
  'on',
  'to',
  'at',
  'in',
  'for',
  'and',
  'or',
  'of',
  'from',
  'by',
  'near',
  'with',
  'is',
  'are',
  'please',
  'pizza',
  'pizzas',
  'large',
  'larges',
  'medium',
  'mediums',
  'small',
  'smalls',
  'slice',
  'slices',
  'wings',
  'order',
  'orders',
  'extra',
  'inch',
  'inches',
  'piece',
  'pieces',
  'liter',
  'liters',
  'plus',
  'more',
]);
const DIRECTIONS = new Set([
  'north',
  'south',
  'east',
  'west',
  'n',
  's',
  'e',
  'w',
  'ne',
  'nw',
  'se',
  'sw',
  'northeast',
  'northwest',
  'southeast',
  'southwest',
  'norte',
  'sur',
  'este',
  'oeste',
]);
/** One-letter directions count only when written as capitals ("12 N Main", not "2 e"). */
const SHORT_DIRECTIONS = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);
const UNIT_WORDS = new Set([
  'apt',
  'apartment',
  'unit',
  'suite',
  'ste',
  'room',
  'rm',
  'lot',
  'space',
  'spc',
  'building',
  'bldg',
  'floor',
  'fl',
]);

const PROVIDERS = new Set([
  'gmail',
  'yahoo',
  'ymail',
  'hotmail',
  'outlook',
  'icloud',
  'aol',
  'comcast',
  'att',
  'sbcglobal',
  'msn',
  'protonmail',
  'proton',
  'verizon',
  'charter',
  'cox',
  'earthlink',
  'gmx',
  'zoho',
]);
const TLDS = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'us',
  'io',
  'co',
  'info',
  'biz',
  'me',
  'ca',
  'mx',
]);
/** Words that end a spoken email's name part when reading backwards from "at". */
const EMAIL_STOPS = new Set([
  'is',
  "it's",
  'its',
  'it',
  'my',
  'the',
  'email',
  'e',
  'mail',
  'address',
  'at',
  'me',
  'to',
  'send',
  'and',
  'or',
  'that',
  'yes',
  'yeah',
  'okay',
  'ok',
  'sure',
  'so',
  'use',
  'try',
  'his',
  'her',
]);
const DOTS = new Set(['dot', 'period', 'point']);
const JOINERS = new Set(['dot', 'period', 'underscore', 'dash', 'hyphen', 'plus']);

// ---- Spans --------------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
  kind: RedactionKind;
  /**
   * Found only by being near a word or other digits (rules 3 and 4): its name gives way to a
   * rule that recognised the thing itself ("831 555 0100" near "card" is still a phone).
   */
  weak?: true;
}

/** When two removed parts overlap, the stronger name wins. */
const PRIORITY: Readonly<Record<RedactionKind, number>> = {
  CARD: 5,
  EMAIL: 4,
  ADDRESS: 3,
  PHONE: 2,
  NUMBER: 1,
};

interface Run {
  /** Token indexes of the first and last number token. */
  first: number;
  last: number;
  start: number;
  end: number;
  digits: number;
  /** "$24.99": a written price, kept unless a card, ID or phone word is near. */
  price: boolean;
  /** "14 inch", "6:30 pm": a size or a time, never counted toward a split card number. */
  measure: boolean;
  /** Written like a phone number: removed as a phone, even inside a longer group. */
  phone: boolean;
  /** "6:30": a time of day, never a house number. */
  time: boolean;
}

function isStrongNumberWord(word: string): boolean {
  return UNITS.has(word) || TEENS.has(word) || TENS.has(word) || word in SCALES;
}

/** Index of the next token that is not space, or -1. */
function nextSolid(tokens: readonly Token[], i: number): number {
  for (let k = i + 1; k < tokens.length; k++) if (tokens[k]?.type !== 'space') return k;
  return -1;
}
function prevSolid(tokens: readonly Token[], i: number): number {
  for (let k = i - 1; k >= 0; k--) if (tokens[k]?.type !== 'space') return k;
  return -1;
}

function numberFlags(tokens: readonly Token[]): boolean[] {
  const spoken = tokens.map((t) => t.type === 'word' && isStrongNumberWord(t.text));
  return tokens.map((t, i) => {
    if (t.type === 'digits' || spoken[i] === true) return true;
    if (t.type !== 'word' || !WEAK.has(t.text)) return false;
    // Only beside a spoken number: "$24.99 for the large" keeps its "for".
    const before = prevSolid(tokens, i);
    const after = nextSolid(tokens, i);
    return (before >= 0 && spoken[before] === true) || (after >= 0 && spoken[after] === true);
  });
}

function digitsOf(tokens: readonly Token[], isNumber: readonly boolean[], run: Run): number {
  let count = 0;
  let afterTens = false;
  for (let i = run.first; i <= run.last; i++) {
    const t = tokens[i];
    if (t === undefined || isNumber[i] !== true) continue;
    if (t.type === 'digits') {
      count += t.text.length;
      afterTens = false;
    } else if (TENS.has(t.text)) {
      count += 2;
      afterTens = true;
    } else if (UNITS.has(t.text) && afterTens) {
      // "forty one" is two digits, not three.
      afterTens = false;
    } else {
      count += SCALES[t.text] ?? (TEENS.has(t.text) ? 2 : 1);
      afterTens = false;
    }
  }
  return count;
}

const PRICE_TEXT = /^\p{Nd}{1,4}(?:\.\p{Nd}{2})?$/u;
/** "503.555.0142", "503) 555-0142" (the run starts after the bracket), "1 503 …", "555-0142". */
const PHONE_SHAPE =
  /^(?:(?:1[\s.-]*)?\(?\p{Nd}{3}\)?[\s.-]*\p{Nd}{3}[\s.-]*\p{Nd}{4}|\p{Nd}{3}[\s.-]\p{Nd}{4})$/u;
/** "6:30", "6.30": a time of day. */
const TIME_TEXT = /^\p{Nd}{1,2}[:.]\p{Nd}{2}$/u;

function findRuns(text: string, tokens: readonly Token[], isNumber: readonly boolean[]): Run[] {
  const runs: Run[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (isNumber[i] !== true) {
      i++;
      continue;
    }
    let last = i;
    let fillers = 0;
    for (let k = i + 1; k < tokens.length; k++) {
      const t = tokens[k];
      if (t === undefined || t.type === 'marker') break;
      if (isNumber[k] === true) {
        last = k;
        fillers = 0;
      } else if (t.type === 'space' || t.type === 'punct') {
        continue;
      } else if (t.type === 'word' && FILLERS.has(t.text)) {
        if (++fillers > 3) break;
      } else break;
    }
    const first = tokens[i];
    const end = tokens[last];
    if (first === undefined || end === undefined) break;
    const run: Run = {
      first: i,
      last,
      start: first.start,
      end: end.end,
      digits: 0,
      price: false,
      measure: false,
      phone: false,
      time: false,
    };
    run.digits = digitsOf(tokens, isNumber, run);
    run.price = isPrice(text, tokens, run);
    const after = nextSolid(tokens, last);
    run.measure = after >= 0 && MEASURES.has(tokens[after]?.text ?? '');
    run.phone = PHONE_SHAPE.test(text.slice(run.start, run.end));
    run.time = TIME_TEXT.test(text.slice(run.start, run.end));
    runs.push(run);
    i = last + 1;
  }
  return runs;
}

function isPrice(text: string, tokens: readonly Token[], run: Run): boolean {
  if (!PRICE_TEXT.test(text.slice(run.start, run.end))) return false;
  const before = prevSolid(tokens, run.first);
  if (before >= 0 && tokens[before]?.text === '$') return true;
  const after = nextSolid(tokens, run.last);
  const word = after >= 0 ? tokens[after]?.text : undefined;
  return word === 'dollars' || word === 'dollar' || word === 'bucks';
}

function kindForDigits(digits: number): RedactionKind {
  if (digits >= 13) return 'CARD';
  if (digits === 7 || digits === 10 || digits === 11) return 'PHONE';
  return 'NUMBER';
}

/** Rule 1: long numbers. */
function longRuns(runs: readonly Run[]): Span[] {
  return runs
    .filter((r) => r.digits >= 5 && !(r.price && r.digits <= 6))
    .map((r) => ({
      start: r.start,
      end: r.end,
      kind: r.phone ? 'PHONE' : kindForDigits(r.digits),
    }));
}

/** Rule 2: number groups close together that make a long number between them. */
function clusters(tokens: readonly Token[], runs: readonly Run[]): Span[] {
  const spans: Span[] = [];
  // A run of 13 or more is a whole number on its own (rule 1); it does not pull neighbors in.
  const members = runs.filter((r) => r.digits >= 2 && r.digits < 13 && !r.price && !r.measure);
  let group: Run[] = [];
  const flush = () => {
    const total = group.reduce((n, r) => n + r.digits, 0);
    if (total >= 9) {
      const kind = kindForDigits(total);
      for (const r of group)
        spans.push({ start: r.start, end: r.end, kind: r.phone ? 'PHONE' : kind });
    }
    group = [];
  };
  for (const run of members) {
    const prev = group.at(-1);
    if (prev !== undefined && !closeTogether(tokens, prev, run)) flush();
    group.push(run);
  }
  flush();
  return spans;
}

function closeTogether(tokens: readonly Token[], a: Run, b: Run): boolean {
  // Room for the agent's "Thank you, and the next four please?" between two groups.
  if (b.start - a.end > 100) return false;
  let words = 0;
  for (let k = a.last + 1; k < b.first; k++) {
    const t = tokens[k];
    if (t?.type === 'marker') return false;
    if (t?.type === 'word' && ++words > 10) return false;
  }
  return true;
}

/**
 * Rule 3: 13 written digits close together, whatever sits between them ("4111a1111b…"). The
 * digits go; the words between them stay.
 */
function denseDigits(text: string): Span[] {
  const positions: number[] = [];
  for (const m of text.matchAll(/\p{Nd}/gu)) positions.push(m.index);
  const dense = new Set<number>();
  for (let i = 0; i + 12 < positions.length; i++) {
    const a = positions[i];
    const b = positions[i + 12];
    if (a !== undefined && b !== undefined && b - a < 64)
      for (let k = i; k <= i + 12; k++) dense.add(positions[k] ?? -1);
  }
  const spans: Span[] = [];
  for (const m of text.matchAll(/\p{Nd}+/gu)) {
    const end = m.index + m[0].length;
    for (let p = m.index; p < end; p++)
      if (dense.has(p)) {
        spans.push({ start: m.index, end, kind: 'CARD', weak: true });
        break;
      }
  }
  return spans;
}

/** Rule 4: numbers near card, ID or phone words. */
function nearWords(tokens: readonly Token[], runs: readonly Run[]): Span[] {
  const spans: Span[] = [];
  const windows: { from: number; to: number; min: number; kind: RedactionKind }[] = [];
  for (const t of tokens) {
    if (t.type !== 'word') continue;
    if (CARD_WORDS.has(t.text))
      windows.push({ from: t.start - 100, to: t.end + 300, min: 2, kind: 'CARD' });
    else if (ID_WORDS.has(t.text))
      windows.push({ from: t.start - 60, to: t.end + 200, min: 2, kind: 'NUMBER' });
    else if (PHONE_WORDS.has(t.text))
      windows.push({ from: t.start - 40, to: t.end + 150, min: 3, kind: 'PHONE' });
  }
  for (const p of phrases(tokens, CARD_PHRASES))
    windows.push({ from: p.start - 100, to: p.end + 300, min: 2, kind: 'CARD' });
  for (const w of windows)
    for (const r of runs)
      // "in 20 minutes", "at 6 pm": a time or a size, even next to these words.
      if (r.digits >= w.min && !r.measure && r.end > w.from && r.start < w.to)
        spans.push({ start: r.start, end: r.end, kind: w.kind, weak: true });
  return spans;
}

/**
 * Where each phrase occurs: word tokens in order with only spaces between them. `last` is the
 * index of the phrase's last token.
 */
function phrases(
  tokens: readonly Token[],
  list: readonly (readonly string[])[],
): { start: number; end: number; last: number }[] {
  const found: { start: number; end: number; last: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i];
    if (first === undefined || (first.type !== 'word' && first.type !== 'digits')) continue;
    for (const phrase of list) {
      if (phrase[0] !== first.text) continue;
      let k = i;
      let ok = true;
      for (let w = 1; w < phrase.length; w++) {
        k = nextSolid(tokens, k);
        if (k < 0 || tokens[k]?.text !== phrase[w]) {
          ok = false;
          break;
        }
      }
      if (ok) found.push({ start: first.start, end: tokens[k]?.end ?? first.end, last: k });
    }
  }
  return found;
}

const WRITTEN_EMAIL = /[\p{L}\p{N}._%+'-]*\s?@\s?[\p{L}\p{N}-]*(?:\s?\.\s?[\p{L}\p{N}-]+)*/gu;
const WRITTEN_DOMAIN =
  /[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:com|net|org|edu|gov|us|io|co|info|biz|me|ca|mx)(?![\p{L}\p{N}])/giu;

/** Rule 5: email and web addresses, written or spoken. */
function emails(text: string, tokens: readonly Token[]): Span[] {
  const spans: Span[] = [];
  for (const m of text.matchAll(WRITTEN_EMAIL))
    if (m[0].includes('@'))
      spans.push({ start: m.index, end: m.index + m[0].length, kind: 'EMAIL' });
  for (const m of text.matchAll(WRITTEN_DOMAIN))
    spans.push({ start: m.index, end: m.index + m[0].length, kind: 'EMAIL' });

  const isAt = (t: Token | undefined) =>
    t !== undefined && ((t.type === 'word' && t.text === 'at') || t.text === '@');
  const isPart = (t: Token | undefined) =>
    t !== undefined && (t.type === 'word' || t.type === 'digits');
  const isDot = (t: Token | undefined) =>
    t !== undefined && ((t.type === 'word' && DOTS.has(t.text)) || t.text === '.');

  for (let i = 0; i < tokens.length; i++) {
    const at = tokens[i];
    if (!isAt(at) || at === undefined) continue;
    // The domain after "at": parts joined by "dot", or a known provider.
    let k = nextSolid(tokens, i);
    if (k < 0 || !isPart(tokens[k])) continue;
    let provider = PROVIDERS.has(tokens[k]?.text ?? '');
    let end = tokens[k]?.end ?? at.end;
    let dotted = false;
    // "gee mail dot com": up to two more words before the first dot.
    let extraWords = 0;
    for (;;) {
      const d = nextSolid(tokens, k);
      const next = d >= 0 ? tokens[d] : undefined;
      if (!dotted && extraWords < 2 && next?.type === 'word' && !isDot(next)) {
        const word = next.text;
        if (NOT_A_STREET.has(word)) break;
        provider ||= PROVIDERS.has(word);
        k = d;
        extraWords++;
        continue;
      }
      if (d < 0 || !isDot(tokens[d])) break;
      const p = nextSolid(tokens, d);
      if (p < 0 || !isPart(tokens[p])) break;
      k = p;
      dotted = true;
    }
    // "at 6 point 30" is a time: a dotted domain ends in a word.
    const lastPart = tokens[k];
    if (dotted && (lastPart?.type !== 'word' || lastPart.text.length < 2)) continue;
    if (!dotted && !provider) continue;
    end = lastPart?.end ?? end;
    spans.push({ start: localPartStart(tokens, i), end, kind: 'EMAIL' });
  }

  // "cassidys dot com" with no "at": a web address, or an email whose name part was not heard.
  for (let i = 0; i < tokens.length; i++) {
    const tld = tokens[i];
    if (tld?.type !== 'word' || !TLDS.has(tld.text)) continue;
    const d = prevSolid(tokens, i);
    const dot = d >= 0 ? tokens[d] : undefined;
    if (dot?.type !== 'word' || !DOTS.has(dot.text)) continue;
    let k = prevSolid(tokens, d);
    if (k < 0 || !isPart(tokens[k])) continue;
    for (;;) {
      const dd = prevSolid(tokens, k);
      if (dd < 0 || !isDot(tokens[dd])) break;
      const p = prevSolid(tokens, dd);
      if (p < 0 || !isPart(tokens[p])) break;
      k = p;
    }
    const before = prevSolid(tokens, k);
    const start =
      before >= 0 && isAt(tokens[before])
        ? localPartStart(tokens, before)
        : (tokens[k]?.start ?? tld.start);
    spans.push({ start, end: tld.end, kind: 'EMAIL' });
  }
  return spans;
}

/** Reading back from "at": the name part of a spoken email, up to 8 words or numbers. */
function localPartStart(tokens: readonly Token[], atIndex: number): number {
  let start = tokens[atIndex]?.start ?? 0;
  let taken = 0;
  for (let k = atIndex - 1; k >= 0 && taken < 8; k--) {
    const t = tokens[k];
    if (t === undefined) break;
    if (t.type === 'space') {
      continue;
    }
    if (t.type === 'punct') {
      if ('._-+'.includes(t.text) && !/\s/u.test(tokens[k + 1]?.text ?? ' ')) continue;
      break;
    }
    if (t.type === 'marker') break;
    if (t.type === 'word' && EMAIL_STOPS.has(t.text)) break;
    if (t.type === 'word' && JOINERS.has(t.text)) {
      start = t.start;
      continue;
    }
    start = t.start;
    taken++;
  }
  return start;
}

/** Rule 6: house number and street, with the unit; units, PO boxes and "deliver to 42". */
function addresses(tokens: readonly Token[], runs: readonly Run[]): Span[] {
  const spans: Span[] = [];
  const byFirst = new Map(runs.map((r) => [r.first, r]));
  for (const run of runs) {
    if (run.digits > 6 || run.price) continue;
    const end = streetAfter(tokens, run.last);
    if (end === undefined) continue;
    spans.push({ start: run.start, end: unitAfter(tokens, end, byFirst), kind: 'ADDRESS' });
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === undefined) continue;
    const isUnit = t.type === 'word' && UNIT_WORDS.has(t.text);
    const isBox = t.type === 'word' && t.text === 'box';
    if (isUnit || isBox) {
      const n = unitNumber(tokens, i, byFirst);
      if (n !== undefined) {
        let start = t.start;
        if (isBox) {
          // "PO box", "P O box", "post office box".
          const p = prevSolid(tokens, i);
          const pt = p >= 0 ? tokens[p] : undefined;
          if (pt?.type === 'word' && ['po', 'o', 'office'].includes(pt.text)) start = pt.start;
        }
        spans.push({ start, end: n, kind: 'ADDRESS' });
      }
    }
    // "my address is 42 Oak": the number and 3 words after it.
    if (t.type !== 'word' || !ADDRESS_WORDS.has(t.text)) continue;
    const run = runs.find((r) => r.start > t.end && r.start - t.end <= 60);
    if (run === undefined || !houseNumber(run)) continue;
    if (sentenceBreakBetween(tokens, i, run.first)) continue;
    spans.push({ start: run.start, end: wordsAfter(tokens, run.last, 3), kind: 'ADDRESS' });
  }
  // "I'm at 88 Pine", "bring it to 1500 Lincoln": a number straight after a place phrase is
  // a house number even with no street word; times ("at 6 pm", "at 6:30") stay.
  for (const p of phrases(tokens, PLACE_PHRASES)) {
    const run = runAfter(tokens, p.last, runs);
    if (run === undefined || !houseNumber(run)) continue;
    spans.push({ start: run.start, end: wordsAfter(tokens, run.last, 3), kind: 'ADDRESS' });
  }
  // "1234 NE Broadway", "twelve thirty four northeast Broadway": number, direction, name.
  for (const run of runs) {
    if (!houseNumber(run)) continue;
    const d = nextSolid(tokens, run.last);
    const dir = d >= 0 ? tokens[d] : undefined;
    if (dir?.type !== 'word' || !DIRECTIONS.has(dir.text)) continue;
    if (SHORT_DIRECTIONS.has(dir.text) && dir.raw !== dir.raw.toUpperCase()) continue;
    const n = nextSolid(tokens, d);
    const name = n >= 0 ? tokens[n] : undefined;
    if (name?.type !== 'word' || NOT_A_STREET.has(name.text)) continue;
    spans.push({ start: run.start, end: wordsAfter(tokens, d, 3), kind: 'ADDRESS' });
  }
  return spans;
}

const ADDRESS_WORDS = new Set(['address', 'direccion', 'dirección', 'domicilio']);

/** 1 to 6 digits that are not a price, a size or a time of day. */
function houseNumber(run: Run): boolean {
  return run.digits <= 6 && !run.price && !run.measure && !run.time;
}

/** The run that starts straight after token `last` (spaces, commas and up to 2 "uh" between). */
function runAfter(tokens: readonly Token[], last: number, runs: readonly Run[]): Run | undefined {
  let fillers = 0;
  for (let k = last + 1; k < tokens.length; k++) {
    const t = tokens[k];
    if (t === undefined || t.type === 'marker') return undefined;
    if (t.type === 'space' || t.text === ',') continue;
    if (t.type === 'word' && FILLERS.has(t.text) && ++fillers <= 2) continue;
    return runs.find((r) => r.first === k);
  }
  return undefined;
}

const SENTENCE_END = new Set(['.', '!', '?', ';', ':']);

function sentenceBreakBetween(tokens: readonly Token[], from: number, to: number): boolean {
  for (let k = from + 1; k < to; k++) if (SENTENCE_END.has(tokens[k]?.text ?? '')) return true;
  return false;
}

/** After a house number: up to 3 name words then a street word, or a street word first. */
function streetAfter(tokens: readonly Token[], last: number): number | undefined {
  const names: Token[] = [];
  let k = last;
  for (let step = 0; step < 4; step++) {
    let n = k + 1;
    // Skip spaces; a comma only straight after the number ("42, Oak Street").
    for (; n < tokens.length; n++) {
      const t = tokens[n];
      if (t?.type === 'space') continue;
      if (t?.text === ',' && step === 0) continue;
      break;
    }
    const t = tokens[n];
    if (t === undefined) return undefined;
    if (step === 0 && t.type === 'word' && STREET_PREFIXES.has(t.text))
      return wordsAfter(tokens, n, 2);
    if (t.type === 'punct' && t.text === '.' && names.length > 0) {
      k = n;
      continue;
    }
    if (t.type !== 'word') return undefined;
    if (STREET_SUFFIXES.has(t.text) && names.length > 0) {
      const dot = tokens[n + 1];
      return dot?.text === '.' ? dot.end : t.end;
    }
    if (NOT_A_STREET.has(t.text) || names.length >= 3) return undefined;
    names.push(t);
    k = n;
  }
  return undefined;
}

/** Index of the token ending at `end`. */
function tokenEndingAt(tokens: readonly Token[], end: number): number {
  return tokens.findIndex((t) => t.end === end);
}

/** Extend an address over a direction and an apartment or unit. */
function unitAfter(tokens: readonly Token[], end: number, byFirst: Map<number, Run>): number {
  let k = tokenEndingAt(tokens, end);
  if (k < 0) return end;
  let n = nextSolid(tokens, k);
  if (n >= 0 && tokens[n]?.type === 'word' && DIRECTIONS.has(tokens[n]?.text ?? '')) {
    end = tokens[n]?.end ?? end;
    k = n;
  }
  n = nextSolid(tokens, k);
  if (n >= 0 && tokens[n]?.text === ',') n = nextSolid(tokens, n);
  const t = n >= 0 ? tokens[n] : undefined;
  if (t !== undefined && ((t.type === 'word' && UNIT_WORDS.has(t.text)) || t.text === '#')) {
    const u = unitNumber(tokens, n, byFirst);
    if (u !== undefined) return u;
  }
  return end;
}

/** After "apt", "unit", "#" or "box": the end of its number ("4", "4B", "two oh one"). */
function unitNumber(
  tokens: readonly Token[],
  i: number,
  byFirst: Map<number, Run>,
): number | undefined {
  let n = nextSolid(tokens, i);
  const skip = (t: Token | undefined) =>
    t !== undefined && (t.text === '#' || (t.type === 'word' && ['number', 'no'].includes(t.text)));
  if (skip(tokens[n])) n = nextSolid(tokens, n);
  const t = n >= 0 ? tokens[n] : undefined;
  if (t === undefined) return undefined;
  const run = byFirst.get(n);
  if (run !== undefined) {
    // "4B": a letter straight after the number belongs to it.
    const after = tokens[run.last + 1];
    return after?.type === 'word' && after.text.length <= 2 ? after.end : run.end;
  }
  // "unit B", "apartment C2": one short letter code.
  if (t.type === 'word' && t.text.length === 1 && t.text !== 'a' && t.text !== 'i') {
    const after = tokens[n + 1];
    return after?.type === 'digits' ? after.end : t.end;
  }
  return undefined;
}

/** The end of up to `count` words after token `last`, stopping at punctuation. */
function wordsAfter(tokens: readonly Token[], last: number, count: number): number {
  let end = tokens[last]?.end ?? 0;
  let taken = 0;
  for (let k = last + 1; k < tokens.length && taken < count; k++) {
    const t = tokens[k];
    if (t === undefined || t.type === 'marker') break;
    // The next line is someone else speaking.
    if (t.type === 'space' && t.text.includes('\n')) break;
    if (t.type === 'space') continue;
    if (t.type === 'punct') break;
    if (t.type === 'word' && NOT_A_STREET.has(t.text)) break;
    end = t.end;
    taken++;
  }
  return end;
}

function detect(text: string): Span[] {
  const tokens = tokenize(text);
  const isNumber = numberFlags(tokens);
  const runs = findRuns(text, tokens, isNumber);
  return [
    ...longRuns(runs),
    ...clusters(tokens, runs),
    ...denseDigits(text),
    ...nearWords(tokens, runs),
    ...emails(text, tokens),
    ...addresses(tokens, runs),
  ]
    .filter((s) => s.end > s.start)
    .map((s) => {
      // "(503) 555-0142", "+1 503 …": the bracket or plus goes with the number.
      let start = s.start;
      while (
        start > 0 &&
        /\p{Nd}/u.test(text[s.start] ?? '') &&
        '(+'.includes(text[start - 1] ?? ' ')
      )
        start--;
      return start === s.start ? s : { ...s, start };
    });
}

function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last !== undefined && s.start < last.end) {
      last.end = Math.max(last.end, s.end);
      const stronger = last.weak === true && s.weak !== true;
      const sameStrength = (last.weak === true) === (s.weak === true);
      if (stronger || (sameStrength && PRIORITY[s.kind] > PRIORITY[last.kind])) {
        last.kind = s.kind;
        if (s.weak !== true) delete last.weak;
      }
    } else out.push({ ...s });
  }
  return out;
}

/** Zero-width and other invisible characters could hide digits from the rules: dropped. */
function normalize(line: string): string {
  return line.normalize('NFKC').replace(/\p{Cf}/gu, '');
}

function emptyCounts(): RedactionCounts {
  return { CARD: 0, PHONE: 0, EMAIL: 0, ADDRESS: 0, NUMBER: 0 };
}

/**
 * One pass over the lines read as one text, so a number split across lines (the caller reads
 * half, the agent says "okay", the caller reads the rest) is still found. Each line keeps its
 * own text; a removed part that runs over several lines leaves its marker on the first.
 */
function pass(lines: readonly string[], counts: RedactionCounts): string[] {
  const joined = lines.join('\n');
  const spans = merge(detect(joined));
  for (const s of spans) counts[s.kind] += 1;
  const out: string[] = [];
  const marked = new Set<Span>();
  let offset = 0;
  for (const line of lines) {
    const from = offset;
    const to = offset + line.length;
    let text = '';
    let at = from;
    for (const s of spans) {
      if (s.end <= from || s.start >= to) continue;
      if (s.start > at) text += joined.slice(at, s.start);
      // The marker goes on the first line the part touches.
      if (!marked.has(s)) {
        text += REDACTION_MARKERS[s.kind];
        marked.add(s);
      }
      at = Math.min(Math.max(at, s.end), to);
    }
    if (at < to) text += joined.slice(at, to);
    out.push(text);
    offset = to + 1;
  }
  return out;
}

/**
 * Remove card, bank and ID numbers, phone numbers, email addresses and street addresses from
 * a call's lines. A second pass over the result catches anything the first pass's markers
 * brought together; it finds nothing on ordinary text.
 */
export function redactTranscript(lines: readonly string[]): RedactedTranscript {
  const counts = emptyCounts();
  const once = pass(lines.map(normalize), counts);
  const twice = pass(once, counts);
  return { lines: twice, counts };
}

/** One piece of text (a note, a single line). */
export function redactText(text: string): string {
  return redactTranscript([text]).lines[0] ?? '';
}
