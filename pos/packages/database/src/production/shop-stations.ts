import type { StationConfig } from './hardware-config';

/**
 * A station's name as a key: "Make line" and "make_line" are both `make_line`. A menu
 * category's `kitchenStation` is matched against this key.
 */
export function stationKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Owner 2026-11-14: "1 delivery drivers" printer. The station with this key prints the
 * driver's receipt for every delivery order (the whole order, drinks too, with the customer's
 * details) instead of a kitchen ticket; routes do not apply to it.
 */
export const DRIVERS_STATION_KEY = 'drivers';

export const isDriversStation = (station: { name: string }): boolean =>
  stationKey(station.name) === DRIVERS_STATION_KEY;

/** Categories whose lines print on the receipts only, never in the kitchen. */
export const RECEIPT_ONLY_CATEGORY_IDS: readonly string[] = ['drinks'];
/** A category's `kitchenStation` set to this says the same explicitly (a new drinks list). */
export const RECEIPT_ONLY_STATION = 'none';

/**
 * True only for Beverages (`drinks`) or a category marked `kitchenStation: "none"`. A blank
 * kitchenStation is not a marker: the admin leaves it blank, and food must still reach a
 * kitchen printer.
 */
export function receiptOnlyCategory(categoryId: string, kitchenStation: string): boolean {
  return (
    RECEIPT_ONLY_CATEGORY_IDS.includes(categoryId) ||
    stationKey(kitchenStation) === RECEIPT_ONLY_STATION
  );
}

/**
 * Owner 2026-11-14: "3 kitchen printers: 1 pizza make line, 1 delivery drivers, and 1 for
 * appetizers". The default routes (Cassidy's menu category ids): pizzas to the make line, every
 * other food to appetizers, drinks to no kitchen printer (they print on the receipts only:
 * the Beverages category has no route and no `kitchenStation`). Appetizers is listed first:
 * the first station also takes any food that no route names (a new category).
 */
export function shopStations(printers: {
  makeLine: string;
  appetizers: string;
  drivers: string;
}): StationConfig[] {
  const category = (id: string) => ({ type: 'CATEGORY' as const, id });
  return [
    {
      name: 'Appetizers',
      mode: 'PAPER',
      printer: printers.appetizers,
      routes: ['appetizers', 'salads', 'sandwiches', 'sides'].map(category),
    },
    {
      name: 'Make line',
      mode: 'PAPER',
      printer: printers.makeLine,
      routes: ['pizza', 'specialty_pizza'].map(category),
    },
    { name: 'Drivers', mode: 'PAPER', printer: printers.drivers, routes: [] },
  ];
}
