/*
 * Which tickets are off the bottom of the screen. Pure, so it can be tested without a
 * browser: the board measures its cards and passes the numbers in.
 */

/** Height of the "more tickets below" strip; a ticket whose top is under it counts as hidden. */
export const STRIP_HEIGHT = 56;

/** Cards whose top edge is at or below the bottom of the screen (less the strip). */
export function ticketsBelow(
  tops: readonly number[],
  viewportHeight: number,
  stripHeight = STRIP_HEIGHT,
): number {
  const edge = viewportHeight - stripHeight;
  return tops.filter((top) => top >= edge).length;
}

/**
 * How far to scroll to bring the next row up: the top of the first hidden card, with a
 * small gap. Undefined when nothing is hidden.
 */
export function scrollToNextRow(
  tops: readonly number[],
  viewportHeight: number,
  stripHeight = STRIP_HEIGHT,
  gap = 8,
): number | undefined {
  const edge = viewportHeight - stripHeight;
  const hidden = tops.filter((top) => top >= edge);
  if (hidden.length === 0) return undefined;
  return Math.min(...hidden) - gap;
}

export const belowWords = (count: number): string =>
  `${count} more ${count === 1 ? 'ticket' : 'tickets'} below`;
