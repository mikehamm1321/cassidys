import type { MapConfigResponse, MenuDocument } from '@cassidys/contracts';

export type Coordinates = NonNullable<MapConfigResponse['shop']>;
export type DeliveryZone = MenuDocument['delivery']['zones'][number];

/** Mapbox order: longitude first. */
export type LngLat = [number, number];

/** One delivery area as a closed ring, ready to draw. */
export interface ZoneShape {
  id: string;
  name: string;
  ring: LngLat[];
}

/**
 * The few things the screens need from a map library. The Mapbox adapter (mapbox.ts)
 * implements it; tests pass a fake, so jsdom never needs WebGL.
 */
export interface MapView {
  on(event: 'load' | 'error', listener: () => void): void;
  setZones(zones: ZoneShape[]): void;
  setRoute(line: LngLat[]): void;
  addMarker(element: HTMLElement, position: LngLat): { remove(): void };
  fitTo(points: LngLat[]): void;
  remove(): void;
}

export interface MapCreateOptions {
  container: HTMLElement;
  token: string;
  style: string;
  /** Colours read from the shop's own design tokens. */
  colors: { zone: string; route: string };
}

export interface MapLibrary {
  /** Throws when this device cannot draw a map (no WebGL). */
  create(options: MapCreateOptions): MapView;
}

export type MapLoader = () => Promise<MapLibrary>;

/** One row in the list and, when it has a position, one marker on the map. */
export interface MapPin {
  id: string;
  /** What staff call it: "#101", "Delivery address". */
  label: string;
  position: Coordinates | null;
  /** Colour class suffix: `pos-status-<kind>`, the classes the boards already use. */
  kind: string;
  /** The same state in words, so colour is never the only signal. */
  state?: string | undefined;
  /** The order number, when the label is something else. */
  order?: string | undefined;
  /** One address line. */
  address?: string | undefined;
}
