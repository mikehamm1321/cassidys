/** Semantic, printer-independent document. No device commands or drawer actions. */
export interface TicketLine {
  text: string;
  bold: boolean;
  invert: boolean;
  scale: 1 | 2;
  align: 'left' | 'center' | 'right';
}
export interface TicketDocument {
  version: 1;
  columns: number;
  lines: TicketLine[];
  feedLines: number;
  cut: 'partial' | 'full' | 'none';
}

/** Printable ASCII baseline for every encoder; never pass user control bytes. */
export function printable(text: string): string {
  return (
    text
      .replace(/[½⅓¼¾]/g, (c) => ({ '½': '1/2', '⅓': '1/3', '¼': '1/4', '¾': '3/4' })[c] ?? c)
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/[–—]/g, '-')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[\r\n\t]/g, ' ')
      // eslint-disable-next-line no-control-regex -- Explicitly strip printer command bytes from text.
      .replace(/[\x00-\x1f\x7f]/g, '')
      .replace(/[^\x20-\x7e]/gu, '?')
      .replace(/ +/g, ' ')
      .trim()
  );
}

/**
 * The line under a reprint's reason: who asked for it and when, in the shop's time zone,
 * 12-hour, no seconds: `BY: Maria G. 11/23 9:42 PM`. A missing name prints `staff`: a
 * reprint never fails over a name. Plain ASCII; `appendText` wraps it to the paper.
 */
export function reprintByText(name: string | null, at: Date, timeZone: string): string {
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid reprint time');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => {
    const found = parts.find((p) => p.type === type);
    if (!found) throw new Error('Missing reprint time part');
    return found.value;
  };
  const who = printable(name ?? '') || 'staff';
  const when = `${part('month')}/${part('day')} ${part('hour')}:${part('minute')} ${part('dayPeriod')}`;
  return printable(`BY: ${who} ${when}`);
}

export function validateColumns(columns: number): void {
  if (!Number.isInteger(columns) || columns < 16 || columns > 96)
    throw new RangeError('Ticket columns must be 16–96');
}

export function appendText(
  doc: TicketDocument,
  value: string,
  style: Partial<Omit<TicketLine, 'text'>> = {},
  indent = '',
): void {
  const lineStyle: Omit<TicketLine, 'text'> = {
    bold: false,
    invert: false,
    scale: 1,
    align: 'left',
    ...style,
  };
  const capacity = Math.floor(doc.columns / lineStyle.scale) - indent.length;
  if (capacity < 1) throw new RangeError('Indent leaves no printable width');
  let rest = printable(value);
  while (rest.length > capacity) {
    let end = rest.lastIndexOf(' ', capacity);
    if (end <= 0) end = capacity;
    doc.lines.push({ ...lineStyle, text: indent + rest.slice(0, end) });
    rest = rest.slice(end).trimStart();
  }
  if (rest) doc.lines.push({ ...lineStyle, text: indent + rest });
}

export function textPreview(doc: TicketDocument): string {
  return doc.lines.map((l) => l.text).join('\n');
}
