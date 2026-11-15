import {
  StoreSettingsSchema,
  type AutoDispatchSettingsInput,
  type OrderTextsSettingsInput,
  type RouteSuggestionSettingsInput,
  type StaffingSettingsInput,
  type StoreSettings,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** The query the Settings tab and each of its sections share. */
export const STORE_SETTINGS_QUERY_KEY = ['store-settings'] as const;

/**
 * Shop settings for the Settings tab: the hub sends only the sections this person has the
 * right to (route suggestions: delivery runs; staffing: the schedule; order texts: privacy).
 */
export async function getStoreSettings(): Promise<StoreSettings> {
  return StoreSettingsSchema.parse(await request<unknown>('GET', '/v1/store-settings'));
}

/** `key` is made once per Save press, so a resend of that press is one change on the hub. */
export async function saveStaffing(
  settings: StaffingSettingsInput,
  key: string,
): Promise<StoreSettings> {
  return StoreSettingsSchema.parse(
    await request<unknown>('PUT', '/v1/store-settings/staffing', {
      body: JSON.stringify(settings),
      headers: { 'idempotency-key': key },
    }),
  );
}

/** `key` is made once per Save press, so a resend of that press is one change on the hub. */
export async function saveAutoDispatch(
  settings: AutoDispatchSettingsInput,
  key: string,
): Promise<StoreSettings> {
  return StoreSettingsSchema.parse(
    await request<unknown>('PUT', '/v1/store-settings/auto-dispatch', {
      body: JSON.stringify(settings),
      headers: { 'idempotency-key': key },
    }),
  );
}

/**
 * Switch order texts on (the owner only) or off. `key` is made once per press, so a resend
 * of that press is one change on the hub.
 */
export async function saveOrderTexts(
  settings: OrderTextsSettingsInput,
  key: string,
): Promise<StoreSettings> {
  return StoreSettingsSchema.parse(
    await request<unknown>('PUT', '/v1/store-settings/order-texts', {
      body: JSON.stringify(settings),
      headers: { 'idempotency-key': key },
    }),
  );
}

/** `key` is made once per Save press, so a resend of that press is one change on the hub. */
export async function saveRouteSuggestions(
  settings: RouteSuggestionSettingsInput,
  key: string,
): Promise<StoreSettings> {
  return StoreSettingsSchema.parse(
    await request<unknown>('PUT', '/v1/store-settings/route-suggestions', {
      body: JSON.stringify(settings),
      headers: { 'idempotency-key': key },
    }),
  );
}

/** Decimal places a shop position is kept to: about a metre, plenty for directions. */
export const POSITION_PLACES = 5;

/** A latitude or longitude rounded for showing and saving, e.g. 36.974112 → "36.97411". */
export function positionText(value: number): string {
  return String(roundPosition(value));
}

export function roundPosition(value: number): number {
  const factor = 10 ** POSITION_PLACES;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** A typed decimal ("36.97", "-122.0308"); undefined when it is not one. */
export function parseDecimal(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

/**
 * Kilometres as typed ("0.5", "2", "20") to whole metres, worked on the digits so no
 * floating point rounding can creep in. Undefined when it is not a number with at most
 * three decimals (a metre is the smallest step stored).
 */
export function kmToMeters(text: string): number | undefined {
  const match = /^(\d*)(?:\.(\d{0,3}))?$/.exec(text.trim());
  if (!match) return undefined;
  const whole = match[1] ?? '';
  const fraction = match[2] ?? '';
  if (whole === '' && fraction === '') return undefined;
  return Number(whole === '' ? '0' : whole) * 1000 + Number(fraction.padEnd(3, '0'));
}

/** Whole metres shown as kilometres: 500 → "0.5", 2000 → "2". */
export function metersToKm(meters: number): string {
  const whole = Math.floor(meters / 1000);
  const fraction = String(meters % 1000)
    .padStart(3, '0')
    .replace(/0+$/, '');
  return fraction === '' ? String(whole) : `${String(whole)}.${fraction}`;
}
