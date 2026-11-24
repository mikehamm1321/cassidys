import { validateColumns, type TicketDocument } from './document';
import { DEFAULT_DRAWER_PULSE, type PrinterSettings } from './printer-settings';
import { glyph } from './font';
export type PrinterProfile = 'escpos' | 'star-line' | 'starprnt' | 'star-graphic';
export interface Bitmap {
  width: number;
  height: number;
  data: Uint8Array;
}

export function validateDocument(doc: TicketDocument): void {
  validateColumns(doc.columns);
  if (
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Persisted JSON crosses this runtime boundary.
    doc.version !== 1 ||
    !Number.isInteger(doc.feedLines) ||
    doc.feedLines < 0 ||
    doc.feedLines > 255 ||
    !['none', 'partial', 'full'].includes(doc.cut)
  )
    throw new Error('Invalid ticket document');
  for (const l of doc.lines) {
    if (
      ![1, 2].includes(l.scale) ||
      typeof l.bold !== 'boolean' ||
      typeof l.invert !== 'boolean' ||
      !['left', 'center', 'right'].includes(l.align) ||
      /[^\x20-\x7e]/.test(l.text) ||
      l.text.length * l.scale > doc.columns
    )
      throw new Error('Unsafe or overflowing ticket line');
  }
}

export function rasterize(doc: TicketDocument, width: number): Bitmap {
  validateDocument(doc);
  if (!Number.isInteger(width) || width < 128 || width > 2048 || width % 8 !== 0)
    throw new RangeError('Raster width must be 128–2048 and byte-aligned');
  const cell = Math.floor(width / doc.columns);
  const pixel = Math.floor(cell / 6);
  if (pixel < 1) throw new RangeError('Raster too narrow for the column count');
  const height = doc.lines.reduce((h, l) => h + 9 * pixel * l.scale, 0) + doc.feedLines * 9 * pixel;
  if (height < 1 || height > 32000)
    throw new RangeError('Raster height exceeds supported page size');
  const stride = width / 8;
  const data = new Uint8Array(stride * height);
  const dot = (x: number, y: number, black: boolean) => {
    if (x < 0 || x >= width || y < 0 || y >= height) throw new RangeError('Raster pixel overflow');
    const index = y * stride + (x >> 3);
    const mask = 0x80 >> (x % 8);
    data[index] = black ? (data[index] ?? 0) | mask : (data[index] ?? 0) & ~mask;
  };
  let y = 0;
  for (const line of doc.lines) {
    const px = pixel * line.scale,
      cw = cell * line.scale,
      h = 9 * px;
    const contentWidth = line.text.length * cw;
    const x0 =
      line.align === 'right'
        ? width - contentWidth
        : line.align === 'center'
          ? Math.floor((width - contentWidth) / 2)
          : 0;
    if (line.invert)
      for (let dy = 0; dy < h; dy++)
        for (let dx = 0; dx < contentWidth; dx++) dot(x0 + dx, y + dy, true);
    for (let i = 0; i < line.text.length; i++) {
      const rows = glyph(line.text[i] ?? ' ');
      for (let gy = 0; gy < 7; gy++)
        for (let gx = 0; gx < 5; gx++)
          if (((rows[gy] ?? 0) & (1 << (4 - gx))) !== 0) {
            for (let dy = 0; dy < px; dy++)
              for (let dx = 0; dx < px + (line.bold ? 1 : 0); dx++)
                dot(x0 + i * cw + gx * px + dx, y + px + gy * px + dy, !line.invert);
          }
    }
    y += h;
  }
  return { width, height, data };
}

/** Restricted command subset, grounded in the vendor references in README.
 * No drawer, nonvolatile config, or device/network changes are emitted.
 */
export function encodeTicket(
  doc: TicketDocument,
  config: { profile: PrinterProfile; widthDots?: number },
): Uint8Array {
  validateDocument(doc);
  const out: number[] = [];
  const put = (...bytes: number[]) => {
    out.push(...bytes);
  };
  const ascii = (text: string) => {
    for (const ch of text) out.push(ch.charCodeAt(0));
  };
  if (config.profile === 'star-graphic') {
    const bitmap = rasterize(doc, config.widthDots ?? 576);
    put(27, 42, 114, 82, 27, 42, 114, 65); // initialize, enter raster
    put(27, 42, 114, 80, 48, 0); // continuous page, ASCII parameter
    put(27, 42, 114, 69);
    ascii(doc.cut === 'partial' ? '13' : doc.cut === 'full' ? '9' : '1');
    put(0);
    const stride = bitmap.width / 8;
    for (let y = 0; y < bitmap.height; y++) {
      put(0x62, stride & 255, stride >> 8); // uncompressed row, automatic dot-line advance
      for (const b of bitmap.data.subarray(y * stride, (y + 1) * stride)) out.push(b);
    }
    put(27, 12, 4, 27, 42, 114, 66); // EOT, quit raster
    return Uint8Array.from(out);
  }
  if (!['escpos', 'star-line', 'starprnt'].includes(config.profile))
    throw new Error('Unknown printer profile');
  const epson = config.profile === 'escpos';
  put(27, 64);
  if (epson)
    put(27, 77, 0, 27, 82, 0); // Font A, USA international set
  else put(27, 82, 0, 27, 30, 70, 0); // USA, Font A (Star Line/StarPRNT)
  for (const l of doc.lines) {
    const align = { left: 0, center: 1, right: 2 }[l.align];
    if (epson)
      put(
        27,
        97,
        align,
        27,
        69,
        l.bold ? 1 : 0,
        29,
        66,
        l.invert ? 1 : 0,
        29,
        33,
        l.scale === 2 ? 17 : 0,
      );
    else
      put(
        27,
        29,
        97,
        align,
        27,
        l.bold ? 69 : 70,
        27,
        l.invert ? 52 : 53,
        27,
        105,
        l.scale - 1,
        l.scale - 1,
      );
    ascii(l.text);
    put(10);
  }
  if (epson) {
    put(27, 69, 0, 29, 66, 0, 29, 33, 0, 27, 100, doc.feedLines);
    if (doc.cut !== 'none') put(29, 86, doc.cut === 'partial' ? 66 : 65, 0);
  } else {
    put(27, 70, 27, 53, 27, 105, 0, 0);
    // ESC a n feeds n lines, n from 1 to 127 (StarPRNT specification 4.50, p.46): no feed
    // is no command.
    if (doc.feedLines > 0) put(27, 97, Math.min(doc.feedLines, 127));
    if (doc.cut !== 'none') put(27, 100, doc.cut === 'partial' ? 3 : 2);
  }
  return Uint8Array.from(out);
}

/**
 * M6-T11: open the cash drawer plugged into this printer's drawer port. Its own tiny job,
 * never part of a ticket: the hub sends it only for a logged reason, within seconds.
 *
 * - `escpos`: ESC p m t1 t2 (Epson "generate pulse"): pin 2, 50 ms on, 500 ms off.
 * - Star profiles: BEL, "external device 1 drive instruction", with the printer's own
 *   pulse width. Star's support note gives the same single character (Ctrl+G) for the
 *   TSP100, TSP100ECO, TSP100III and TSP650II alike. To be confirmed on the shop's exact
 *   model at the hardware bench (Q-08) before go-live.
 */
export function encodeDrawerKick(
  profile: PrinterProfile,
  settings: PrinterSettings = {},
): Uint8Array {
  if (profile === 'escpos') {
    // Per printer since 2026-11-23: the pin and the pulse are the printer model's. ESC p m
    // t1 t2: m 0 is pin 2, m 1 is pin 5; each time is in units of 2 ms.
    const pulse = settings.drawer ?? DEFAULT_DRAWER_PULSE;
    return Uint8Array.from([27, 112, pulse.pin === 5 ? 1 : 0, pulse.onMs / 2, pulse.offMs / 2]);
  }
  // The profile comes from a database row: an unknown one is refused, never guessed.
  if (['star-line', 'starprnt', 'star-graphic'].includes(profile)) return Uint8Array.from([7]);
  throw new Error('Unknown printer profile');
}
