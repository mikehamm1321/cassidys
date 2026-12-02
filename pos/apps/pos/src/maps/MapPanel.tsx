import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { lngLat, noDeliveryShapes, zoneShapes } from './geometry';
import { loadMapbox, MAP_STYLE } from './mapbox';
import type {
  Coordinates,
  DeliveryZone,
  LngLat,
  MapLoader,
  MapPin,
  MapView,
  NoDeliveryArea,
} from './types';
import './maps.css';

export const MAP_OFF_TEXT = 'Map not available. The list below has everything.';
/** Nothing drawn by then: show the list only. */
export const MAP_TIMEOUT_MS = 8000;

export interface MapPanelProps {
  /** Names the map and its list for screen readers: "Delivery map". */
  label: string;
  /** The hub's public map token; `null` is "no map", `undefined` is "still asking". */
  token: string | null | undefined;
  shop: Coordinates | null;
  zones: readonly DeliveryZone[];
  /** ADR-0017: shapes the shop does not deliver to. The switched-on ones are drawn. */
  noDeliveryAreas?: readonly NoDeliveryArea[] | undefined;
  pins: readonly MapPin[];
  /** Pin ids in stop order, joined by a line and numbered 1, 2, 3. */
  route?: readonly string[] | undefined;
  onSelectPin?: ((id: string) => void) | undefined;
  /** Mapbox GL JS by default; tests pass a fake. */
  loader?: MapLoader | undefined;
}

type Status = 'idle' | 'loading' | 'ready' | 'off';
const NO_AREAS: readonly NoDeliveryArea[] = [];

const tokenColor = (element: Element, name: string, fallback: string) =>
  getComputedStyle(element).getPropertyValue(name).trim() || fallback;

/**
 * The delivery map (ADR-0016). The list is the truth and the map a picture of it: every pin
 * is also a row, and if the map cannot draw for any reason (no token, no library, no WebGL,
 * offline, a style or tile error, or nothing after 8 seconds) one quiet line takes its place
 * and the list stays. It never retries, never shows a dialog, and never blocks the screen.
 */
export function MapPanel({
  label,
  token,
  shop,
  zones,
  noDeliveryAreas = NO_AREAS,
  pins,
  route = [],
  onSelectPin,
  loader = loadMapbox,
}: MapPanelProps) {
  const [status, setStatus] = useState<Status>('idle');
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const container = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const view = useRef<MapView | undefined>(undefined);
  const failed = useRef(false);
  const markers = useRef(new Map<string, HTMLButtonElement>());
  const choose = useRef<(id: string) => void>(() => undefined);
  choose.current = (id: string) => {
    setSelected(id);
    onSelectPin?.(id);
  };

  // Start once, when the token is known. A failure is final for this panel.
  useEffect(() => {
    if (token === undefined || failed.current) return;
    const fail = () => {
      failed.current = true;
      const current = view.current;
      view.current = undefined;
      try {
        current?.remove();
      } catch {
        // Already gone.
      }
      setStatus('off');
    };
    if (token === null || !navigator.onLine) {
      fail();
      return;
    }
    let done = false;
    setStatus('loading');
    // A hidden tab draws nothing, so the wait only counts while the screen is showing.
    const waited = () => {
      if (done) return;
      if (document.visibilityState === 'hidden') timer = window.setTimeout(waited, MAP_TIMEOUT_MS);
      else fail();
    };
    let timer = window.setTimeout(waited, MAP_TIMEOUT_MS);
    const offline = () => {
      if (!done) fail();
    };
    window.addEventListener('offline', offline);
    let cancelled = false;
    loader()
      .then((library) => {
        const element = container.current;
        if (cancelled || failed.current || !element) return;
        const map = library.create({
          container: element,
          token,
          style: MAP_STYLE,
          colors: {
            zone: tokenColor(element, '--ui-info', '#1f5fbf'),
            route: tokenColor(element, '--ui-brand', '#561219'),
            noDelivery: tokenColor(element, '--ui-danger', '#b00020'),
          },
        });
        view.current = map;
        map.on('error', () => {
          if (!cancelled && !failed.current) fail();
        });
        map.on('load', () => {
          if (cancelled || failed.current) return;
          done = true;
          window.clearTimeout(timer);
          setStatus('ready');
        });
      })
      .catch(() => {
        if (!cancelled) fail();
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener('offline', offline);
      const current = view.current;
      view.current = undefined;
      try {
        current?.remove();
      } catch {
        // Already gone.
      }
    };
  }, [token, loader]);

  const stops = useMemo(() => {
    const order = new Map<string, number>();
    for (const id of route) if (!order.has(id)) order.set(id, order.size + 1);
    return order;
  }, [route]);
  const byStop = (a: MapPin, b: MapPin) =>
    (stops.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (stops.get(b.id) ?? Number.MAX_SAFE_INTEGER);
  const placed = pins.filter((pin) => pin.position !== null).sort(byStop);
  const unplaced = pins.filter((pin) => pin.position === null).sort(byStop);
  const shapes = useMemo(() => zoneShapes(zones), [zones]);
  const cutOuts = useMemo(() => noDeliveryShapes(noDeliveryAreas), [noDeliveryAreas]);

  // What is drawn follows the list. Markers are real buttons with names.
  const drawKey = JSON.stringify([shop, shapes, cutOuts, placed, [...stops]]);
  useEffect(() => {
    const map = view.current;
    if (status !== 'ready' || !map) return;
    map.setZones(shapes);
    map.setNoDelivery(cutOuts);
    const line: LngLat[] = [];
    for (const id of stops.keys()) {
      const position = pins.find((pin) => pin.id === id)?.position;
      if (position) line.push(lngLat(position));
    }
    map.setRoute(line);
    const removers: (() => void)[] = [];
    if (shop) {
      const mark = document.createElement('span');
      mark.className = 'pos-map-shop';
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', 'Shop');
      mark.textContent = 'Shop';
      const handle = map.addMarker(mark, lngLat(shop));
      removers.push(() => {
        handle.remove();
      });
    }
    markers.current.clear();
    for (const pin of placed) {
      if (!pin.position) continue;
      const stop = stops.get(pin.id);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `pos-map-pin pos-status-${pin.kind}`;
      button.setAttribute(
        'aria-label',
        ['Map pin ' + pin.label, stop ? `stop ${String(stop)}` : '', pin.address ?? '']
          .filter(Boolean)
          .join(', '),
      );
      button.setAttribute('aria-pressed', 'false');
      const number = document.createElement('span');
      number.textContent = stop ? String(stop) : '';
      button.appendChild(number);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        choose.current(pin.id);
      });
      markers.current.set(pin.id, button);
      const handle = map.addMarker(button, lngLat(pin.position));
      removers.push(() => {
        handle.remove();
      });
    }
    const points: LngLat[] = [
      ...(shop ? [lngLat(shop)] : []),
      ...shapes.flatMap((shape) => shape.ring),
      ...placed.flatMap((pin) => (pin.position ? [lngLat(pin.position)] : [])),
    ];
    map.fitTo(points);
    return () => {
      for (const remove of removers) remove();
      markers.current.clear();
    };
    // drawKey stands for shop, shapes, no-delivery shapes, placed pins and the route.
  }, [status, drawKey]);

  // Selection shows on the pin as well as the row.
  useEffect(() => {
    for (const [id, button] of markers.current) {
      const on = id === selected;
      button.setAttribute('aria-pressed', String(on));
      button.classList.toggle('is-selected', on);
    }
    if (selected === undefined) return;
    const row = Array.from(root.current?.querySelectorAll<HTMLElement>('.pos-map-row') ?? []).find(
      (element) => element.dataset['pin'] === selected,
    );
    if (typeof row?.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
  }, [selected, status, drawKey]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const rows = Array.from(root.current?.querySelectorAll<HTMLElement>('.pos-map-row') ?? []);
    const at = rows.indexOf(event.currentTarget);
    const go = (index: number) => {
      event.preventDefault();
      rows[index]?.focus();
    };
    if (event.key === 'ArrowDown') go(Math.min(rows.length - 1, at + 1));
    else if (event.key === 'ArrowUp') go(Math.max(0, at - 1));
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(rows.length - 1);
    else if (event.key === 'Enter') {
      // Handled here so Enter picks the row the same way everywhere.
      event.preventDefault();
      choose.current(id);
    }
  };
  const row = (pin: MapPin) => {
    const stop = stops.get(pin.id);
    return (
      <li key={pin.id}>
        <button
          type="button"
          className={`pos-map-row pos-status-${pin.kind}`}
          data-pin={pin.id}
          aria-pressed={pin.id === selected}
          onClick={() => {
            choose.current(pin.id);
          }}
          onKeyDown={(event) => {
            onKeyDown(event, pin.id);
          }}
        >
          {stop !== undefined && <span className="pos-map-row-stop">Stop {stop}</span>}
          <strong>{pin.label}</strong>
          {pin.order && <span>{pin.order}</span>}
          {pin.state && <span className="pos-map-row-state">{pin.state}</span>}
          {pin.address && <span className="pos-map-row-address">{pin.address}</span>}
        </button>
      </li>
    );
  };

  // The key belongs to the drawing: it shows only while a map with no-delivery shapes does.
  const keyed = status === 'ready' && cutOuts.length > 0;
  return (
    <section className={keyed ? 'pos-map has-key' : 'pos-map'} aria-label={label} ref={root}>
      {status === 'off' ? (
        <p className="pos-muted pos-map-off">{MAP_OFF_TEXT}</p>
      ) : token === undefined ? null : (
        <div className="pos-map-canvas" ref={container} />
      )}
      {keyed && (
        <ul className="pos-map-key" aria-label={`${label} key`}>
          <li className="pos-map-key-zone">Delivery area</li>
          <li className="pos-map-key-none">
            No delivery: {cutOuts.map((shape) => shape.name).join(', ')}
          </li>
        </ul>
      )}
      <ul className="pos-map-list" aria-label={`${label} list`}>
        {placed.map(row)}
      </ul>
      {unplaced.length > 0 && (
        <>
          <h3 className="pos-map-heading">Not on the map</h3>
          <ul className="pos-map-list" aria-label="Not on the map">
            {unplaced.map(row)}
          </ul>
        </>
      )}
    </section>
  );
}
