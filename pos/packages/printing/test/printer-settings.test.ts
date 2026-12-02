import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DRAWER_PULSE,
  encodeDrawerKick,
  encodeTicket,
  parsePrinterSettings,
  readPrinterSettings,
  withPrinterSettings,
  type TicketDocument,
} from '../src/index';

// 2026-11-23: the owner's POSBANK A11 and the Star printers. The drawer's pin and pulse, the
// cut and the feed were fixed in the code; a printer's manual decides them, so they are set
// per printer. With nothing set, every byte is what it always was.
const doc: TicketDocument = {
  version: 1,
  columns: 42,
  lines: [{ text: 'TEST', align: 'left', bold: false, invert: false, scale: 1 }],
  feedLines: 4,
  cut: 'partial',
};

describe('the cash drawer pulse, per printer', () => {
  it('with nothing set is Epson’s usual: pin 2, 50 ms on, 500 ms off', () => {
    expect(DEFAULT_DRAWER_PULSE).toEqual({ pin: 2, onMs: 50, offMs: 500 });
    expect([...encodeDrawerKick('escpos')]).toEqual([27, 112, 0, 25, 250]);
    expect([...encodeDrawerKick('escpos', {})]).toEqual([27, 112, 0, 25, 250]);
  });

  it('pin 5 and another pulse: ESC p 1, each time in units of 2 ms', () => {
    expect([...encodeDrawerKick('escpos', { drawer: { pin: 5, onMs: 120, offMs: 240 } })]).toEqual([
      27, 112, 1, 60, 120,
    ]);
    expect([...encodeDrawerKick('escpos', { drawer: { pin: 2, onMs: 2, offMs: 510 } })]).toEqual([
      27, 112, 0, 1, 255,
    ]);
  });

  it('a Star printer is still one BEL: its pulse is set in the printer', () => {
    for (const profile of ['star-line', 'starprnt', 'star-graphic'] as const)
      expect([...encodeDrawerKick(profile, { drawer: { pin: 5, onMs: 120, offMs: 240 } })]).toEqual(
        [7],
      );
  });
});

describe('the cut and the feed, per printer', () => {
  const tail = (bytes: Uint8Array, n: number) => [...bytes.slice(-n)];

  it('with nothing set the ticket is as it was built', () => {
    expect(withPrinterSettings(doc, {})).toBe(doc);
    expect(tail(encodeTicket(doc, { profile: 'escpos' }), 7)).toEqual([27, 100, 4, 29, 86, 66, 0]);
  });

  it('a full cut and two lines of feed on this printer', () => {
    const mine = withPrinterSettings(doc, { cut: 'full', feedLines: 2 });
    expect(mine).toEqual({ ...doc, cut: 'full', feedLines: 2 });
    expect(tail(encodeTicket(mine, { profile: 'escpos' }), 7)).toEqual([27, 100, 2, 29, 86, 65, 0]);
    expect(doc.cut).toBe('partial');
  });

  it('a printer with no cutter: no cut command at all; zero feed is kept as zero', () => {
    const mine = withPrinterSettings(doc, { cut: 'none', feedLines: 0 });
    const bytes = encodeTicket(mine, { profile: 'escpos' });
    expect(tail(bytes, 3)).toEqual([27, 100, 0]);
    expect([...bytes].join(',')).not.toContain('29,86');
  });

  it('a Star printer: no feed is no feed command (ESC a takes 1 to 127), and the cut still follows', () => {
    const none = encodeTicket(withPrinterSettings(doc, { feedLines: 0, cut: 'full' }), {
      profile: 'starprnt',
    });
    // Ends: bold off, inverse off, size normal, then the full cut ESC d 2. No ESC a.
    expect(tail(none, 11)).toEqual([27, 70, 27, 53, 27, 105, 0, 0, 27, 100, 2]);
    expect([...none.slice(-11)]).not.toContain(97);
    const three = encodeTicket(withPrinterSettings(doc, { feedLines: 3 }), {
      profile: 'star-line',
    });
    expect(tail(three, 6)).toEqual([27, 97, 3, 27, 100, 3]);
  });

  it('only what is set changes', () => {
    expect(withPrinterSettings(doc, { feedLines: 6 })).toEqual({ ...doc, feedLines: 6 });
    expect(withPrinterSettings(doc, { cut: 'full' })).toEqual({ ...doc, cut: 'full' });
  });
});

describe('reading the settings from a printers-file entry', () => {
  it('takes what is there and nothing else', () => {
    expect(
      parsePrinterSettings({
        name: 'Counter',
        profile: 'escpos',
        drawer: { pin: 5, onMs: 100, offMs: 200 },
        cut: 'full',
        feedLines: 3,
        statusCheck: true,
      }),
    ).toEqual({
      settings: {
        drawer: { pin: 5, onMs: 100, offMs: 200 },
        cut: 'full',
        feedLines: 3,
        statusCheck: true,
      },
      problems: [],
    });
    expect(parsePrinterSettings({ name: 'Counter' })).toEqual({ settings: {}, problems: [] });
  });

  it.each([
    [{ drawer: { pin: 3, onMs: 50, offMs: 500 } }, /drawer is/],
    [{ drawer: { pin: 2, onMs: 51, offMs: 500 } }, /drawer is/],
    [{ drawer: { pin: 2, onMs: 50, offMs: 512 } }, /drawer is/],
    [{ drawer: { pin: 2, onMs: 0, offMs: 500 } }, /drawer is/],
    [{ drawer: 'pin 2' }, /drawer is/],
    [{ cut: 'tear' }, /cut is partial, full or none/],
    [{ feedLines: 13 }, /feedLines is 0 to 12/],
    [{ feedLines: 2.5 }, /feedLines is 0 to 12/],
    [{ statusCheck: 'yes' }, /statusCheck is true or false/],
  ])('says what is wrong with %o and sets nothing for it', (entry, message) => {
    const { settings, problems } = parsePrinterSettings(entry);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(message);
    expect(settings).toEqual({});
  });

  it('what the database hands back is read the same way; anything odd reads as nothing set', () => {
    expect(readPrinterSettings({ cut: 'full', feedLines: 2, colour: 'red' })).toEqual({
      cut: 'full',
      feedLines: 2,
    });
    expect(readPrinterSettings({ cut: 'tear', feedLines: 2 })).toEqual({});
    for (const odd of [null, undefined, 'x', 3, ['cut']])
      expect(readPrinterSettings(odd)).toEqual({});
  });
});
