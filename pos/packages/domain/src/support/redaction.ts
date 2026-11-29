/**
 * Support S0: personal data and secrets out of technical text (error messages, stacks, log
 * lines). Pure and deterministic. Unlike the call-transcript redaction (ai/redaction), which
 * removes every number, this one keeps what a developer needs: `file.js:1234:5678`, versions,
 * ports, HTTP codes, durations, counts, ISO times, request and order UUIDs, build hashes.
 *
 * Linear time. It runs on the hub's event loop for every report, so no rule may backtrack
 * over a run of its own input: digits, emails, URLs and key/value pairs are found by
 * hand-written scanners that look at each character a bounded number of times; the regular
 * expressions that remain have bounded quantifiers, or a literal start and a bounded body.
 *
 * What it removes, in this order (markers as in ai/redaction, plus `[secret removed]` and
 * `[removed]`):
 *
 * 1. Secrets. `cpk_…`, `sk_live_…`, `rk_live_…`, `sk_test_…`, `rk_test_…`; the token after
 *    `Bearer`, and after `Basic` when it looks like one (8+ characters with a digit, `=` or
 *    mixed case); a PIN written `PIN 1234`; and the value after a key, written `key=value`,
 *    `key: value`, JSON `"key":"value"` or cut short (`token":"deadbe`), when the key
 *    - names a secret: contains token, secret, passw, passcode, apikey/api_key/api-key,
 *      authorization or cookie (`deviceToken`, `x-device-token`, `refresh_token` …; not an
 *      error's class name such as `TokenExpiredError: …`), or
 *    - contains `pin` as a word part (`pin`, `PIN`, `pinCode`, `employeePin`, `staff_pin`; not
 *      `spinner` or `pinned`): the value becomes `[secret removed]`; or
 *    - is quoted (JSON-looking text, as in V8's `Unexpected token …, "<snippet>" is not valid
 *      JSON`) and is one of name, firstName, lastName, customer, customerName, phone, email,
 *      address, note, notes, instructions (any case; `first_name` too): the value becomes
 *      `[removed]`.
 *    The key itself stays. A value counts as already clean only when a marker is all of it
 *    (`[removed]`, `Bearer [secret removed]`); one that holds more goes whole. A quoted value
 *    followed by `:` or `=` was itself a key (`authorization:"pin":"1234"`), so the value after
 *    it goes too, along the chain. A token after `Bearer`/`Basic` that runs into an address
 *    (`Bearer dana@gmail.com`) goes with the whole address.
 * 2. URLs with a scheme (`http://hub:4000/pos/orders/8f14…?phone=…`): the origin and the query
 *    and fragment go; path segments that look like ids (a UUID, 8+ hex characters, 4+ digits)
 *    become `<id>`; a `:line:column` after the path stays. A path without a scheme loses its
 *    query and fragment. A UUID outside a URL path stays (request and order ids are not
 *    personal data).
 * 3. Email addresses, also with the `@` written `%40`.
 * 4. Street addresses: `<1-6 digits> <1-3 words> <Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|
 *    Drive|Dr|Lane|Ln|Court|Ct>` in any case (`Way` capitalised only), with an optional
 *    `Apt|Unit|Suite|#`; and `PO Box 12`, `P.O. Box`, `Post Office Box`. (Before numbers: a
 *    number rule looks at the whole token around the number.)
 * 5. Numbers, read as digit groups joined by at most 3 separators (spaces, line breaks, `-`,
 *    `.`, `(`, `)`, `+`, or the same written `%20`, `%0A`, `%2D`, `%2E`, `%28`, `%29`, `%2B`):
 *    - Cards: 13 to 19 digits passing the Luhn check, either grouped like a card (every group
 *      but the last of 4 digits, or Amex 4-6-5 / 4-6-4; joined by spaces, line breaks, dots or
 *      dashes) or one bare run of 15, 16 or 19 digits that is not a time: a bare run right
 *      after a time word (ms, at, took, time, ts, epoch, timestamp, with its `=` or `:`)
 *      stays. So a bare 13-digit epoch in milliseconds always stays, and so does a 14-digit or
 *      a non-Luhn number.
 *    - Phones (North American, area code and exchange starting 2-9): `555-867-5309`,
 *      `(555) 867-5309`, `555 - 867 - 5309`, `+1 555 867 5309`, `1-555-…`, a bare run of 10
 *      digits (or 11 starting with 1) unless right after took/ms/ts/epoch/time/timestamp,
 *      and the 7-digit `867-5309` when written with its hyphen. A bare `8675309` stays: too
 *      many ordinary numbers look like it. An extension (`x12`, `ext 12`) goes with it.
 *    Letters next to the digits do not protect them (`call5558675309`, `5558675309abc`), so
 *    an ambiguous number goes: `line 2125550199` loses its number (privacy wins). Two things
 *    do protect a number: being inside a UUID, and being inside a file-name token (one that
 *    ends in a script, style, map or JSON extension, with or without its `:line:col`, like
 *    `chunk-2345678901.js`, or that ends in `:line:col`).
 *
 * Known gaps: a person's name written as plain text with no key (`No customer Dana Smith`)
 * stays, as do spoken-style emails (`dana at gmail dot com`) and a note with no key. Two emails
 * glued together (`dana@gmail.comdana@gmail.com`) keep the second domain; an address glued to
 * a key or a URL (`Bearer dana@gmail.comhttp://…`) is left to those rules, which keep its domain.
 *
 * Applying it twice changes nothing more: a rule never depends on whether digits or a marker
 * stand next to its match (both or neither protect it).
 */

export const TECHNICAL_REDACTION_MARKERS = {
  CARD: '[card removed]',
  PHONE: '[phone removed]',
  EMAIL: '[email removed]',
  ADDRESS: '[address removed]',
  SECRET: '[secret removed]', // secret-scan: allow (the placeholder itself, not a secret)
  REMOVED: '[removed]',
  CUT_NUMBER: '[number removed]',
} as const;

const { CARD, PHONE, EMAIL, ADDRESS, SECRET, REMOVED, CUT_NUMBER } = TECHNICAL_REDACTION_MARKERS;

/** The longest value of a key/value pair replaced as one (a longer one loses its first part). */
const VALUE_MAX = 2_000;

const isDigit = (c: number) => c >= 48 && c <= 57;
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const charSet = (chars: string) => {
  const set = new Set<number>();
  for (let i = 0; i < chars.length; i++) set.add(chars.charCodeAt(i));
  return set;
};

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits given in order of `start`. */
function apply(text: string, edits: readonly Edit[]): string {
  if (edits.length === 0) return text;
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += text.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + text.slice(at);
}

// ---- 1. secrets ---------------------------------------------------------------------------

const KEYED_TOKEN = /(?<![A-Za-z_])(?:cpk_|sk_live_|rk_live_|sk_test_|rk_test_)[A-Za-z0-9_]+/g;
// The token is never a scheme word followed by a space: in `Basic Bearer x`, `Bearer x` is the
// pair to read. A token that only starts with one (`Bearer123abc`) is still a token.
const AUTH_SCHEME =
  /(?<![A-Za-z_])(Bearer|Basic)(?![A-Za-z])(\s{1,3})(?!\[|(?:Bearer|Basic)\s)([A-Za-z0-9._~+/=-]{1,2000})/gi;
const PIN_SPACED = /(?<![A-Za-z])(pin|PIN|Pin)(\s{1,3}|\s?#\s?)(\d{4,8})(?!\d)/g;
/**
 * A key and what joins it to its value; the value is read by hand (`valueEnd`). An opening
 * quote is itself a boundary, so only a key without one must not follow a letter: whatever
 * stands before a quote (a letter, or the `]` of a value a first pass removed) never changes
 * whether the key counts as quoted, and a second pass reads the same keys as the first. A
 * quote right after a quoted marker is that value's closing quote, never an opening one
 * (`"[secret removed]"nAme=…`: a first pass stepped over it, so a second must too). After an
 * unquoted marker (`Bearer [secret removed]'name:…`) a quote still opens a key.
 */
const KEY_SEP =
  /(?:(?<!["']\[(?:[a-z]+ )?removed\])(["'])|(?<![A-Za-z_-]))([A-Za-z][\w-]{0,40})(["']?)(\s{0,3}[:=]\s{0,3})/g;
const SECRET_KEY = /token|secret|passw|passcode|api[_-]?key|authorization|cookie/i;
const PIN_KEY = /(?:^|[^A-Za-z])[pP]in(?![a-z])|[a-z]Pin(?![a-z])|PIN/;
const ERROR_CLASS = /(?:Error|Exception)$/;
const PERSONAL_KEYS = new Set([
  'name',
  'firstname',
  'first_name',
  'lastname',
  'last_name',
  'customer',
  'customername',
  'customer_name',
  'phone',
  'email',
  'address',
  'note',
  'notes',
  'instructions',
]);
const UNQUOTED_VALUE_STOP = charSet(' \t\r\n,;&"\'}])<>');
/**
 * A value that already shows a marker: the marker alone, or a scheme whose token went
 * (`Bearer [secret removed]`). A scheme word alone is not clean: `"name":"Basic Dana"` and
 * `"note":"Bearer call Dana Smith"` kept the name until 2026-11-29.
 */
const ALREADY_CLEAN = /^(?:(?:Bearer|Basic)\s{1,3})?\[(?:[a-z]+ )?removed\]/i;

const KEY_AFTER = /^\s{0,3}:/;
/** The longest key KEY_SEP reads: `[A-Za-z][\w-]{0,40}`. */
const KEY_MAX = 41;
const SECRET_WORD_LOWER =
  '(?:authorization|cookie|token|secret|password|passwd|passcode|api[_-]?key|pin)';
const SECRET_WORD_UPPER =
  '(?:Authorization|Cookie|Token|Secret|Password|Passwd|Passcode|Api[_-]?[Kk]ey|Pin|PIN|TOKEN)';
/**
 * A whole secret key name: the word alone (`cookie`, `PIN`), after a prefix ending in `-` or `_`
 * (`x-device-token`, `staff_pin`), or camelCase after a lowercase prefix (`deviceToken`). Not a
 * token that merely ends in one (`zk3tokvalcookie`), and no run of 4 digits (a later number
 * rule would change the name, and a second pass would read it differently).
 */
const KEY_NAME = new RegExp(
  `^(?:(?:[A-Za-z](?:[A-Za-z_-]|\\d(?!\\d{3})){0,30}[_-])?(?:${SECRET_WORD_LOWER}|${SECRET_WORD_UPPER})|[a-z](?:[a-z]|\\d(?!\\d{3})){0,30}${SECRET_WORD_UPPER})$`,
);

function authScheme(
  m: string,
  scheme: string,
  space: string,
  token: string,
  offset: number,
  whole: string,
): string {
  // `Bearer authorization: <secret>`: the "token" is a secret key, and the key rule after this
  // one removes its value. Taking the key as the token would hide it from that rule.
  // Only a whole key name counts (`Zk3tokvalcookie:` is a token followed by a colon), and only
  // one short enough for KEY_SEP to read (1 + 40 characters), or no rule would take it.
  if (
    token.length <= KEY_MAX &&
    KEY_NAME.test(token) &&
    KEY_AFTER.test(whole.slice(offset + m.length, offset + m.length + 4)) &&
    ((SECRET_KEY.test(token) && !ERROR_CLASS.test(token)) || PIN_KEY.test(token))
  ) {
    return m;
  }
  return schemeToken(scheme, space, token);
}

/**
 * Where an address that starts inside `token` and runs on past it ends, or -1. The token stops
 * at `@` (`Bearer dana@gmail.com`); taking only the token would leave `@gmail.com`, and the
 * email rule never reads after a `]` (R-127). One `@` and one domain only, so the email rule
 * on this slice makes at most one edit.
 */
function addressAfterToken(text: string, tokenStart: number, after: number): number {
  const atLen = text[after] === '@' ? 1 : text.startsWith('%40', after) ? 3 : 0;
  if (atLen === 0) return -1;
  let e = after + atLen;
  while (e < text.length && e - after < 256 && DOMAIN_CHAR.test(text[e] ?? '')) e++;
  const slice = text.slice(tokenStart, Math.min(text.length, e + 1));
  const cleaned = emails(slice);
  const at = cleaned.indexOf(EMAIL);
  if (at < 0 || at >= after - tokenStart) return -1;
  const end = tokenStart + slice.length - (cleaned.length - at - EMAIL.length);
  // The domain may have swallowed a URL's scheme (`dana@gmail.comhttp://…`) or a key
  // (`dana@gmail.comauthorization:…`, `…comtoken=…`): leave those to their rules. A plain `:`
  // after an address (`dana@gmail.com: expired`) is prose, and the address goes.
  if (text.startsWith('://', end) || text[end] === '=') return -1;
  if (text[end] === ':') {
    const lastLabel = text.slice(after, end).split('.').at(-1) ?? '';
    if (SECRET_KEY.test(lastLabel) || PIN_KEY.test(lastLabel)) return -1;
  }
  return end;
}

/** The scheme rule as edits, so a token that is the start of an address takes the address. */
function schemes(text: string): string {
  const edits: Edit[] = [];
  let done = 0;
  AUTH_SCHEME.lastIndex = 0;
  for (let m = AUTH_SCHEME.exec(text); m !== null; m = AUTH_SCHEME.exec(text)) {
    if (m.index < done) continue;
    const [whole, scheme = '', space = '', token = ''] = m;
    const tokenStart = m.index + scheme.length + space.length;
    const end = m.index + whole.length;
    const addressEnd = addressAfterToken(text, tokenStart, end);
    if (addressEnd > end) {
      edits.push({ start: tokenStart, end: addressEnd, text: EMAIL });
      done = addressEnd;
      AUTH_SCHEME.lastIndex = Math.max(AUTH_SCHEME.lastIndex, addressEnd);
      continue;
    }
    const replaced = authScheme(whole, scheme, space, token, m.index, text);
    if (replaced !== whole) {
      edits.push({ start: m.index, end, text: replaced });
      done = end;
    } else {
      // A kept token (a short word after Basic, a key name) may hold a scheme of its own
      // (`Basic 1Bearer x`): read on from inside it, as a second pass would.
      done = tokenStart;
      AUTH_SCHEME.lastIndex = tokenStart;
    }
  }
  return apply(text, edits);
}

function schemeToken(scheme: string, space: string, token: string): string {
  const looksLikeToken =
    scheme.toLowerCase() === 'bearer' ||
    (token.length >= 8 && (/[\d=]/.test(token) || (/[a-z]/.test(token) && /[A-Z]/.test(token))));
  return looksLikeToken ? `${scheme}${space}${SECRET}` : `${scheme}${space}${token}`;
}

/** Where the value starting at `p` ends (exclusive), or -1 when there is none. */
function valueEnd(text: string, p: number): number {
  const n = text.length;
  const limit = Math.min(n, p + VALUE_MAX);
  const q = text[p];
  if (q === '"' || q === "'") {
    let i = p + 1;
    while (i < limit) {
      const c = text[i];
      if (c === '\\') i += 2;
      else if (c === q) return i + 1;
      else if (c === '\n') return i;
      else i++;
    }
    return Math.min(i, n);
  }
  let i = p;
  while (i < limit && !UNQUOTED_VALUE_STOP.has(text.charCodeAt(i))) i++;
  return i > p ? i : -1;
}

function keyedValues(text: string): string {
  const edits: Edit[] = [];
  KEY_SEP.lastIndex = 0;
  for (let m = KEY_SEP.exec(text); m !== null; m = KEY_SEP.exec(text)) {
    const [, open = '', key = '', close = ''] = m;
    const p = m.index + m[0].length;
    const quotedKey = open === '"' || close === '"' || open === "'" || close === "'";
    const replacement =
      (SECRET_KEY.test(key) && (quotedKey || !ERROR_CLASS.test(key))) || PIN_KEY.test(key)
        ? SECRET
        : quotedKey && PERSONAL_KEYS.has(key.toLowerCase())
          ? REMOVED
          : undefined;
    if (replacement === undefined) continue;
    // A quoted value followed by `:` or `=` was itself a key (`authorization:"pin":"1234"`):
    // the value after it goes too, and so on along the chain.
    let at = p;
    for (let link = 0; link < CHAIN_MAX; link++) {
      const step = keyedValue(text, at, replacement, edits);
      if (step === undefined) break;
      KEY_SEP.lastIndex = Math.max(step.next, KEY_SEP.lastIndex);
      if (!step.closedQuote) break;
      const sep = CHAIN_SEP.exec(text.slice(step.next, step.next + 8));
      if (sep === null) break;
      at = step.next + sep[0].length;
    }
  }
  return apply(text, edits);
}

const CHAIN_SEP = /^\s{0,3}[:=]\s{0,3}(?=["'])/;
const CHAIN_MAX = 8;

/**
 * Remove the value at `p` (or step over it when it already shows a marker). Returns where
 * reading goes on, and whether the value was a whole quoted string, or undefined when there is
 * no value.
 */
function keyedValue(
  text: string,
  p: number,
  replacement: string,
  edits: Edit[],
): { next: number; closedQuote: boolean } | undefined {
  const end = valueEnd(text, p);
  if (end < 0) return undefined;
  const quote = text[p] === '"' || text[p] === "'" ? (text[p] ?? '') : '';
  const clean = ALREADY_CLEAN.exec(text.slice(p + quote.length, p + quote.length + 40));
  const markerEnd = clean === null ? -1 : p + quote.length + clean[0].length;
  // Clean only when the marker is the whole value: `"note":"Bearer [secret removed] Dana"`
  // and `"token":"[removed] password=x"` still hold something, and go whole.
  const closedQuote = quote !== '' && markerEnd >= 0 && text[markerEnd] === quote;
  if (markerEnd >= 0 && (closedQuote || markerEnd >= end)) {
    // Step past the marker and its closing quote, so the quote is never lent to the next key.
    return { next: closedQuote ? markerEnd + 1 : markerEnd, closedQuote };
  }
  // R-128: an unquoted value that is a scheme word (`authorization: Basic user`) stops at the
  // space, so the credential after it would stay. Take the token with it and keep the word;
  // not when the token is itself a key (`Bearer token:abc`), which the key rule reads next.
  if (quote === '' && SCHEME_WORD.test(text.slice(p, end))) {
    const tail = SCHEME_TAIL.exec(text.slice(end, end + SCHEME_TAIL_MAX));
    const keyEquals = tail === null ? null : KEY_EQUALS.exec(tail[2] ?? '');
    if (tail !== null && !(keyEquals !== null && KEY_NAME.test(keyEquals[1] ?? ''))) {
      const [whole, space = ''] = tail;
      edits.push({
        start: p,
        end: end + whole.length,
        text: `${text.slice(p, end)}${space}${replacement}`,
      });
      return { next: end + whole.length, closedQuote: false };
    }
  }
  const closing = quote !== '' && end - 1 > p && text[end - 1] === quote ? quote : '';
  edits.push({ start: p, end, text: `${quote}${replacement}${closing}` });
  return { next: end, closedQuote: closing !== '' };
}

const SCHEME_WORD = /^(?:Bearer|Basic)$/i;
/** The space and token after a scheme word, whole (the lookahead stops it shrinking), not a key. */
const SCHEME_TAIL =
  /^(\s{1,3})(?!\[)([A-Za-z0-9._~+/=-]{1,2000})(?![A-Za-z0-9._~+/=-]|\s{0,3}[:=])/;
/** A tail that is a key and its `=` (`Basic cookie= x`), not a token ending in `=`. */
const KEY_EQUALS = /^([A-Za-z][\w-]{0,40})=/;
const SCHEME_TAIL_MAX = 2004;

function secrets(text: string): string {
  return keyedValues(
    schemes(text.replace(KEYED_TOKEN, SECRET)).replace(PIN_SPACED, `$1$2${SECRET}`),
  );
}

// ---- 2. URLs ------------------------------------------------------------------------------

const SCHEME_CHAR = /[a-z0-9+.-]/i;
const SCHEME_START = /[a-z]/i;
/** A scheme counts only right after one of these (or at the start). */
const BEFORE_URL = charSet(' \t\r\n("\'<=,;{}|@');
const ORIGIN_STOP = charSet(' \t\r\n/?#()"\'<>[]');
const PATH_STOP = charSet(' \t\r\n?#()"\'<>[]:');
const QUERY_STOP = charSet(' \t\r\n"\'<>[]');
const REL_PATH_STOP = charSet(' \t\r\n"\'<>()[]?#');
const ID_SEGMENT =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,}|\d{4,})$/i;

function idPath(path: string): string {
  return path
    .split('/')
    .map((segment) => (ID_SEGMENT.test(segment) ? '<id>' : segment))
    .join('/');
}

/** What a removed query gives back: up to two `:digits` (line and column), then `)`s. */
function queryTail(query: string): string {
  let i = query.length;
  while (i > 0 && query[i - 1] === ')') i--;
  let j = i;
  for (let groups = 0; groups < 2; groups++) {
    let d = j;
    while (d > 0 && isDigit(query.charCodeAt(d - 1))) d--;
    if (d < j && d > 0 && query[d - 1] === ':') j = d - 1;
    else break;
  }
  return query.slice(j);
}

/** The end of up to two `:digits` (a line and a column) starting at `p`. */
function lineColEnd(text: string, p: number): number {
  let e = p;
  for (let r = 0; r < 2; r++) {
    if (text[e] !== ':' || !isDigit(text.charCodeAt(e + 1))) break;
    e++;
    while (isDigit(text.charCodeAt(e))) e++;
  }
  return e;
}

function urlsWithOrigin(text: string): string {
  const n = text.length;
  const edits: Edit[] = [];
  let from = 0;
  let done = 0;
  for (;;) {
    const k = text.indexOf('://', from);
    if (k < 0) break;
    from = k + 3;
    let s = k;
    while (s > 0 && k - s < 32 && SCHEME_CHAR.test(text[s - 1] ?? '')) s--;
    while (s < k && !SCHEME_START.test(text[s] ?? '')) s++;
    if (s === k || s < done) continue;
    if (s > 0 && !BEFORE_URL.has(text.charCodeAt(s - 1))) continue;
    let p = k + 3;
    while (p < n && !ORIGIN_STOP.has(text.charCodeAt(p))) p++;
    const pathStart = p;
    if (text[p] === '/') {
      while (p < n && !PATH_STOP.has(text.charCodeAt(p))) p++;
      // Another URL glued on: its scheme is not part of this path.
      if (text.startsWith('://', p))
        while (p > pathStart && SCHEME_CHAR.test(text[p - 1] ?? '')) p--;
    }
    const path = text.slice(pathStart, p);
    const lc = text.startsWith('://', p) ? p : lineColEnd(text, p);
    let end = lc;
    let tail = '';
    if (text[end] === '?' || text[end] === '#') {
      let q = end;
      while (q < n && !QUERY_STOP.has(text.charCodeAt(q))) q++;
      tail = queryTail(text.slice(end, q));
      end = q;
    }
    edits.push({ start: s, end, text: idPath(path) + text.slice(p, lc) + tail });
    done = end;
    from = Math.max(from, end);
  }
  return apply(text, edits);
}

/** `/v1/customers/search?q=…`: a path with no origin loses its query. */
function relativeQueries(text: string): string {
  const n = text.length;
  const edits: Edit[] = [];
  let done = 0;
  for (let q = 0; q < n; q++) {
    const c = text[q];
    if ((c !== '?' && c !== '#') || q < done) continue;
    let b = q;
    while (b > done && !REL_PATH_STOP.has(text.charCodeAt(b - 1))) b--;
    if (text[b] !== '/' || b + 1 >= q || text[b + 1] === '/') continue;
    if (b > 0 && /[\w.\]]/.test(text[b - 1] ?? '')) continue;
    let e = q;
    while (e < n && !QUERY_STOP.has(text.charCodeAt(e))) e++;
    edits.push({ start: b, end: e, text: idPath(text.slice(b, q)) + queryTail(text.slice(q, e)) });
    done = e;
    q = e - 1;
  }
  return apply(text, edits);
}

// ---- 3. emails ----------------------------------------------------------------------------

const LOCAL_CHAR = /[\w.%+-]/;
const DOMAIN_CHAR = /[A-Za-z0-9.-]/;

function emails(text: string): string {
  const n = text.length;
  const edits: Edit[] = [];
  let done = 0;
  for (let i = 0; i < n; i++) {
    const c = text[i];
    const atLen = c === '@' ? 1 : c === '%' && text[i + 1] === '4' && text[i + 2] === '0' ? 3 : 0;
    if (atLen === 0 || i < done) continue;
    let s = i;
    while (s > done && i - s < 64 && LOCAL_CHAR.test(text[s - 1] ?? '')) s--;
    if (s === i || (s > 0 && text[s - 1] === ']')) continue;
    let e = i + atLen;
    while (e < n && e - i < 256 && DOMAIN_CHAR.test(text[e] ?? '')) e++;
    if (e < n && /[\w[]/.test(text[e] ?? '')) continue;
    // The domain ends with its last label of 2+ letters ("gmail.com" in "gmail.com.555").
    const labels = text.slice(i + atLen, e).split('.');
    while (labels.length > 1 && !/^[A-Za-z]{2,}$/.test(labels.at(-1) ?? '')) labels.pop();
    if (labels.length < 2 || labels.some((l) => l === '')) continue;
    e = i + atLen + labels.join('.').length;
    edits.push({ start: s, end: e, text: EMAIL });
    done = e;
    i = e - 1;
  }
  return apply(text, edits);
}

// ---- 4. cards and phones --------------------------------------------------------------------

const SEP = new Map<string, string>([
  [' ', ' '],
  ['\t', ' '],
  ['\n', ' '],
  ['\r', ' '],
  ['-', '-'],
  ['.', '.'],
  ['(', '('],
  [')', ')'],
  ['+', '+'],
]);
const PCT_SEP = new Map<string, string>([
  ['20', ' '],
  ['0A', ' '],
  ['09', ' '],
  ['2D', '-'],
  ['2E', '.'],
  ['28', '('],
  ['29', ')'],
  ['2B', '+'],
]);

interface Group {
  start: number;
  end: number;
  /** The separators between the previous group and this one, decoded; null when not joined. */
  link: string | null;
}

/** Digit groups, each with how it is joined to the one before (at most 3 separators). */
function digitGroups(text: string): Group[] {
  const n = text.length;
  const groups: Group[] = [];
  let sep = '';
  let joinable = false;
  let i = 0;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (isDigit(code)) {
      let j = i + 1;
      while (j < n && isDigit(text.charCodeAt(j))) j++;
      groups.push({ start: i, end: j, link: joinable && sep !== '' ? sep : null });
      joinable = true;
      sep = '';
      i = j;
      continue;
    }
    let decoded: string | undefined;
    let width = 1;
    if (code === 37 && isHex(text.charCodeAt(i + 1)) && isHex(text.charCodeAt(i + 2))) {
      decoded = PCT_SEP.get(text.slice(i + 1, i + 3).toUpperCase());
      width = 3;
    } else decoded = SEP.get(text[i] ?? '');
    if (decoded !== undefined && sep.length < 3) sep += decoded;
    else {
      joinable = false;
      sep = '';
    }
    i += width;
  }
  return groups;
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** The groupings a card is written in, longest first. */
const CARD_SHAPES: readonly (readonly number[])[] = [
  [4, 4, 4, 4, 3],
  [4, 4, 4, 4, 2],
  [4, 4, 4, 4, 1],
  [4, 4, 4, 4],
  [4, 4, 4, 3],
  [4, 4, 4, 2],
  [4, 4, 4, 1],
  [4, 6, 5],
  [4, 6, 4],
];
const CARD_LINK = /^[ .-]{1,3}$/;
/** Lengths of a first group that can start a card or a phone. */
const STARTS = new Set([1, 3, 4, 10, 11, 15, 16, 19]);
const PHONE_LINK = /^[ .()+-]{1,3}$/;
const CARD_TIME_WORD = /\b(?:ms|at|took|time|ts|epoch|timestamp)\s*[=:]?\s*$/i;
const PHONE_TIME_WORD = /\b(?:ms|took|time|ts|epoch|timestamp)\s*[=:]?\s*$/i;
const EXTENSION = /^\s{0,2}(?:x|ext\.?|#)\s{0,2}\d{1,6}/i;
const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TOKEN_STOP = charSet(' \t\r\n"\'()<>[]{},;');
const FILE_TOKEN = /(?:\.(?:m?js|cjs|jsx?|tsx?|map|css|html?|json|wasm)(?::\d+){0,2}|:\d+:\d+)$/i;

const nanp = (area: string, exchange: string) =>
  area.charCodeAt(0) >= 50 && exchange.charCodeAt(0) >= 50;

/**
 * What the number rules need besides the digits, worked out lazily. Asked about positions in
 * increasing order, so each lookup moves forward: linear in all.
 */
class NumberContext {
  private uuids: [number, number][] | undefined;
  private uuidAt = 0;
  private tokenStart = -1;
  private tokenEnd = -1;
  private tokenIsFile = false;
  constructor(private readonly text: string) {}

  inUuid(start: number, end: number): boolean {
    this.uuids ??= [...this.text.matchAll(UUID_G)].map((m) => [m.index, m.index + m[0].length]);
    while (this.uuidAt < this.uuids.length && (this.uuids[this.uuidAt]?.[1] ?? 0) <= start)
      this.uuidAt++;
    const next = this.uuids[this.uuidAt];
    return next !== undefined && next[0] < end;
  }

  inFileName(at: number): boolean {
    if (at < this.tokenStart || at >= this.tokenEnd) {
      let s = at;
      while (s > Math.max(0, this.tokenEnd) && !TOKEN_STOP.has(this.text.charCodeAt(s - 1))) s--;
      let e = at;
      while (e < this.text.length && !TOKEN_STOP.has(this.text.charCodeAt(e))) e++;
      this.tokenStart = s;
      this.tokenEnd = e;
      this.tokenIsFile = FILE_TOKEN.test(this.text.slice(s, e));
    }
    return this.tokenIsFile;
  }

  before(at: number): string {
    return this.text.slice(Math.max(0, at - 16), at);
  }
}

/** An opening `(` or `+` (also `%28`, `%2B`) straight before a phone goes with it. */
function phoneStart(text: string, start: number): number {
  let s = start;
  for (let r = 0; r < 2; r++) {
    const c = text[s - 1];
    if (c === '(' || c === '+') s--;
    else if (s >= 3 && text[s - 3] === '%' && /^(?:28|2b)$/i.test(text.slice(s - 2, s))) s -= 3;
    else break;
  }
  return s;
}

function numbers(text: string): string {
  const groups = digitGroups(text);
  if (groups.length === 0) return text;
  const ctx = new NumberContext(text);
  const run = (k: number) => {
    const g = groups[k];
    return g === undefined ? '' : text.slice(g.start, g.end);
  };
  const runs = (from: number, count: number) => {
    let d = '';
    for (let k = from; k < from + count; k++) d += run(k);
    return d;
  };
  const shaped = (from: number, shape: readonly number[], link: RegExp) =>
    shape.every((size, offset) => {
      const g = groups[from + offset];
      if (g === undefined || g.end - g.start !== size) return false;
      return offset === 0 || (g.link !== null && link.test(g.link));
    });

  const edits: Edit[] = [];
  let k = 0;
  while (k < groups.length) {
    const first = groups[k];
    if (first === undefined) break;
    // Only these lengths can begin a card or a phone: everything else is skipped at once.
    const size = first.end - first.start;
    if (!STARTS.has(size)) {
      k++;
      continue;
    }
    let match: { count: number; marker: string; start: number } | undefined;
    if (size === 4)
      for (const shape of CARD_SHAPES)
        if (shaped(k, shape, CARD_LINK) && luhnValid(runs(k, shape.length))) {
          match = { count: shape.length, marker: CARD, start: first.start };
          break;
        }
    const single = run(k);
    if (match !== undefined) {
      // a card
    } else if (
      shaped(k, [1, 3, 3, 4], PHONE_LINK) &&
      single === '1' &&
      nanp(run(k + 1), run(k + 2))
    )
      match = { count: 4, marker: PHONE, start: phoneStart(text, first.start) };
    else if (shaped(k, [3, 3, 4], PHONE_LINK) && nanp(single, run(k + 1)))
      match = { count: 3, marker: PHONE, start: phoneStart(text, first.start) };
    else if (
      [15, 16, 19].includes(single.length) &&
      luhnValid(single) &&
      !CARD_TIME_WORD.test(ctx.before(first.start))
    )
      match = { count: 1, marker: CARD, start: first.start };
    else if (
      ((single.length === 10 && nanp(single.slice(0, 3), single.slice(3, 6))) ||
        (single.length === 11 &&
          single.startsWith('1') &&
          nanp(single.slice(1, 4), single.slice(4)))) &&
      !PHONE_TIME_WORD.test(ctx.before(first.start))
    )
      match = { count: 1, marker: PHONE, start: phoneStart(text, first.start) };
    else if (shaped(k, [3, 4], /^-$/) && single.charCodeAt(0) >= 50)
      match = { count: 2, marker: PHONE, start: first.start };
    const last = match === undefined ? undefined : groups[k + match.count - 1];
    if (
      match === undefined ||
      last === undefined ||
      ctx.inUuid(first.start, last.end) ||
      ctx.inFileName(first.start)
    ) {
      k++;
      continue;
    }
    let end = last.end;
    if (match.marker === PHONE) end += EXTENSION.exec(text.slice(end, end + 16))?.[0].length ?? 0;
    edits.push({ start: Math.max(match.start, edits.at(-1)?.end ?? 0), end, text: match.marker });
    k += match.count;
    while (k < groups.length && (groups[k]?.start ?? 0) < end) k++;
  }
  return apply(text, edits);
}

// ---- 5. street addresses --------------------------------------------------------------------

const SUFFIX = 'Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct';
const UNIT = String.raw`(?:,?\s{0,3}(?:Apt|Apartment|Unit|Suite|Ste|#)\.?\s{0,3}#?[A-Za-z0-9-]{1,10})?`;
const WORDS = String.raw`(?:[A-Za-z][A-Za-z0-9'-]{0,30}\s{1,3}){1,3}`;
const ADDRESS_RE = new RegExp(
  String.raw`(?<![\w[\]])\d{1,6}\s{1,3}${WORDS}(?:${SUFFIX})(?![\w[\]])\.?${UNIT}`,
  'gi',
);
const ADDRESS_WAY = new RegExp(
  String.raw`(?<![\w[\]])\d{1,6}\s{1,3}${WORDS}Way(?![\w[\]])${UNIT}`,
  'g',
);
const PO_BOX =
  /(?<![A-Za-z])(?:P\.?\s?O\.?\s?Box|Post\s{1,3}Office\s{1,3}Box)\s{0,3}#?\s{0,3}\d{1,8}(?!\d)/gi;

function addresses(text: string): string {
  return text.replace(ADDRESS_RE, ADDRESS).replace(ADDRESS_WAY, ADDRESS).replace(PO_BOX, ADDRESS);
}

/** Remove personal data and secrets from a message, a stack or a log line (rules above). */
export function redactTechnicalText(text: string): string {
  // Addresses before numbers: a number rule looks at the whole token around it.
  return numbers(addresses(emails(relativeQueries(urlsWithOrigin(secrets(text))))));
}

/** True when `redactTechnicalText` would change the text. */
export function hasPersonalData(text: string): boolean {
  return redactTechnicalText(text) !== text;
}

/**
 * The screen cuts a text at its limit before the hub sees it, so a number can arrive cut in
 * half (`… 555-867-5`), too short for the rules above. A text that arrives at its limit loses
 * a trailing fragment of 4 or more characters made only of digits and number separators.
 */
export function dropCutNumber(text: string, max: number): string {
  if (text.length < max) return text;
  let i = text.length;
  let digits = 0;
  while (i > 0) {
    const c = text.charCodeAt(i - 1);
    if (isDigit(c)) digits++;
    else if (!SEP.has(text[i - 1] ?? '')) break;
    i--;
  }
  while (i < text.length && /\s/.test(text[i] ?? '')) i++;
  if (digits === 0 || text.length - i < 4) return text;
  // The marker must fit within the limit too.
  return `${text.slice(0, Math.min(i, max - CUT_NUMBER.length))}${CUT_NUMBER}`;
}
