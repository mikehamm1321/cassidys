import { useState } from 'react';
import type { MapConfigResponse, MenuDocument } from '@cassidys/contracts';
import type { AreaMapLoader } from '../../maps/types';
import { rowDomId } from '../../model/issues';
import { MoneyField, MoneyFieldScope, RowIssues, TextField, useMoneyFieldGroup } from '../fields';
import {
  DEFAULT_DELIVERY_FEE_CENTS,
  DEFAULT_DELIVERY_MINIMUM_CENTS,
  withOverlapRule,
} from '../../model/deliveryArea';
import { DeliveryShapesEditor } from './DeliveryShapesEditor';
import type { SectionProps } from './types';

export interface DeliveryAreaSectionProps extends SectionProps {
  /** Tests hand the map settings and a fake map in; the back office asks the hub. */
  mapConfig?: MapConfigResponse | undefined;
  mapLoader?: AreaMapLoader | undefined;
}

type Zone = MenuDocument['delivery']['zones'][number];

/** The one zone this screen owns; any other zone stays as stored data. */
export const RADIUS_ZONE_ID = 'delivery_radius';
/** A pizza shop's circle; a bigger number is almost surely a typing slip. */
export const MAX_RADIUS_MILES = 50;

const number = (text: string): number | undefined => {
  const t = text.trim();
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
};

/**
 * Wave 11 (Q-67 item 6): the delivery radius in plain words. The owner enters the shop's
 * position (latitude and longitude, until a lookup service is chosen for Q-34) and a radius
 * in miles. It is saved in the menu draft as the single active delivery zone, a
 * RADIUS_MILES zone with a centre, and goes live when the menu is published, as every zone
 * does. The hub then refuses delivery outside it (OUT_OF_ZONE) and blocks an address it
 * cannot place. With no radius set, nothing changes.
 *
 * Q-69, ADR-0017: the circle is the simple start. The real area is drawn above it
 * (DeliveryShapesEditor): shapes with their own fee, and shapes the shop does not go to.
 */
export function DeliveryAreaSection({
  doc,
  onChange,
  issues,
  mapConfig,
  mapLoader,
}: DeliveryAreaSectionProps) {
  const zones = doc.delivery.zones;
  const current = zones.find((z) => z.id === RADIUS_ZONE_ID);
  const shape = current?.shape?.kind === 'RADIUS_MILES' ? current.shape : undefined;
  const template = current ?? zones[0];
  const [latitude, setLatitude] = useState(shape?.center ? String(shape.center.latitude) : '');
  const [longitude, setLongitude] = useState(shape?.center ? String(shape.center.longitude) : '');
  const [miles, setMiles] = useState(shape ? String(shape.miles) : '');
  // With no zone yet the amounts start at the owner's (the $7.00 fee, the $25.00 minimum).
  const [feeCents, setFeeCents] = useState<number | undefined>(
    template?.feeCents ?? DEFAULT_DELIVERY_FEE_CENTS,
  );
  const [minimumCents, setMinimumCents] = useState<number | undefined>(
    template?.minimumSubtotalCents ?? DEFAULT_DELIVERY_MINIMUM_CENTS,
  );
  const [problems, setProblems] = useState<string[]>([]);
  const [done, setDone] = useState('');
  // The radius tool's amounts reach the draft only through "Use this delivery radius", so
  // they are checked there, not by the editor's Save.
  const amounts = useMoneyFieldGroup();
  const others = zones.filter((z) => z.id !== RADIUS_ZONE_ID);
  /** Drawn shapes have their own editor; the rest (ZIP lists, descriptions) is shown as stored. */
  const stored = others.filter((z) => z.shape?.kind !== 'POLYGON');
  const on = current?.active === true && shape?.center !== undefined;

  const setZones = (next: Zone[]) => {
    onChange({ ...doc, delivery: withOverlapRule({ ...doc.delivery, zones: next }) });
  };

  const apply = () => {
    const lat = number(latitude);
    const lng = number(longitude);
    const radius = number(miles);
    const found: string[] = [];
    if (lat === undefined || lat < -90 || lat > 90)
      found.push('Enter the shop’s latitude, a number between -90 and 90 (like 36.9741)');
    if (lng === undefined || lng < -180 || lng > 180)
      found.push('Enter the shop’s longitude, a number between -180 and 180 (like -122.0308)');
    if (radius === undefined || radius <= 0 || radius > MAX_RADIUS_MILES)
      found.push(`Enter the radius in miles, more than 0 and at most ${String(MAX_RADIUS_MILES)}`);
    if (feeCents === undefined) found.push('Enter the delivery fee (0.00 for free delivery)');
    if (minimumCents === undefined) found.push('Enter the order minimum (0.00 for none)');
    // What is typed: "7.O0" keeps the last fee that parsed, which must not be applied unseen.
    if (!amounts.check()) found.push('Fix the highlighted amount: it is not dollars and cents');
    setProblems(found);
    setDone('');
    if (
      found.length > 0 ||
      lat === undefined ||
      lng === undefined ||
      radius === undefined ||
      feeCents === undefined ||
      minimumCents === undefined
    )
      return;
    const zone: Zone = {
      id: RADIUS_ZONE_ID,
      name: `Within ${String(radius)} miles of the shop`,
      feeCents,
      minimumSubtotalCents: minimumCents,
      shape: { kind: 'RADIUS_MILES', miles: radius, center: { latitude: lat, longitude: lng } },
      active: true,
    };
    // The single active zone: two active zones that overlap would block every address.
    setZones([...others.map((z) => ({ ...z, active: false })), zone]);
    setDone('Saved in the draft. Publish the menu to start using this radius.');
  };

  const turnOff = () => {
    setZones(zones.map((z) => (z.id === RADIUS_ZONE_ID ? { ...z, active: false } : z)));
    setProblems([]);
    setDone(
      'The radius is off in the draft. Publish the menu to apply. With no active zone, the hub takes no delivery orders.',
    );
  };

  return (
    <div className="section" id={rowDomId('delivery')}>
      <h2>Delivery area</h2>
      <p className="help">
        Deliveries go only to addresses inside the delivery area: a simple circle around the shop,
        or the shapes drawn on the map. An address the hub cannot place on the map is not accepted
        for delivery; pickup and dine-in are not affected.
      </p>
      <p className="banner banner-info">
        The hub places each address on the map with its address lookup (Mapbox, with stored lookups
        on). If that is off or the internet is away, an address the hub has not placed before cannot
        be checked against the area and its delivery is not accepted.
      </p>
      <RowIssues
        issues={issues.all
          .filter((i) => i.path.startsWith('delivery'))
          .map((i) => ({ ...i, path: i.path.slice('delivery'.length + 1) }))}
      />
      <p className={on ? 'banner banner-ok' : 'banner banner-info'} role="status">
        {on && shape.center
          ? `In this draft: delivery within ${String(shape.miles)} miles of ${String(shape.center.latitude)}, ${String(shape.center.longitude)}.`
          : 'No delivery radius is set in this draft.'}
      </p>

      <DeliveryShapesEditor
        doc={doc}
        onChange={onChange}
        mapConfig={mapConfig}
        mapLoader={mapLoader}
      />

      <h3>A simple circle instead</h3>
      <p className="help">
        Within this many miles of the shop, in a straight line (not driving distance). Using the
        circle switches every drawn delivery shape off (they are kept); “we do not deliver here”
        shapes still apply inside the circle.
      </p>
      <h3>Where the shop is</h3>
      <p className="help">
        Enter the shop’s position as two numbers. In Google Maps, right-click the shop’s door and
        click the numbers shown at the top to copy them.
      </p>
      <div className="grid-3">
        <TextField
          label="Shop latitude"
          value={latitude}
          placeholder="36.9741"
          onChange={setLatitude}
        />
        <TextField
          label="Shop longitude"
          value={longitude}
          placeholder="-122.0308"
          onChange={setLongitude}
        />
        <TextField label="Radius in miles" value={miles} placeholder="5" onChange={setMiles} />
      </div>
      <div className="grid-3">
        <MoneyFieldScope group={amounts}>
          <MoneyField label="Delivery fee" cents={feeCents} allowBlank onChange={setFeeCents} />
          <MoneyField
            label="Order minimum for delivery"
            cents={minimumCents}
            allowBlank
            onChange={setMinimumCents}
          />
        </MoneyFieldScope>
      </div>
      {problems.length > 0 && (
        <div className="banner banner-error" role="alert">
          <p>Fix these first:</p>
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {done && (
        <p className="banner banner-ok" role="status">
          {done}
        </p>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button type="button" className="btn btn-primary" onClick={apply}>
          Use this delivery radius
        </button>
        {on && (
          <button type="button" className="btn btn-danger" onClick={turnOff}>
            Turn the radius off
          </button>
        )}
      </div>
      {stored.length > 0 && (
        <>
          <h3>Other delivery zones</h3>
          <p className="help">
            {on
              ? 'These are switched off while the radius is used. They are kept as they were.'
              : 'Kept as stored. Using the radius switches them off.'}
          </p>
          <pre className="json">{JSON.stringify(stored, null, 2)}</pre>
        </>
      )}
    </div>
  );
}
