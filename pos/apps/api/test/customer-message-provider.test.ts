import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { FakeMessageProvider } from '../src/messages';
import { messageProviderFor, messageProviderName } from '../src/messages/provider';
import { TwilioMessageProvider } from '../src/messages/twilio-provider';

/**
 * M8-T07b: until the owner chooses a provider, a production hub can send no text at all, and
 * the fake (which sends nothing anywhere) exists only where someone asked for it.
 */
describe('which provider sends order texts (M8-T07b)', () => {
  it('none unless asked for: the default configuration sends nothing', () => {
    for (const NODE_ENV of ['development', 'test'] as const) {
      const config = loadConfig({ NODE_ENV });
      expect(config.CUSTOMER_MESSAGES_PROVIDER).toBe('none');
      expect(messageProviderFor(config)).toBeNull();
    }
  });

  it('the fake only when a non-production setting asks for it', () => {
    const config = loadConfig({ NODE_ENV: 'development', CUSTOMER_MESSAGES_PROVIDER: 'fake' });
    expect(messageProviderFor(config)).toBeInstanceOf(FakeMessageProvider);
    // A test's own provider is used as it is; an explicit "none" stays none.
    const mine = new FakeMessageProvider();
    expect(messageProviderFor(config, mine)).toBe(mine);
    expect(messageProviderFor(config, null)).toBeNull();
  });

  it('a production hub refuses to start when asked for the fake', () => {
    expect(() =>
      loadConfig({ NODE_ENV: 'production', CUSTOMER_MESSAGES_PROVIDER: 'fake' }),
    ).toThrow(/CUSTOMER_MESSAGES_PROVIDER/);
    expect(() =>
      loadConfig({ NODE_ENV: 'development', CUSTOMER_MESSAGES_PROVIDER: 'twilio' }),
    ).toThrow(/CUSTOMER_MESSAGES_PROVIDER/);
  });

  it('the Settings tab is told only the provider`s name', () => {
    expect(messageProviderName(null)).toBe('NONE');
    expect(messageProviderName(undefined)).toBe('NONE');
    expect(messageProviderName(new FakeMessageProvider())).toBe('FAKE');
    const twilio = new TwilioMessageProvider(
      {
        accountSid: `AC${'1'.repeat(32)}`,
        apiKeySid: `SK${'2'.repeat(32)}`,
        apiKeySecret: 'SyntheticTwilioKeySecret0000abcd', // secret-scan: allow
        from: '+18315550100',
      },
      { fetch: () => Promise.reject(new Error('no network in this test')) },
    );
    expect(messageProviderName(twilio)).toBe('TWILIO');
  });

  it('a production hub has no provider, whatever it is configured or handed', () => {
    const production = { NODE_ENV: 'production', CUSTOMER_MESSAGES_PROVIDER: 'none' } as const;
    expect(messageProviderFor(production)).toBeNull();
    expect(messageProviderFor(production, new FakeMessageProvider())).toBeNull();
    // Even if the configuration check were bypassed.
    expect(
      messageProviderFor({ NODE_ENV: 'production', CUSTOMER_MESSAGES_PROVIDER: 'fake' }),
    ).toBeNull();
  });
});
