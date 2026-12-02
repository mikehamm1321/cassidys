import type { AddressSuggestResponse } from '@cassidys/contracts';
import { addressSuggestQuery, shapeSuggestions, type AddressSuggester } from '@cassidys/domain';

/** Suggestions are a typing aid: a slow service is dropped quickly, and typing carries on. */
export const ADDRESS_SUGGEST_TIMEOUT_MS = 3000;

/** The provider failed, timed out or answered junk. Carries no provider text on purpose. */
export class AddressSuggestUnavailable extends Error {
  constructor() {
    super('Address suggestions are not available right now');
    this.name = 'AddressSuggestUnavailable';
  }
}

/**
 * Asks the configured suggester (none until Q-34 is answered) and shapes its answer. Nothing
 * here stores or logs the typed text: suggestions are not cached, and a provider's own error
 * is swallowed so its wording (which may quote the address or a key) goes nowhere.
 */
export class AddressSuggestService {
  constructor(
    private readonly provider: AddressSuggester | undefined,
    private readonly timeoutMs = ADDRESS_SUGGEST_TIMEOUT_MS,
  ) {}

  get configured(): boolean {
    return this.provider !== undefined;
  }

  async suggest(
    text: string,
    near?: { latitude: number; longitude: number },
  ): Promise<AddressSuggestResponse> {
    const provider = this.provider;
    if (!provider) return { status: 'NOT_CONFIGURED' };
    const query = addressSuggestQuery(text, near);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AddressSuggestUnavailable());
      }, this.timeoutMs);
    });
    try {
      const raw = await Promise.race([provider.suggest(query, controller.signal), timeout]);
      if (!Array.isArray(raw)) throw new AddressSuggestUnavailable();
      return { status: 'OK', suggestions: shapeSuggestions(raw) };
    } catch {
      throw new AddressSuggestUnavailable();
    } finally {
      clearTimeout(timer);
    }
  }
}
