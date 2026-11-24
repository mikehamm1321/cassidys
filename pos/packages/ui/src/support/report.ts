import {
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  type ClientErrorKind,
  type ClientErrorReport,
  type SupportApp,
} from '@cassidys/contracts';

/**
 * Support S0: turning a browser error into a report the hub accepts (packages/contracts
 * support.ts). A report says what the program did, never what a person typed or which order
 * was open: no full URLs (an address can carry an order id or a phone in its query), no form
 * values, no storage contents, no device token.
 */

/** The contract's pattern for `screen`; anything else is left out rather than sent. */
const SCREEN_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

/** The largest `count` the contract takes. */
export const COUNT_MAX = 1_000;

/** A URL anywhere in a text: scheme, `//`, then everything up to a space, quote or bracket. */
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s()<>"'`]*/gi;
/** Line and column after a URL in a stack frame: `index-abc.js:12:34`. */
const LINE_COL = /(:\d+){1,2}$/;
/** What a script file is called. A path segment without one is a screen address, maybe an id. */
const FILE_NAME = /^[\w.-]{1,120}\.(?:m?js|cjs|jsx?|tsx?|mts|cts|html?|css|wasm)$/i;

/** Stack lines from browser extensions: not our code, and not the shop's problem. */
const EXTENSION = /\b(?:chrome|moz|safari-web|ms-browser)-extension:\/\//i;

/**
 * Keep only the file name of a URL (and its line:column), so a stack frame from
 * `https://hub/pos/assets/index-B1.js?v=2:10:5` reads `index-B1.js:10:5`. An address that is
 * not a script file (`/pos/orders/8f14e45f?phone=…`) becomes `<page>`: its last part may be
 * an id.
 */
export function scrubUrl(url: string): string {
  const lineCol = LINE_COL.exec(url)?.[0] ?? '';
  let rest = lineCol === '' ? url : url.slice(0, -lineCol.length);
  // A query or a fragment can come before the line:column in some browsers' frames.
  const cut = rest.search(/[?#]/);
  if (cut !== -1) rest = rest.slice(0, cut);
  const afterOrigin = rest.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const last = afterOrigin.split('/').pop() ?? '';
  return FILE_NAME.test(last) ? `${last}${lineCol}` : '<page>';
}

/** Every URL in a text reduced as `scrubUrl` does; a known secret replaced. */
export function scrubText(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(URL_IN_TEXT, (url) => scrubUrl(url));
  for (const secret of secrets) {
    // Short strings would blank out ordinary words; a device token is long.
    if (secret.length >= 8) out = out.split(secret).join('[token]');
  }
  return out;
}

/** Cut to a limit without leaving half of a two-unit character at the end. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export function isExtensionStack(stack: string | undefined): boolean {
  return stack !== undefined && EXTENSION.test(stack);
}

/** The first line of a stack that names a place in the code (not the "TypeError: …" header). */
export function firstFrame(stack: string | undefined): string {
  if (stack === undefined) return '';
  for (const line of stack.split('\n')) {
    const t = line.trim();
    if (/^at\s/.test(t) || t.includes('@')) return t;
  }
  return '';
}

/** A report's identity for grouping on the screen: kind, message and where it happened. */
export function groupKey(r: Pick<ClientErrorReport, 'kind' | 'message' | 'stack'>): string {
  return `${r.kind}\n${r.message}\n${firstFrame(r.stack)}`;
}

/** A short, content-free hash (FNV-1a) of a key, for the crash marker in sessionStorage. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export function validScreen(screen: string | undefined): string | undefined {
  return screen !== undefined && SCREEN_PATTERN.test(screen) ? screen : undefined;
}

/**
 * What an error says about itself, without reading into objects: an Error gives its name and
 * message; a string is itself; anything else (an object that may hold an order) only its kind.
 */
export function describe(value: unknown): { message: string; stack: string | undefined } {
  if (value instanceof Error) {
    const name = typeof value.name === 'string' && value.name !== '' ? value.name : 'Error';
    const message = typeof value.message === 'string' ? value.message : '';
    const stack = typeof value.stack === 'string' && value.stack !== '' ? value.stack : undefined;
    return { message: message === '' ? name : `${name}: ${message}`, stack };
  }
  if (typeof value === 'string') return { message: value, stack: undefined };
  if (value === undefined || value === null) return { message: String(value), stack: undefined };
  if (typeof value === 'object') {
    const ctor = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return {
      message: `Non-error value (${typeof ctor === 'string' && ctor !== '' ? ctor : 'object'})`,
      stack: undefined,
    };
  }
  return { message: `Non-error value (${typeof value})`, stack: undefined };
}

export interface ReportInput {
  app: SupportApp;
  appVersion: string;
  kind: ClientErrorKind;
  message: string;
  stack?: string | undefined;
  componentStack?: string | undefined;
  screen?: string | undefined;
  occurredAtMs: number;
  frozenMs?: number | undefined;
  /** Texts that must never leave the screen (the device token). */
  secrets?: readonly string[];
}

/** A report shaped and cut to the contract. */
export function buildReport(input: ReportInput): ClientErrorReport {
  const secrets = input.secrets ?? [];
  const text = (s: string, max: number) => clip(scrubText(s, secrets), max);
  const report: ClientErrorReport = {
    app: input.app,
    appVersion: input.appVersion,
    kind: input.kind,
    message: text(input.message, CLIENT_ERROR_MESSAGE_MAX),
    occurredAt: new Date(input.occurredAtMs).toISOString(),
    count: 1,
  };
  if (input.stack !== undefined && input.stack !== '')
    report.stack = text(input.stack, CLIENT_ERROR_STACK_MAX);
  if (input.componentStack !== undefined && input.componentStack !== '')
    report.componentStack = text(input.componentStack, CLIENT_ERROR_STACK_MAX);
  const screen = validScreen(input.screen);
  if (screen !== undefined) report.screen = screen;
  if (input.frozenMs !== undefined) report.frozenMs = input.frozenMs;
  return report;
}
