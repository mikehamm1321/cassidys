import { describe, expect, it } from 'vitest';
import { encodeDrawerKick, encodeTicket, type PrinterProfile } from '../src';

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');

/**
 * M6-T11: the cash drawer is opened through the printer's drawer port (BLUEPRINT §12.3).
 * The command is its own small job: a ticket never carries it.
 */
describe('cash drawer kick', () => {
  it('ESC/POS: ESC p, pin 2, 50 ms on and 500 ms off, and nothing else', () => {
    expect(hex(encodeDrawerKick('escpos'))).toBe('1b 70 00 19 fa');
  });

  it.each(['star-line', 'starprnt', 'star-graphic'] as const)(
    '%s: BEL, the drive instruction for external device 1, and nothing else',
    (profile) => {
      expect(hex(encodeDrawerKick(profile))).toBe('07');
    },
  );

  it('refuses a profile it does not know rather than sending a guess', () => {
    expect(() => encodeDrawerKick('laser' as PrinterProfile)).toThrow('Unknown printer profile');
  });

  it('no ticket opens the drawer: the text encoders never emit the kick', () => {
    const doc = {
      version: 1 as const,
      columns: 48,
      feedLines: 4,
      cut: 'partial' as const,
      lines: [
        {
          text: 'PICKUP #12',
          bold: true,
          invert: false,
          scale: 2 as const,
          align: 'left' as const,
        },
      ],
    };
    for (const profile of ['escpos', 'star-line', 'starprnt'] as const) {
      const bytes = [...encodeTicket(doc, { profile })];
      expect(bytes).not.toContain(0x07);
      // ESC p never appears (0x70 is also the letter "p", so look for the pair).
      expect(bytes.some((b, i) => b === 0x1b && bytes[i + 1] === 0x70)).toBe(false);
    }
  });
});
