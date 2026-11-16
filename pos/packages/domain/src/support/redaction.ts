/**
 * Support S0: personal data and secrets out of technical text (error messages, stacks, log
 * lines). Pure and deterministic. Unlike the call-transcript redaction (ai/redaction), which
 * removes every number, this one keeps what a developer needs: `file.js:1234:5678`, versions,
 * ports, HTTP codes, durations, counts, ISO times, request and order UUIDs, build hashes.
 *
 * What it removes, in this order (markers as in ai/redaction, plus `[secret removed]`):
 *
 * 1. Secrets. `cpk_…`, `sk_live_…`, `rk_live_…`, `sk_test_…`, `rk_test_…`; `Bearer <token>`
 *    (the token); and the value after a secret-named key (authorization, x-device-token,
 *    x-api-key, api_key, pin, password, passcode, secret, token, access_token, refresh_token)
 *    written `key=value`, `key: value` or JSON `"key":"value"` (the key stays).
 * 2. URLs with a scheme (`http://hub:4000/pos/orders/8f14…?phone=…`): the origin and the query
 *    and fragment go; path segments that look like ids (a UUID, 8+ hex characters, 4+ digits)
 *    become `<id>`; a `:line:column` after the path stays. A path without a scheme loses only
 *    its query and fragment. A UUID outside a URL path stays (request and order ids are not
 *    personal data).
 * 3. Email addresses.
 * 4. Card numbers. 13 to 19 digits, alone (not part of a longer word or number, nor of a
 *    `-`-joined id), that pass the Luhn check, and EITHER are grouped like a card (single spaces
 *    or dashes, every group but the last of 4 digits, or Amex 4-6-5) OR are one bare run of
 *    15, 16 or 19 digits that is not a time: a bare run right after a time word (ms, at, took,
 *    time, ts, epoch, timestamp, and its `=` or `:`) stays. So a bare 13-digit epoch in
 *    milliseconds always stays, and so does a 14-digit or a non-Luhn number.
 * 5. Phone numbers (North American): 10 digits with an area code and exchange starting 2-9,
 *    with or without `(`, `)`, spaces, dots or dashes between the groups, optionally after
 *    `+1` or `1`; standing alone (not inside a longer word or number).
 * 6. Street addresses of the plain form `<1-6 digits> <1-3 capitalised words> <Street|St|Ave|
 *    Avenue|Road|Rd|Blvd|Drive|Dr|Lane|Ln|Way|Court|Ct>` with an optional `Apt|Unit|Suite|#`.
 *
 * A marker counts as part of a word for every rule, so applying it twice changes nothing more.
 */

export const TECHNICAL_REDACTION_MARKERS = {
  CARD: '[card removed]',
  PHONE: '[phone removed]',
  EMAIL: '[email removed]',
  ADDRESS: '[address removed]',
  SECRET: '[secret removed]', // secret-scan: allow (the placeholder itself, not a secret)
} as const;

const { CARD, PHONE, EMAIL, ADDRESS, SECRET } = TECHNICAL_REDACTION_MARKERS;

// ---- 1. secrets ---------------------------------------------------------------------------

const KEYED_TOKEN = /(?<![\w[\]])(?:cpk_|sk_live_|rk_live_|sk_test_|rk_test_)[A-Za-z0-9_]+/g;
const BEARER = /\b(Bearer\s+)(?!\[secret removed\])[A-Za-z0-9._~+/=-]+/gi;
const SECRET_KEYS =
  'x-device-token|x-api-key|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|passcode|password|secret|token|pin';
/** `"key": "value"` (JSON) */
const SECRET_JSON = new RegExp(
  `("(?:${SECRET_KEYS})"\\s*:\\s*)"(?!\\[secret removed\\]")(?:[^"\\\\]|\\\\.)*"`,
  'gi',
);
/** `key=value`, `key: value` (not `Bearer …`, which rule BEARER cleans). */
const SECRET_PAIR = new RegExp(
  `((?<![\\w-])(?:${SECRET_KEYS})(?![\\w-])["']?\\s*[:=]\\s*)(?!\\[secret removed\\]|Bearer\\s)(?:'[^']*'|[^\\s,;&"'}\\]]+)`,
  'gi',
);

// ---- 2. URLs ------------------------------------------------------------------------------

/**
 * A query or fragment runs to the next space, quote or bracket (parentheses inside it are
 * taken too: `encodeURIComponent` leaves them); a `:line:col` and closing parentheses at its
 * very end are given back (`x.js?v=3:12:4)`).
 */
const QUERY = String.raw`(?:[?#][^\s"'<>[\]]*)?`;
const URL_WITH_ORIGIN = new RegExp(
  String.raw`(?<![^\s("'<=,;{}|@])[a-z][a-z0-9+.-]*:\/\/[^\s/?#()"'<>[\]]*((?:\/(?:(?![a-z][a-z0-9+.-]*:\/\/)[^\s?#()"'<>:[\]])*)*(?::\d+){0,2})(${QUERY})`,
  'gi',
);
const PATH_WITH_QUERY = new RegExp(
  String.raw`(?<![\w.[\]])((?:\/[^\s/?#()"'<>[\]]+)+\/?)([?#][^\s"'<>[\]]*)`,
  'g',
);
const QUERY_TAIL = /(?::\d+){1,2}\)*$|\)+$/;

function urlReplacement(_match: string, path: string, query: string): string {
  return idPath(path) + (QUERY_TAIL.exec(query)?.[0] ?? '');
}
const ID_SEGMENT =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,}|\d{4,})$/i;

function idPath(path: string): string {
  return path
    .split('/')
    .map((segment) => {
      // `x.js:12:4`: the segment is `x.js`; its line and column stay.
      const m = /^(.*?)((?::\d+){0,2})$/.exec(segment);
      const name = m?.[1] ?? segment;
      return ID_SEGMENT.test(name) ? `<id>${m?.[2] ?? ''}` : segment;
    })
    .join('/');
}

// ---- 3. emails ----------------------------------------------------------------------------

const EMAIL_RE =
  /(?<![\w.%+[\]-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w[\]])/g;

// ---- 4. cards -----------------------------------------------------------------------------

const CARD_CANDIDATE = /(?<![\w[\]-])\d(?:[ -]?\d){12,18}(?![\w[\]]|-[\w[\]])/g;
const TIME_WORD_BEFORE = /(?:\b(?:ms|at|took|time|ts|epoch|timestamp)\s*[=:]?\s*)$/i;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function isCard(candidate: string, before: string): boolean {
  const digits = candidate.replace(/[ -]/g, '');
  if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) return false;
  const groups = candidate.split(/[ -]/);
  if (groups.length === 1) {
    if (![15, 16, 19].includes(digits.length)) return false;
    return !TIME_WORD_BEFORE.test(before);
  }
  // One kind of separator, one at a time ("4111 1111 1111 1111", "3782-822463-10005").
  if (/[ ][-]|[-][ ]/.test(candidate) || (candidate.includes(' ') && candidate.includes('-')))
    return false;
  const lengths = groups.map((g) => g.length);
  const amex = lengths.join() === '4,6,5' || lengths.join() === '4,6,4';
  const fours = lengths.slice(0, -1).every((n) => n === 4) && (lengths.at(-1) ?? 0) <= 4;
  return amex || fours;
}

/**
 * A candidate can hold a card after other digits ("x.js:1:2 4111 1111 1111 1111" reads as
 * "2 4111 …"): every run of whole groups is tried, the longest first.
 */
function cardsIn(candidate: string, before: string): string {
  const parts = candidate.split(/([ -])/);
  const groups = parts.filter((_, i) => i % 2 === 0);
  for (let size = groups.length; size >= 1; size--)
    for (let first = 0; first + size <= groups.length; first++) {
      const from = first * 2;
      const to = (first + size - 1) * 2;
      const text = parts.slice(from, to + 1).join('');
      const prefix = before + parts.slice(0, from).join('');
      if (!isCard(text, prefix.slice(-16))) continue;
      return (
        parts.slice(0, from).join('') +
        CARD +
        (to + 1 < parts.length ? cardsIn(parts.slice(to + 1).join(''), '') : '')
      );
    }
  return candidate;
}

// ---- 5. phones ----------------------------------------------------------------------------

const PHONE_RE =
  /(?<![\w+[\]])(?:\+?1[\s.-]?)?(?:\([2-9]\d{2}\)|[2-9]\d{2})(?:[\s.-]|%20)?[2-9]\d{2}(?:[\s.-]|%20)?\d{4}(?![\w[\]])/g;

// ---- 6. street addresses --------------------------------------------------------------------

const SUFFIXES = [
  'Street',
  'St',
  'Ave',
  'Avenue',
  'Road',
  'Rd',
  'Blvd',
  'Drive',
  'Dr',
  'Lane',
  'Ln',
  'Way',
  'Court',
  'Ct',
];
const SUFFIX = SUFFIXES.flatMap((s) => [s, s.toLowerCase()]).join('|');
const ADDRESS_RE = new RegExp(
  String.raw`(?<![\w[\]])\d{1,6}\s+(?:[A-Z][A-Za-z0-9'-]*\s+){1,3}(?:${SUFFIX})(?![\w[\]])\.?(?:,?\s*(?:Apt|Apartment|Unit|Suite|Ste|#)\.?\s*#?[A-Za-z0-9-]+)?`,
  'g',
);

/** Remove personal data and secrets from a message, a stack or a log line (rules above). */
export function redactTechnicalText(text: string): string {
  let out = text
    .replace(KEYED_TOKEN, SECRET)
    .replace(BEARER, `$1${SECRET}`)
    .replace(SECRET_JSON, `$1"${SECRET}"`)
    .replace(SECRET_PAIR, `$1${SECRET}`);
  out = out.replace(URL_WITH_ORIGIN, urlReplacement).replace(PATH_WITH_QUERY, urlReplacement);
  out = out.replace(EMAIL_RE, EMAIL);
  out = out.replace(CARD_CANDIDATE, (match: string, offset: number, whole: string) =>
    cardsIn(match, whole.slice(Math.max(0, offset - 16), offset)),
  );
  out = out.replace(PHONE_RE, PHONE);
  out = out.replace(ADDRESS_RE, ADDRESS);
  return out;
}

/** True when `redactTechnicalText` would change the text. */
export function hasPersonalData(text: string): boolean {
  return redactTechnicalText(text) !== text;
}
