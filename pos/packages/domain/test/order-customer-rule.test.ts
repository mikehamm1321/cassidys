import { describe, expect, it } from 'vitest';
import { customerRequirement } from '../src/orders';

const phone = {
  id: '22222222-2222-4222-8222-222222222222',
  label: '',
  number: '+15595550101',
  primary: true,
};
const withPhone = { phone };
const noPhone = {};

describe('who the order is for (Q-67: pickup and dine-in need a customer with a phone)', () => {
  it('refuses a staff pickup or dine-in order with no customer', () => {
    for (const channel of ['COUNTER', 'PHONE'] as const)
      for (const type of ['PICKUP', 'DINE_IN'] as const)
        expect(customerRequirement({ channel, type, customer: undefined })).toBe(
          'ORDER_CUSTOMER_REQUIRED',
        );
    expect(customerRequirement({ channel: 'COUNTER', type: 'PICKUP', customer: null })).toBe(
      'ORDER_CUSTOMER_REQUIRED',
    );
  });

  it('refuses a customer with no phone number, and accepts one with a phone', () => {
    expect(customerRequirement({ channel: 'COUNTER', type: 'DINE_IN', customer: noPhone })).toBe(
      'ORDER_CUSTOMER_PHONE_REQUIRED',
    );
    expect(
      customerRequirement({ channel: 'COUNTER', type: 'PICKUP', customer: withPhone }),
    ).toBeUndefined();
  });

  it('accepts a customer whose file has a phone although none was chosen for the order', () => {
    expect(
      customerRequirement({
        channel: 'COUNTER',
        type: 'PICKUP',
        customer: noPhone,
        fileHasPhone: true,
      }),
    ).toBeUndefined();
  });

  it('leaves website, phone-assistant and marketplace orders alone: they carry their own contact', () => {
    for (const channel of ['WEB', 'AI_PHONE', 'MARKETPLACE'] as const)
      expect(customerRequirement({ channel, type: 'PICKUP', customer: undefined })).toBeUndefined();
  });

  it('leaves delivery to the delivery checks, and does nothing when the shop turns the rule off', () => {
    expect(
      customerRequirement({ channel: 'COUNTER', type: 'DELIVERY', customer: undefined }),
    ).toBeUndefined();
    expect(
      customerRequirement(
        { channel: 'COUNTER', type: 'PICKUP', customer: undefined },
        { requireCustomer: false },
      ),
    ).toBeUndefined();
  });
});
