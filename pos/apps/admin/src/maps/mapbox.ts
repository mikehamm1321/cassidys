import type { AreaMapLibrary, AreaMapLoader, AreaMapView, DrawnShape, LngLat } from './types';

export const MAP_STYLE = 'mapbox://styles/mapbox/streets-v12';
const SHAPES = 'cassidys-area';

const shapeData = (
  shapes: DrawnShape[],
  colors: { delivery: string; noDelivery: string; outline: string },
) => ({
  type: 'FeatureCollection' as const,
  features: shapes
    .filter((shape) => shape.line.length >= 2)
    .map((shape) => {
      const closed = shape.line.length >= 4;
      const properties = {
        key: shape.key,
        kind: shape.kind,
        color:
          shape.kind === 'DELIVERY'
            ? colors.delivery
            : shape.kind === 'NO_DELIVERY'
              ? colors.noDelivery
              : colors.outline,
        width: shape.selected ? 4 : 2,
        fill:
          shape.kind === 'OUTLINE' || !closed
            ? 0
            : (shape.kind === 'NO_DELIVERY' ? 0.3 : 0.1) * (shape.active ? 1 : 0.4),
        opacity: shape.active ? 1 : 0.5,
      };
      return closed
        ? {
            type: 'Feature' as const,
            properties,
            geometry: { type: 'Polygon' as const, coordinates: [shape.line] },
          }
        : {
            type: 'Feature' as const,
            properties,
            geometry: { type: 'LineString' as const, coordinates: shape.line },
          };
    }),
});

/**
 * Mapbox GL JS behind the small AreaMapView interface (ADR-0016, ADR-0017). The library is a
 * dynamic import: it loads only when the Delivery section draws its map, never with the
 * back office's first page.
 */
export const loadMapbox: AreaMapLoader = async (): Promise<AreaMapLibrary> => {
  const [module] = await Promise.all([import('mapbox-gl'), import('mapbox-gl/dist/mapbox-gl.css')]);
  const mapboxgl = module.default;
  return {
    create({ container, token, style, colors }): AreaMapView {
      if (typeof mapboxgl.supported === 'function' && !mapboxgl.supported())
        throw new Error('This device cannot draw maps.');
      const map = new mapboxgl.Map({
        container,
        style,
        accessToken: token,
        center: [-98.5, 39.8],
        zoom: 3,
        // Attribution stays on (Mapbox's terms). Tilting and turning only get in the way.
        attributionControl: true,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        // A double tap would place two corners and zoom at once.
        doubleClickZoom: false,
      });
      // With a listener registered, Mapbox does not print errors (which hold request URLs,
      // and so the token) to the console. The panel adds its own listener as well.
      map.on('error', () => undefined);
      map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');
      let loaded = false;
      let shapes: DrawnShape[] = [];
      const draw = () => {
        if (!loaded) return;
        const source = map.getSource(SHAPES);
        if (source?.type === 'geojson') source.setData(shapeData(shapes, colors));
      };
      map.on('load', () => {
        map.addSource(SHAPES, { type: 'geojson', data: shapeData(shapes, colors) });
        map.addLayer({
          id: `${SHAPES}-fill`,
          type: 'fill',
          source: SHAPES,
          filter: ['==', ['geometry-type'], 'Polygon'],
          paint: { 'fill-color': ['get', 'color'], 'fill-opacity': ['get', 'fill'] },
        });
        map.addLayer({
          id: `${SHAPES}-line`,
          type: 'line',
          source: SHAPES,
          filter: ['!=', ['get', 'kind'], 'OUTLINE'],
          paint: {
            'line-color': ['get', 'color'],
            'line-width': ['get', 'width'],
            'line-opacity': ['get', 'opacity'],
          },
        });
        map.addLayer({
          id: `${SHAPES}-outline`,
          type: 'line',
          source: SHAPES,
          filter: ['==', ['get', 'kind'], 'OUTLINE'],
          paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-dasharray': [2, 2] },
        });
        loaded = true;
      });
      return {
        on(event, listener) {
          map.on(event, () => {
            listener();
          });
        },
        onTap(listener) {
          map.on('click', (event) => {
            listener([event.lngLat.lng, event.lngLat.lat]);
          });
        },
        setShapes(next) {
          shapes = next;
          draw();
        },
        addMarker(element, position, onMoved) {
          const marker = new mapboxgl.Marker({ element, draggable: onMoved !== undefined })
            .setLngLat(position)
            .addTo(map);
          if (onMoved)
            marker.on('dragend', () => {
              const at = marker.getLngLat();
              onMoved([at.lng, at.lat]);
            });
          return {
            remove() {
              marker.remove();
            },
          };
        },
        fitTo(points: LngLat[]) {
          const first = points[0];
          if (!first) return;
          if (points.length === 1) {
            map.jumpTo({ center: first, zoom: 13 });
            return;
          }
          const bounds = new mapboxgl.LngLatBounds(first, first);
          for (const point of points) bounds.extend(point);
          map.fitBounds(bounds, { padding: 48, maxZoom: 16, duration: 0 });
        },
        remove() {
          map.remove();
        },
      };
    },
  };
};
