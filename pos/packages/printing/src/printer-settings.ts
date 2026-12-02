import type { TicketDocument } from './document';

/**
 * What differs from one printer model to the next and used to be fixed in the code: how the
 * cash drawer is pulsed, how the paper is cut and fed, and whether the printer is asked for
 * its status before a ticket. Set per printer in the printers file; absent means the
 * behaviour the code always had (Epson's usual values).
 *
 * The owner's POSBANK A11 and the Star printers are the reason (2026-11-23): their manuals
 * decide these, not this code.
 */
export interface PrinterSettings {
  /** ESC/POS only: the drawer connector pin (2 or 5) and the pulse, in milliseconds. */
  drawer?: { pin: 2 | 5; onMs: number; offMs: number };
  /** Overrides every ticket's cut on this printer (a printer with no cutter: `none`). */
  cut?: 'partial' | 'full' | 'none';
  /** Overrides the blank lines fed before the cut (how far the print head is from the knife). */
  feedLines?: number;
  /** Ask the printer for its status (paper, cover) before each send. ESC/POS on the network only. */
  statusCheck?: boolean;
}

export const DEFAULT_DRAWER_PULSE = { pin: 2, onMs: 50, offMs: 500 } as const;

const KEYS = ['drawer', 'cut', 'feedLines', 'statusCheck'] as const;
const int = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * Reads the per-printer settings out of a printers-file entry. Every problem is said in
 * plain words; nothing is guessed or clamped.
 */
export function parsePrinterSettings(entry: Record<string, unknown>): {
  settings: PrinterSettings;
  problems: string[];
} {
  const problems: string[] = [];
  const settings: PrinterSettings = {};
  const drawer = entry['drawer'];
  if (drawer !== undefined) {
    const d = (typeof drawer === 'object' && drawer !== null ? drawer : {}) as Record<
      string,
      unknown
    >;
    const pin = d['pin'];
    // ESC p takes each time in units of 2 ms, one byte: 2 to 510 ms, even.
    const ms = (v: unknown) => int(v, 2, 510) && v % 2 === 0;
    if ((pin !== 2 && pin !== 5) || !ms(d['onMs']) || !ms(d['offMs']))
      problems.push('drawer is { "pin": 2 or 5, "onMs": and "offMs": even numbers from 2 to 510 }');
    else settings.drawer = { pin, onMs: d['onMs'] as number, offMs: d['offMs'] as number };
  }
  const cut = entry['cut'];
  if (cut !== undefined) {
    if (cut !== 'partial' && cut !== 'full' && cut !== 'none')
      problems.push('cut is partial, full or none');
    else settings.cut = cut;
  }
  const feedLines = entry['feedLines'];
  if (feedLines !== undefined) {
    if (!int(feedLines, 0, 12)) problems.push('feedLines is 0 to 12');
    else settings.feedLines = feedLines;
  }
  const statusCheck = entry['statusCheck'];
  if (statusCheck !== undefined) {
    if (typeof statusCheck !== 'boolean') problems.push('statusCheck is true or false');
    else settings.statusCheck = statusCheck;
  }
  return { settings, problems };
}

/** Settings as stored (a database column): anything not understood is dropped, never trusted. */
export function readPrinterSettings(stored: unknown): PrinterSettings {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
  const known: Record<string, unknown> = {};
  for (const key of KEYS) {
    const value = (stored as Record<string, unknown>)[key];
    if (value !== undefined) known[key] = value;
  }
  const { settings, problems } = parsePrinterSettings(known);
  return problems.length === 0 ? settings : {};
}

/** The ticket as this printer cuts and feeds it. */
export function withPrinterSettings(
  doc: TicketDocument,
  settings: PrinterSettings,
): TicketDocument {
  if (settings.cut === undefined && settings.feedLines === undefined) return doc;
  return {
    ...doc,
    cut: settings.cut ?? doc.cut,
    feedLines: settings.feedLines ?? doc.feedLines,
  };
}
