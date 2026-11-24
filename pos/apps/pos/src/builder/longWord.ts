/**
 * D-3: on a narrow tile (seven across at 1024 wide) a name with a long word ("Combination",
 * "Pepperoncini") is set a little smaller, so the word is not broken in the middle. The
 * class only takes effect at narrow widths (look.css); a wide tile keeps the full size.
 */
export function longWordClass(name: string): string | undefined {
  const longest = Math.max(0, ...name.split(/[\s/-]+/).map((word) => word.length));
  if (longest >= 11) return 'pb-word-11';
  if (longest >= 10) return 'pb-word-10';
  return undefined;
}

/**
 * D-8: an item's name too long for two lines of its narrow tile ("All-You-Can-Drink Fountain
 * Soda") is set smaller on three lines there, so it is shown whole.
 */
export function longNameClass(name: string): string | undefined {
  return name.length > 24 ? 'pos-item-long' : undefined;
}
