import type { LngLat, MapLibrary, MapLoader, MapView, ZoneShape } from './types';

export const MAP_STYLE = 'mapbox://styles/mapbox/streets-v12';
const ZONES = 'cassidys-zones';
const NO_DELIVERY = 'cassidys-no-delivery';
const ROUTE = 'cassidys-route';

const zoneData = (zones: ZoneShape[]) => ({
  type: 'FeatureCollection' as const,
  features: zones.map((zone) => ({
    type: 'Feature' as const,
    properties: { id: zone.id, name: zone.name },
    geometry: { type: 'Polygon' as const, coordinates: [zone.ring] },
  })),
});
const routeData = (line: LngLat[]) => ({
  type: 'FeatureCollection' as const,
  features:
    line.length < 2
      ? []
      : [
          {
            type: 'Feature' as const,
            properties: {},
            geometry: { type: 'LineString' as const, coordinates: line },
          },
        ],
});

/**
 * Mapbox GL JS behind the small MapView interface. The library is a dynamic import, so the
 * big bundle loads only when a screen draws a map, and never in the first page load.
 */
export const loadMapbox: MapLoader = async (): Promise<MapLibrary> => {
  const [module] = await Promise.all([import('mapbox-gl'), import('mapbox-gl/dist/mapbox-gl.css')]);
  const mapboxgl = module.default;
  return {
    create({ container, token, style, colors }): MapView {
      if (typeof mapboxgl.supported === 'function' && !mapboxgl.supported())
        throw new Error('This device cannot draw maps.');
      const map = new mapboxgl.Map({
        container,
        style,
        accessToken: token,
        center: [-98.5, 39.8],
        zoom: 3,
        // Attribution stays on (Mapbox's terms). Tilting and turning only confuse a quick look.
        attributionControl: true,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
      });
      // With a listener registered, Mapbox does not print errors (which hold request URLs,
      // and so the token) to the console. The panel adds its own listener as well.
      map.on('error', () => undefined);
      map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');
      let loaded = false;
      let zones: ZoneShape[] = [];
      let noDelivery: ZoneShape[] = [];
      let route: LngLat[] = [];
      const draw = () => {
        if (!loaded) return;
        const zoneSource = map.getSource(ZONES);
        const noDeliverySource = map.getSource(NO_DELIVERY);
        const routeSource = map.getSource(ROUTE);
        if (zoneSource?.type === 'geojson') zoneSource.setData(zoneData(zones));
        if (noDeliverySource?.type === 'geojson') noDeliverySource.setData(zoneData(noDelivery));
        if (routeSource?.type === 'geojson') routeSource.setData(routeData(route));
      };
      map.on('load', () => {
        map.addSource(ZONES, { type: 'geojson', data: zoneData(zones) });
        map.addLayer({
          id: `${ZONES}-fill`,
          type: 'fill',
          source: ZONES,
          paint: { 'fill-color': colors.zone, 'fill-opacity': 0.08 },
        });
        map.addLayer({
          id: `${ZONES}-line`,
          type: 'line',
          source: ZONES,
          paint: { 'line-color': colors.zone, 'line-width': 2 },
        });
        // ADR-0017: where the shop does not deliver, over the zones and under the route.
        // The back office's look (the error red, a stronger fill) plus a dashed edge, so
        // the two kinds differ by more than colour.
        map.addSource(NO_DELIVERY, { type: 'geojson', data: zoneData(noDelivery) });
        map.addLayer({
          id: `${NO_DELIVERY}-fill`,
          type: 'fill',
          source: NO_DELIVERY,
          paint: { 'fill-color': colors.noDelivery, 'fill-opacity': 0.3 },
        });
        map.addLayer({
          id: `${NO_DELIVERY}-line`,
          type: 'line',
          source: NO_DELIVERY,
          paint: { 'line-color': colors.noDelivery, 'line-width': 2, 'line-dasharray': [2, 2] },
        });
        map.addSource(ROUTE, { type: 'geojson', data: routeData(route) });
        map.addLayer({
          id: `${ROUTE}-line`,
          type: 'line',
          source: ROUTE,
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': colors.route, 'line-width': 4 },
        });
        loaded = true;
      });
      return {
        on(event, listener) {
          map.on(event, () => {
            listener();
          });
        },
        setZones(next) {
          zones = next;
          draw();
        },
        setNoDelivery(next) {
          noDelivery = next;
          draw();
        },
        setRoute(next) {
          route = next;
          draw();
        },
        addMarker(element, position) {
          const marker = new mapboxgl.Marker({ element }).setLngLat(position).addTo(map);
          return {
            remove() {
              marker.remove();
            },
          };
        },
        fitTo(points) {
          const first = points[0];
          if (!first) return;
          if (points.length === 1) {
            map.jumpTo({ center: first, zoom: 14 });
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
