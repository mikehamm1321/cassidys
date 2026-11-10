import { URL } from 'node:url';

/** @param {Record<string, string | undefined>} env @param {string[]} args */
export function assertLocalDev(env, args) {
  if (args.length !== 1 || args[0] !== '--dev' || env.NODE_ENV !== 'development')
    throw new Error('Live smoke requires --dev and NODE_ENV=development');
  const db = new URL(env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) || db.pathname !== '/cassidys_dev')
    throw new Error('Live smoke permits only the local cassidys_dev database');
  if (
    !['localhost', '127.0.0.1', '::1'].includes(env.HOST ?? '127.0.0.1') ||
    (env.PORT ?? '4000') !== '4000'
  )
    throw new Error('Live smoke requires the local hub on port4000');
}
/** @param {string} input */
export function allowedBrowserUrl(input) {
  const url = new URL(input);
  return (
    ['http:', 'ws:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    ['4000', '5173'].includes(url.port) &&
    !url.username &&
    !url.password
  );
}
/** Mobile scenario adds only the dedicated local driver origin. @param {string} input */
export function allowedDriverBrowserUrl(input) {
  if (allowedBrowserUrl(input)) return true;
  const url = new URL(input);
  return (
    ['http:', 'ws:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.port === '5177' &&
    !url.username &&
    !url.password
  );
}
/** Back-office checks reach only the local admin and hub. @param {string} input */
export function allowedAdminBrowserUrl(input) {
  const url = new URL(input);
  return (
    ['http:', 'ws:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    ['4000', '5174'].includes(url.port) &&
    !url.username &&
    !url.password
  );
}
/**
 * @param {string | undefined} slug
 * @param {{synthetic?: boolean, slug?: string, locationId?: string}} manifest
 * @param {{location?: {id?: string}}} health
 */
export function assertDispatchLocation(slug, manifest, health) {
  if (
    manifest.synthetic !== true ||
    !manifest.slug?.startsWith('dev-dispatch-') ||
    slug !== manifest.slug ||
    !manifest.locationId ||
    health.location?.id !== manifest.locationId
  )
    throw new Error(
      'Dispatch smoke requires the synthetic manifest, LOCATION_ID and serving hub to match',
    );
}
