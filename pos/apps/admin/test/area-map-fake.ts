import { vi } from 'vitest';
import type {
  AreaMapCreateOptions,
  AreaMapLibrary,
  AreaMapLoader,
  AreaMapView,
  DrawnShape,
  LngLat,
} from '../src/maps/types';

/** A synthetic public token in the shape the contract accepts. */
export const FAKE_TOKEN = 'pk.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN.abcdefghijklmnopqrstuv'; // secret-scan: allow synthetic test token

interface FakeMarker {
  element: HTMLElement;
  position: LngLat;
  onMoved: ((to: LngLat) => void) | undefined;
}

/** A map that draws nothing: it records what the editor handed it, for jsdom (no WebGL). */
export class FakeAreaMapView implements AreaMapView {
  readonly listeners: Record<'load' | 'error', (() => void)[]> = { load: [], error: [] };
  readonly taps: ((at: LngLat) => void)[] = [];
  shapes: DrawnShape[] = [];
  readonly markers: FakeMarker[] = [];
  readonly fits: LngLat[][] = [];
  removed = false;
  constructor(readonly options: AreaMapCreateOptions) {}
  on(event: 'load' | 'error', listener: () => void) {
    this.listeners[event].push(listener);
  }
  emit(event: 'load' | 'error') {
    for (const listener of this.listeners[event]) listener();
  }
  onTap(listener: (at: LngLat) => void) {
    this.taps.push(listener);
  }
  /** A tap on the map itself. */
  tap(at: LngLat) {
    for (const listener of this.taps) listener(at);
  }
  setShapes(shapes: DrawnShape[]) {
    this.shapes = shapes;
  }
  addMarker(element: HTMLElement, position: LngLat, onMoved?: (to: LngLat) => void) {
    const entry: FakeMarker = { element, position, onMoved };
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
  /** Drag the marker with this accessible name and drop it at `to`. */
  drag(name: string, to: LngLat) {
    const marker = this.markers.find((m) => m.element.getAttribute('aria-label') === name);
    if (!marker?.onMoved) throw new Error(`No draggable marker named ${name}`);
    marker.position = to;
    marker.onMoved(to);
  }
  marker(name: string): FakeMarker {
    const marker = this.markers.find((m) => m.element.getAttribute('aria-label') === name);
    if (!marker) throw new Error(`No marker named ${name}`);
    return marker;
  }
  fitTo(points: LngLat[]) {
    this.fits.push(points);
  }
  remove() {
    this.removed = true;
  }
}

export function fakeAreaMap(options: { createThrows?: boolean; loadFails?: boolean } = {}) {
  const views: FakeAreaMapView[] = [];
  const create = vi.fn((opts: AreaMapCreateOptions): AreaMapView => {
    if (options.createThrows) throw new Error('This device cannot draw maps.');
    const view = new FakeAreaMapView(opts);
    views.push(view);
    return view;
  });
  const library: AreaMapLibrary = { create };
  const loader = vi.fn<AreaMapLoader>(() =>
    options.loadFails ? Promise.reject(new Error('no library')) : Promise.resolve(library),
  );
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
