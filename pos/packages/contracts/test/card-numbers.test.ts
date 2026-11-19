import { describe, expect, it } from 'vitest';
import {
  CARD_NUMBER_MARK,
  CartLineSchema,
  FulfillmentSchema,
  hasCardNumber,
  maskCardNumbers,
  OnlineOrderRequestSchema,
} from '../src/index';

// Test numbers the card networks publish for this purpose; none is a real account.
const VISA = '4111 1111 1111 1111';
const AMEX = '378282246310005';
const MASTERCARD = '5555-5555-5555-4444';

describe('card numbers never rest in a note (audit 2026-11-19, A6-02)', () => {
  it('takes out a card number however it is grouped and leaves the rest', () => {
    expect(maskCardNumbers(`card ${VISA} exp 12/28 please charge`)).toBe(
      `card ${CARD_NUMBER_MARK} exp 12/28 please charge`,
    );
    expect(maskCardNumbers(`amex ${AMEX}.`)).toBe(`amex ${CARD_NUMBER_MARK}.`);
    expect(maskCardNumbers(`${MASTERCARD} and ${VISA}`)).toBe(
      `${CARD_NUMBER_MARK} and ${CARD_NUMBER_MARK}`,
    );
    expect(maskCardNumbers('4111111111111111')).toBe(CARD_NUMBER_MARK);
  });

  it('finds the number when the expiry runs into it', () => {
    expect(maskCardNumbers(`${VISA} 12 28`)).toBe(`${CARD_NUMBER_MARK} 12 28`);
    expect(hasCardNumber(`pay with 4111-1111-1111-1111 1228 123`)).toBe(true);
  });

  it('leaves phone numbers, short numbers and long numbers that are not cards alone', () => {
    for (const text of [
      'call 559-555-0142 on arrival',
      '+1 (559) 555-0142',
      'gate code 4471, apt 12',
      'order 1234567890123', // 13 digits, fails the check every card passes
      '2 large, 3 medium, 12 wings, 24 ranch',
      'extra napkins',
      '',
    ]) {
      expect(maskCardNumbers(text)).toBe(text);
      expect(hasCardNumber(text)).toBe(false);
    }
  });

  it('never makes a text longer, so a masked note still fits where it is stored', () => {
    const note = `${'x'.repeat(480)} ${AMEX}`.slice(0, 500);
    expect(maskCardNumbers(note).length).toBeLessThanOrEqual(note.length);
  });

  it('is applied by the schemas every channel is read with', () => {
    expect(FulfillmentSchema.parse({ type: 'PICKUP', note: `charge ${VISA}` }).note).toBe(
      `charge ${CARD_NUMBER_MARK}`,
    );
    expect(
      CartLineSchema.parse({
        itemId: 'pizza_cheese',
        variantId: 'large',
        quantity: 1,
        note: `my card is ${VISA}`,
      }).note,
    ).toBe(`my card is ${CARD_NUMBER_MARK}`);
    const web = OnlineOrderRequestSchema.parse({
      cart: {
        lines: [{ itemId: 'pizza_cheese', variantId: 'large', quantity: 1, note: VISA }],
      },
      fulfillment: { type: 'DELIVERY', note: `use ${AMEX}` },
      customer: { name: 'Dana', phone: '+15595550142' },
      address: {
        line1: '1 Main St',
        city: 'Fresno',
        region: 'CA',
        postalCode: '93701',
        instructions: `card ${MASTERCARD} is under the mat`,
      },
      payment: 'TO_DRIVER',
      expectedTotalCents: 1599,
    });
    expect(web.cart.lines[0]?.note).toBe(CARD_NUMBER_MARK);
    expect(web.fulfillment.note).toBe(`use ${CARD_NUMBER_MARK}`);
    expect(web.address?.instructions).toBe(`card ${CARD_NUMBER_MARK} is under the mat`);
  });
});
