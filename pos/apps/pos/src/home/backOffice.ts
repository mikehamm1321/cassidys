import { pairingLinkHash, type Permission } from '@cassidys/contracts';
import { createPairingCode } from '../api/auth';
import { staffToken } from '../api/session';

export interface BackOfficeLink {
  id: 'menu' | 'reports' | 'settings';
  label: string;
  detail: string;
  href: string;
}

/**
 * Where the back office (apps/admin) is: beside the POS in a build (`/admin/`), its own dev
 * server in development (`VITE_ADMIN_URL`, default http://localhost:5174).
 */
export function adminBaseUrl(): string {
  if (!import.meta.env.DEV) return '/admin/';
  const configured = import.meta.env['VITE_ADMIN_URL'] as string | undefined;
  return configured !== undefined && configured !== '' ? configured : 'http://localhost:5174';
}

/**
 * The back office tiles a person may open, by the permission each admin tab needs (read from
 * apps/admin App.tsx `tabsFor`; the hub enforces the same on every call). The hash names the
 * tab for when the back office learns to open on one; today it opens on Reports for anyone
 * who may see them, else on the menu editor.
 */
export function backOfficeLinks(
  permissions: readonly string[],
  base: string = adminBaseUrl(),
): BackOfficeLink[] {
  const can = (p: Permission) => permissions.includes(p);
  const root = base.endsWith('/') ? base : `${base}/`;
  const links: BackOfficeLink[] = [];
  // Saving the menu needs MENU_EDIT (apps/api admin-menu routes).
  if (can('MENU_EDIT'))
    links.push({
      id: 'menu',
      label: 'Master files',
      detail: 'Menu and prices',
      href: `${root}#editor`,
    });
  if (can('REPORTS_VIEW'))
    links.push({
      id: 'reports',
      label: 'Reports',
      detail: 'Sales and the day',
      href: `${root}#reports`,
    });
  if (can('DELIVERY_RUN_MANAGE') || can('TIME_MANAGE') || can('CUSTOMER_PRIVACY'))
    links.push({
      id: 'settings',
      label: 'Settings',
      detail: 'Shop settings',
      href: `${root}#settings`,
    });
  return links;
}

/** Where the back office keeps its device token (apps/admin api/session.ts). */
const ADMIN_DEVICE_KEY = 'cassidys.admin.deviceToken';

/**
 * Whether the back office in this browser is already paired. Only knowable when the hub
 * serves both apps from one address; on separate dev servers it counts as paired, so no
 * pairing code is made for a page that could not be checked.
 */
export function adminPaired(): boolean {
  if (import.meta.env.DEV) return true;
  try {
    return localStorage.getItem(ADMIN_DEVICE_KEY) !== null;
  } catch {
    return true;
  }
}

/**
 * The address to open for a back office link. When the back office in this browser is not
 * paired and the person may pair devices, a fresh one-time code rides after the #, so the
 * back office pairs by itself and shows its sign-in. Any failure opens the plain address.
 */
export async function backOfficeAddress(
  href: string,
  options: {
    permissions: readonly string[];
    paired?: boolean | undefined;
    mint?: (() => Promise<string>) | undefined;
  },
): Promise<string> {
  const { permissions, paired = adminPaired(), mint = createPairingCode } = options;
  if (paired || !permissions.includes('DEVICE_REGISTER')) return href;
  try {
    const code = await mint();
    const at = href.indexOf('#');
    return at === -1
      ? href + pairingLinkHash(code)
      : href.slice(0, at) + pairingLinkHash(code, href.slice(at));
  } catch {
    return href;
  }
}

/** Where the back office keeps its sign-in for the tab (apps/admin api/session.ts). */
const ADMIN_STAFF_KEY = 'cassidys.admin.staffToken';

/**
 * One PIN for the POS and the back office: before the back office opens in this tab, the
 * POS's own sign-in is left where the back office looks for one. It is the same sign-in
 * (the hub's session for this person on this terminal), so signing out of either ends
 * both, and the hub's idle timeout still applies. Only for a back office at this same
 * address: another address cannot read this tab's storage, and is handed nothing.
 */
export function carrySignIn(
  address: string,
  token: string | undefined = staffToken(),
  storage: Pick<Storage, 'setItem'> | undefined = typeof sessionStorage === 'undefined'
    ? undefined
    : sessionStorage,
): void {
  if (token === undefined || storage === undefined) return;
  try {
    if (new URL(address, window.location.href).origin !== window.location.origin) return;
    storage.setItem(ADMIN_STAFF_KEY, token);
  } catch {
    // Storage refused, or an address that does not parse: the back office asks for the PIN.
  }
}
