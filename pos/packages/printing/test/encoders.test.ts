import { describe, expect, it } from 'vitest';
import { encodeTicket, rasterize, type TicketDocument } from '../src/index';
const doc: TicketDocument = {
  version: 1,
  columns: 48,
  lines: [{ text: 'NO ONION', bold: true, invert: true, scale: 2, align: 'left' }],
  feedLines: 4,
  cut: 'partial',
};
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
describe('printer encoders', () => {
  it('encodes ESC/POS commands against the documented bytes', () => {
    const bytes = encodeTicket(doc, { profile: 'escpos' });
    expect(hex(bytes)).toBe(
      '1b 40 1b 4d 00 1b 52 00 1b 61 00 1b 45 01 1d 42 01 1d 21 11 4e 4f 20 4f 4e 49 4f 4e 0a 1b 45 00 1d 42 00 1d 21 00 1b 64 04 1d 56 42 00',
    );
    expect(hex(bytes)).toMatchSnapshot();
  });
  for (const profile of ['star-line', 'starprnt'] as const)
    it(`encodes ${profile} commands`, () => {
      const bytes = encodeTicket(doc, { profile });
      expect(hex(bytes)).toBe(
        '1b 40 1b 52 00 1b 1e 46 00 1b 1d 61 00 1b 45 1b 34 1b 69 01 01 4e 4f 20 4f 4e 49 4f 4e 0a 1b 46 1b 35 1b 69 00 00 1b 61 04 1b 64 03',
      );
      expect(hex(bytes)).toMatchSnapshot();
    });
  it('frames every raster row and explicitly sets EOT cut mode', () => {
    const bitmap = rasterize(doc, 576);
    const bytes = encodeTicket(doc, { profile: 'star-graphic', widthDots: 576 });
    const header = [
      27, 42, 114, 82, 27, 42, 114, 65, 27, 42, 114, 80, 48, 0, 27, 42, 114, 69, 49, 51, 0,
    ];
    expect(Array.from(bytes.slice(0, header.length))).toEqual(header);
    for (let y = 0; y < bitmap.height; y++) {
      const offset = header.length + y * 75;
      expect(Array.from(bytes.slice(offset, offset + 3))).toEqual([0x62, 72, 0]);
      expect(bytes.slice(offset + 3, offset + 75)).toEqual(bitmap.data.slice(y * 72, (y + 1) * 72));
    }
    expect(Array.from(bytes.slice(-7))).toEqual([27, 12, 4, 27, 42, 114, 66]);
    expect({
      header: hex(bytes.slice(0, 21)),
      firstRow: hex(bytes.slice(21, 96)),
      tail: hex(bytes.slice(-7)),
      length: bytes.length,
    }).toMatchSnapshot();
  });
  it('renders a readable 576-dot page deterministically without clipped pixels', () => {
    const bitmap = rasterize(doc, 576);
    expect(bitmap.width).toBe(576);
    expect(bitmap.height).toBe(108);
    expect(bitmap.data.length).toBe(72 * 108);
    expect(bitmap.data.some((b) => b !== 0)).toBe(true);
    expect(rasterize(doc, 576)).toEqual(bitmap);
    const normal = {
      ...doc,
      lines: [{ ...doc.lines[0]!, bold: false, invert: false, scale: 1 as const }],
      feedLines: 0,
    };
    const bold = { ...normal, lines: [{ ...normal.lines[0]!, bold: true }] };
    const ink = (data: Uint8Array) =>
      Array.from(data).reduce((n, b) => n + b.toString(2).replace(/0/g, '').length, 0);
    expect(ink(rasterize(bold, 576).data)).toBeGreaterThan(ink(rasterize(normal, 576).data));
  });
  it('resets styles for later lines and supports no cut, full cut and alignment', () => {
    const second = {
      text: 'NEXT',
      bold: false,
      invert: false,
      scale: 1 as const,
      align: 'right' as const,
    };
    const bytes = hex(
      encodeTicket({ ...doc, cut: 'none', lines: [...doc.lines, second] }, { profile: 'escpos' }),
    );
    expect(bytes).toContain('1b 61 02 1b 45 00 1d 42 00 1d 21 00 4e 45 58 54');
    expect(bytes).not.toContain('1d 56');
    expect(hex(encodeTicket({ ...doc, cut: 'full' }, { profile: 'escpos' }))).toMatch(
      /1d 56 41 00$/,
    );
    expect(hex(encodeTicket({ ...doc, cut: 'full' }, { profile: 'starprnt' }))).toMatch(
      /1b 64 02$/,
    );
  });
  it('refuses unsafe documents at the encoder boundary', () => {
    for (const text of ['\u001bp', 'line\ncommand', 'é', 'X'.repeat(49)]) {
      expect(() =>
        encodeTicket(
          { ...doc, lines: [{ ...doc.lines[0]!, scale: 1, text }] },
          { profile: 'escpos' },
        ),
      ).toThrow();
    }
    expect(() => rasterize(doc, 575)).toThrow();
    expect(() => rasterize(doc, 128)).toThrow();
    expect(() => encodeTicket({ ...doc, version: 2 as 1 }, { profile: 'escpos' })).toThrow();
    expect(() => encodeTicket({ ...doc, feedLines: 256 }, { profile: 'escpos' })).toThrow();
  });
});
