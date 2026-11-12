import type { Permission } from '@cassidys/contracts';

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
