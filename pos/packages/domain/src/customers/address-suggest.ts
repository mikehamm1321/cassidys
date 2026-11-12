import {
  ADDRESS_SUGGEST_LIMIT,
  AddressSuggestionSchema,
  AddressSuggestRequestSchema,
  CoordinatesSchema,
  type AddressSuggestion,
} from '@cassidys/contracts';

/**
 * Wave 11 (w47): what an address suggestion service is ever given. Only the text the cashier
 * typed, the shop's own position as a bias, the shop's country and how many answers to send.
 * There is deliberately no field for a customer, an order or a terminal: a provider can only
 * learn what this object holds.
 */
export interface AddressSuggestQuery {
  readonly text: string;
  readonly near?: { readonly latitude: number; readonly longitude: number };
  readonly country: string;
  readonly limit: number;
}

/**
 * The port a future lookup service adapter fills (packages/integrations). It returns its
 * candidates as plain objects; the hub keeps only the ones that pass the contract. Any key
 * lives in the adapter's hub configuration, never in a terminal.
 */
export interface AddressSuggester {
  readonly name: string;
  suggest: (query: AddressSuggestQuery, signal: AbortSignal) => Promise<readonly unknown[]>;
}

/** Build the provider query from the typed text and the shop's own position, and nothing else. */
export function addressSuggestQuery(
  text: string,
  near?: { latitude: number; longitude: number },
  country = 'US',
): AddressSuggestQuery {
  const { text: typed } = AddressSuggestRequestSchema.parse({ text });
  const bias = near ? CoordinatesSchema.safeParse(near) : undefined;
  return Object.freeze({
    text: typed,
    ...(bias?.success
      ? { near: Object.freeze({ latitude: bias.data.latitude, longitude: bias.data.longitude }) }
      : {}),
    country,
    limit: ADDRESS_SUGGEST_LIMIT,
  });
}

/**
 * Keep what a provider sent only when it is a clean structured address: anything else is
 * dropped, never shown. Extra provider fields are stripped, repeats removed, at most five.
 */
export function shapeSuggestions(raw: readonly unknown[]): AddressSuggestion[] {
  const kept: AddressSuggestion[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    if (kept.length >= ADDRESS_SUGGEST_LIMIT) break;
    if (typeof candidate !== 'object' || candidate === null) continue;
    const c = candidate as Record<string, unknown>;
    // A bad position loses only the position: the street is still worth offering.
    const position = CoordinatesSchema.safeParse(c['coordinates']);
    const parsed = AddressSuggestionSchema.safeParse({
      line1: c['line1'],
      city: c['city'] ?? '',
      region: c['region'] ?? '',
      postalCode: c['postalCode'] ?? '',
      ...(position.success ? { coordinates: position.data } : {}),
    });
    if (!parsed.success) continue;
    const key = [parsed.data.line1, parsed.data.city, parsed.data.region, parsed.data.postalCode]
      .map((part) => part.toLowerCase())
      .join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(parsed.data);
  }
  return kept;
}
