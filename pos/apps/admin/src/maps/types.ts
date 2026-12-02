/** Mapbox order: longitude first. */
export type LngLat = [number, number];

/** One thing to draw: a closed ring (4 or more points), or the first corners of a new shape. */
export interface DrawnShape {
  key: string;
  /** OUTLINE is the circle in use, shown dashed as a starting point. */
  kind: 'DELIVERY' | 'NO_DELIVERY' | 'OUTLINE';
  selected: boolean;
  /** Switched off in the draft: drawn fainter. */
  active: boolean;
  line: LngLat[];
}

/**
 * The few things the delivery area editor needs from a map library. The Mapbox adapter
 * (mapbox.ts) implements it; tests pass a fake, so jsdom never needs WebGL.
 */
export interface AreaMapView {
  on(event: 'load' | 'error', listener: () => void): void;
  /** A tap or click on the map itself (not on a marker). */
  onTap(listener: (at: LngLat) => void): void;
  setShapes(shapes: DrawnShape[]): void;
  /** `onMoved` makes the marker draggable and reports where it was dropped. */
  addMarker(
    element: HTMLElement,
    position: LngLat,
    onMoved?: (to: LngLat) => void,
  ): { remove(): void };
  fitTo(points: LngLat[]): void;
  remove(): void;
}

export interface AreaMapCreateOptions {
  container: HTMLElement;
  token: string;
  style: string;
  /** Colours read from the back office's own design tokens. */
  colors: { delivery: string; noDelivery: string; outline: string };
}

export interface AreaMapLibrary {
  /** Throws when this device cannot draw a map (no WebGL). */
  create(options: AreaMapCreateOptions): AreaMapView;
}

export type AreaMapLoader = () => Promise<AreaMapLibrary>;
