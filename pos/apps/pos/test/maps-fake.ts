import { vi } from 'vitest';
import type {
  LngLat,
  MapCreateOptions,
  MapLibrary,
  MapLoader,
  MapView,
  ZoneShape,
} from '../src/maps/types';

/** A synthetic public token in the shape the contract accepts. */
export const FAKE_TOKEN = 'pk.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN.abcdefghijklmnopqrstuv'; // secret-scan: allow synthetic test token

/** A map that draws nothing: it records what the panel handed it, for jsdom (no WebGL). */
export class FakeMapView implements MapView {
  readonly listeners: Record<'load' | 'error', (() => void)[]> = { load: [], error: [] };
  zones: ZoneShape[] = [];
  /** The no-delivery shapes, handed over as their own kind (ADR-0017). */
  noDelivery: ZoneShape[] = [];
  route: LngLat[] = [];
  readonly markers: { element: HTMLElement; position: LngLat }[] = [];
  readonly fits: LngLat[][] = [];
  removed = false;
  constructor(readonly options: MapCreateOptions) {}
  on(event: 'load' | 'error', listener: () => void) {
    this.listeners[event].push(listener);
  }
  emit(event: 'load' | 'error') {
    for (const listener of this.listeners[event]) listener();
  }
  setZones(zones: ZoneShape[]) {
    this.zones = zones;
  }
  setNoDelivery(shapes: ZoneShape[]) {
    this.noDelivery = shapes;
  }
  setRoute(line: LngLat[]) {
    this.route = line;
  }
  addMarker(element: HTMLElement, position: LngLat) {
    const entry = { element, position };
    this.markers.push(entry);
    // Real markers live inside the map's own element; so do these, as real buttons.
    this.options.container.appendChild(element);
    return {
      remove: () => {
        element.remove();
        const i = this.markers.indexOf(entry);
        if (i >= 0) this.markers.splice(i, 1);
      },
    };
  }
  fitTo(points: LngLat[]) {
    this.fits.push(points);
  }
  remove() {
    this.removed = true;
  }
}

export function fakeMap(options: { createThrows?: boolean; loadAutomatically?: boolean } = {}) {
  const views: FakeMapView[] = [];
  const create = vi.fn((opts: MapCreateOptions): MapView => {
    if (options.createThrows) throw new Error('This device cannot draw maps.');
    const view = new FakeMapView(opts);
    views.push(view);
    if (options.loadAutomatically)
      queueMicrotask(() => {
        view.emit('load');
      });
    return view;
  });
  const library: MapLibrary = { create };
  const loader = vi.fn<MapLoader>(() => Promise.resolve(library));
  return {
    loader,
    create,
    views,
    get view() {
      const view = views[views.length - 1];
      if (!view) throw new Error('No map was created');
      return view;
    },
  };
}
