import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { CouponsSection } from '../src/components/sections/CouponsSection';
import { NO_ISSUES } from '../src/model/issues';
import { smallMenu } from './fixtures/menu';

function Harness({ initial }: { initial: MenuDocument }) {
  const [doc, setDoc] = useState(initial);
  return <CouponsSection doc={doc} onChange={setDoc} issues={NO_ISSUES} />;
}

const orderTypes = () =>
  within(screen.getByRole('group', { name: 'Order types (none = all)' }))
    .getAllByRole('button')
    .map((b) => b.textContent);

function openCoupon() {
  fireEvent.click(screen.getByRole('button', { name: /SAVE5/ }));
}

describe('coupon order types (Q-62: no catering)', () => {
  it('offers Pickup, Delivery and Dine-in, not Catering', () => {
    render(<Harness initial={smallMenu()} />);
    openCoupon();
    expect(orderTypes()).toEqual(['Pickup', 'Delivery', 'Dine-in']);
  });

  it('still shows Catering, pressed, on a coupon saved with it, until it is taken off', () => {
    const menu = smallMenu();
    const [coupon] = menu.coupons;
    if (coupon === undefined) throw new Error('fixture has a coupon');
    render(
      <Harness
        initial={{ ...menu, coupons: [{ ...coupon, fulfillmentTypes: ['PICKUP', 'CATERING'] }] }}
      />,
    );
    openCoupon();
    expect(orderTypes()).toEqual(['Pickup', 'Delivery', 'Dine-in', 'Catering']);
    const catering = screen.getByRole('button', { name: 'Catering' });
    expect(catering.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(catering);
    expect(orderTypes()).toEqual(['Pickup', 'Delivery', 'Dine-in']);
    expect(screen.getByRole('button', { name: 'Pickup' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });
});
