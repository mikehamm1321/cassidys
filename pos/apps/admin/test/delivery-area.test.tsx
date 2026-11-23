import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { matchDeliveryZones } from '@cassidys/domain';
import { Editor } from '../src/components/Editor';
import {
  DeliveryAreaSection,
  RADIUS_ZONE_ID,
} from '../src/components/sections/DeliveryAreaSection';
import { NO_ISSUES } from '../src/model/issues';
import { smallMenu } from './fixtures/menu';

let latest: MenuDocument | undefined;
function Harness({ initial }: { initial: MenuDocument }) {
  const [doc, setDoc] = useState(initial);
  latest = doc;
  return <DeliveryAreaSection doc={doc} onChange={setDoc} issues={NO_ISSUES} />;
}
const type = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const fill = (lat: string, lng: string, miles: string) => {
  type('Shop latitude', lat);
  type('Shop longitude', lng);
  type('Radius in miles', miles);
};
const withZone = (zone: MenuDocument['delivery']['zones'][number]): MenuDocument => {
  const menu = smallMenu();
  return { ...menu, delivery: { ...menu.delivery, zones: [zone] } };
};

describe('delivery radius in the back office (wave 11, Q-67 item 6)', () => {
  it('changes nothing until the owner sets a radius', () => {
    const initial = smallMenu();
    latest = undefined;
    render(<Harness initial={initial} />);
    expect(screen.getByRole('status').textContent).toBe('No delivery radius is set in this draft.');
    expect(latest).toBe(initial);
  });

  it('saves the shop position and miles as the single active radius zone in the draft', () => {
    const legacy = {
      id: 'town',
      name: 'Town',
      feeCents: 300,
      minimumSubtotalCents: 1500,
      shape: { kind: 'ZIP_CODES' as const, zips: ['95000'], country: 'US' },
      active: true,
    };
    render(<Harness initial={withZone(legacy)} />);
    fill('36.9741', '-122.0308', '5');
    fireEvent.click(screen.getByRole('button', { name: 'Use this delivery radius' }));
    const zones = latest?.delivery.zones ?? [];
    expect(zones).toEqual([
      { ...legacy, active: false },
      {
        id: RADIUS_ZONE_ID,
        name: 'Within 5 miles of the shop',
        // The existing fee and minimum carry over until the owner changes them.
        feeCents: 300,
        minimumSubtotalCents: 1500,
        shape: {
          kind: 'RADIUS_MILES',
          miles: 5,
          center: { latitude: 36.9741, longitude: -122.0308 },
        },
        active: true,
      },
    ]);
    expect(zones.filter((z) => z.active)).toHaveLength(1);
    // Still a valid menu document, and the hub's matcher uses it as a radius.
    const doc = MenuDocumentSchema.parse(latest);
    expect(
      matchDeliveryZones(doc.delivery, {
        coordinates: { latitude: 36.98, longitude: -122.03 },
        postalCode: '95000',
        country: 'US',
      }),
    ).toMatchObject({ status: 'MATCH', zoneId: RADIUS_ZONE_ID });
    expect(
      matchDeliveryZones(doc.delivery, {
        coordinates: { latitude: 37.5, longitude: -122.03 },
        postalCode: '95000',
        country: 'US',
      }),
    ).toMatchObject({ status: 'OUTSIDE' });
    expect(screen.getByText(/Publish the menu to start using this radius/)).toBeTruthy();
  });

  it('a first radius on a menu with no zone starts with the owner’s $7.00 fee and $25.00 minimum', () => {
    // Owner, 2026-11-14 ("only for delivery $7 fee") and 2026-11-23 ("Minimum delivery is $25").
    const initial = smallMenu();
    expect(initial.delivery.zones).toEqual([]);
    render(<Harness initial={initial} />);
    fill('36.925226', '-121.763197', '2');
    fireEvent.click(screen.getByRole('button', { name: 'Use this delivery radius' }));
    expect(latest?.delivery.zones).toEqual([
      {
        id: RADIUS_ZONE_ID,
        name: 'Within 2 miles of the shop',
        feeCents: 700,
        minimumSubtotalCents: 2500,
        shape: {
          kind: 'RADIUS_MILES',
          miles: 2,
          center: { latitude: 36.925226, longitude: -121.763197 },
        },
        active: true,
      },
    ]);
  });

  it('names every wrong entry and leaves the draft alone', () => {
    const initial = smallMenu();
    render(<Harness initial={initial} />);
    fill('north', '-200', '0');
    fireEvent.click(screen.getByRole('button', { name: 'Use this delivery radius' }));
    const alert = screen.getByRole('alert').textContent;
    expect(alert).toContain('latitude');
    expect(alert).toContain('longitude');
    expect(alert).toContain('radius in miles');
    expect(latest).toBe(initial);
  });

  it('shows a saved radius and can turn it off', () => {
    render(
      <Harness
        initial={withZone({
          id: RADIUS_ZONE_ID,
          name: 'Within 4 miles of the shop',
          feeCents: 0,
          minimumSubtotalCents: 0,
          shape: { kind: 'RADIUS_MILES', miles: 4, center: { latitude: 36.9, longitude: -122 } },
          active: true,
        })}
      />,
    );
    expect(screen.getByLabelText<HTMLInputElement>('Radius in miles').value).toBe('4');
    expect(screen.getAllByRole('status')[0]?.textContent).toContain('within 4 miles');
    fireEvent.click(screen.getByRole('button', { name: 'Turn the radius off' }));
    expect(latest?.delivery.zones[0]?.active).toBe(false);
    expect(screen.getAllByRole('status')[0]?.textContent).toBe(
      'No delivery radius is set in this draft.',
    );
  });

  it('is the Delivery section of the menu editor', () => {
    render(
      <Editor
        doc={smallMenu()}
        onChange={() => undefined}
        issues={NO_ISSUES}
        section="delivery"
        onSectionChange={() => undefined}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Delivery area' })).toBeTruthy();
    expect(screen.getByLabelText('Radius in miles')).toBeTruthy();
  });
});
