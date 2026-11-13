import { useEffect, useRef, useState } from 'react';
import { loadMapbox, MAP_STYLE } from './mapbox';
import type { AreaMapLoader, AreaMapView, DrawnShape, LngLat } from './types';
import './area-map.css';

export const MAP_OFF_TEXT =
  'Map not available. The shapes can still be read and changed as lists of corners below.';
/** Nothing drawn by then: show the lists only. */
export const MAP_TIMEOUT_MS = 8000;

export interface AreaMapProps {
  /** The hub's public map token; `null` is "no map", `undefined` is "still asking". */
  token: string | null | undefined;
  shop: { latitude: number; longitude: number } | null;
  shapes: readonly DrawnShape[];
  /** The shape being changed: its corners get handles on the map. */
  editing?: { name: string; points: readonly LngLat[]; adding: boolean } | undefined;
  selectedCorner?: number | undefined;
  /** Changes whenever the handles must be put back where the draft says (a refused move). */
  redraw?: number | undefined;
  /** A tap on the map while corners are being added. */
  onTap: (at: LngLat) => void;
  onMoveCorner: (index: number, to: LngLat) => void;
  onSelectCorner: (index: number) => void;
  /** A new corner after corner `index`, at the middle of that side. */
  onInsertCorner: (index: number, at: LngLat) => void;
  /** Told once whether the map can be used, so the section offers map actions only then. */
  onReady?: ((ready: boolean) => void) | undefined;
  /** Mapbox GL JS by default; tests pass a fake. */
  loader?: AreaMapLoader | undefined;
}

type Status = 'idle' | 'loading' | 'ready' | 'off';

const tokenColor = (element: Element, name: string, fallback: string) =>
  getComputedStyle(element).getPropertyValue(name).trim() || fallback;

/**
 * The map the owner draws the delivery area on (ADR-0017). The lists of corners in the
 * section are the truth and the map a way to change them: if it cannot draw for any reason
 * (no token, no library, no WebGL, offline, a style or tile error, or nothing after 8
 * seconds) one line takes its place and the lists stay. It never retries and never blocks.
 */
export function AreaMap({
  token,
  shop,
  shapes,
  editing,
  selectedCorner,
  redraw = 0,
  onTap,
  onMoveCorner,
  onSelectCorner,
  onInsertCorner,
  onReady,
  loader = loadMapbox,
}: AreaMapProps) {
  const [status, setStatus] = useState<Status>('idle');
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<AreaMapView | undefined>(undefined);
  const failed = useRef(false);
  const fitted = useRef(false);
  // The map's listeners are registered once; they always call the latest handlers.
  const handlers = useRef({ onTap, onMoveCorner, onSelectCorner, onInsertCorner, onReady });
  handlers.current = { onTap, onMoveCorner, onSelectCorner, onInsertCorner, onReady };
  const adding = useRef(false);
  adding.current = editing?.adding === true;

  // Start once, when the token is known. A failure is final for this visit to the section.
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
      handlers.current.onReady?.(false);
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
            delivery: tokenColor(element, '--focus', '#1f5fbf'),
            noDelivery: tokenColor(element, '--error', '#b00020'),
            outline: tokenColor(element, '--muted', '#6b645c'),
          },
        });
        view.current = map;
        map.on('error', () => {
          if (!cancelled && !failed.current) fail();
        });
        map.onTap((at) => {
          if (adding.current) handlers.current.onTap(at);
        });
        map.on('load', () => {
          if (cancelled || failed.current) return;
          done = true;
          window.clearTimeout(timer);
          setStatus('ready');
          handlers.current.onReady?.(true);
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

  // The shapes follow the draft.
  const shapesKey = JSON.stringify(shapes);
  useEffect(() => {
    const map = view.current;
    if (status !== 'ready' || !map) return;
    map.setShapes([...shapes]);
    if (fitted.current) return;
    const points: LngLat[] = [
      ...(shop ? [[shop.longitude, shop.latitude] as LngLat] : []),
      ...shapes.flatMap((shape) => shape.line),
    ];
    if (points.length === 0) return;
    // Once: afterwards the owner's own zoom and position are left alone.
    fitted.current = true;
    map.fitTo(points);
    // shapesKey stands for the shapes.
  }, [status, shapesKey, shop]);

  // The shop, and handles for the shape being changed. Handles are real buttons with names.
  const handlesKey = JSON.stringify([shop, editing, selectedCorner, redraw]);
  useEffect(() => {
    const map = view.current;
    if (status !== 'ready' || !map) return;
    const removers: (() => void)[] = [];
    const add = (element: HTMLElement, at: LngLat, onMoved?: (to: LngLat) => void) => {
      const handle = map.addMarker(element, at, onMoved);
      removers.push(() => {
        handle.remove();
      });
    };
    if (shop) {
      const mark = document.createElement('span');
      mark.className = 'area-shop';
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', 'Shop');
      mark.textContent = 'Shop';
      add(mark, [shop.longitude, shop.latitude]);
    }
    if (editing) {
      const { points, name } = editing;
      for (const [index, point] of points.entries()) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `area-corner${index === selectedCorner ? ' is-selected' : ''}`;
        button.setAttribute('aria-label', `Corner ${String(index + 1)} of ${name}`);
        button.setAttribute('aria-pressed', String(index === selectedCorner));
        button.textContent = String(index + 1);
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          handlers.current.onSelectCorner(index);
        });
        add(button, [point[0], point[1]], (to) => {
          handlers.current.onMoveCorner(index, to);
        });
      }
      // Between two corners: a small "+" that puts a new corner in the middle of that side.
      if (!editing.adding && points.length >= 3)
        for (const [index, point] of points.entries()) {
          const next = points[(index + 1) % points.length];
          if (!next) continue;
          const middle: LngLat = [(point[0] + next[0]) / 2, (point[1] + next[1]) / 2];
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'area-middle';
          button.setAttribute(
            'aria-label',
            `Add a corner between corner ${String(index + 1)} and corner ${String(((index + 1) % points.length) + 1)}`,
          );
          button.textContent = '+';
          button.addEventListener('click', (event) => {
            event.stopPropagation();
            handlers.current.onInsertCorner(index, middle);
          });
          add(button, middle);
        }
    }
    return () => {
      for (const remove of removers) remove();
    };
    // handlesKey stands for the shop, the shape being changed and the selected corner.
  }, [status, handlesKey]);

  if (status === 'off')
    return (
      <p className="banner banner-info area-map-off" role="note">
        {MAP_OFF_TEXT}
      </p>
    );
  if (token === undefined) return null;
  return (
    <div
      className={`area-map${editing?.adding === true ? ' is-adding' : ''}`}
      ref={container}
      role="application"
      aria-label="Delivery area map"
    />
  );
}
