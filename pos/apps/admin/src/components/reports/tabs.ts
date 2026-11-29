import { useCallback, useEffect, useState } from 'react';
import { isBusinessDate } from './dates';

export type ReportTabKey =
  'overview' | 'sales' | 'menu' | 'labor' | 'delivery' | 'kitchen' | 'loss' | 'customers' | 'money';

export interface ReportTabInfo {
  key: ReportTabKey;
  label: string;
  /** Needs the owner's pay-rate right (labor) or the customer-view right. */
  needs?: 'labor' | 'customers';
}

/** The report tabs, in the order they show. */
export const REPORT_TABS: readonly ReportTabInfo[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'sales', label: 'Sales' },
  { key: 'menu', label: 'Menu' },
  { key: 'labor', label: 'Labor', needs: 'labor' },
  { key: 'delivery', label: 'Delivery' },
  { key: 'kitchen', label: 'Kitchen' },
  { key: 'loss', label: 'Loss prevention' },
  { key: 'customers', label: 'Customers', needs: 'customers' },
  { key: 'money', label: 'Money & exports' },
];

/** The tabs this person may open. */
export function tabsFor(access: { labor: boolean; customers: boolean }): ReportTabInfo[] {
  return REPORT_TABS.filter((t) => t.needs === undefined || access[t.needs]);
}

/** What the address bar remembers: `?tab=sales&from=2026-11-23&to=2026-11-29`. */
export interface ReportsLocation {
  tab: string | undefined;
  from: string | undefined;
  to: string | undefined;
}

function readLocation(): ReportsLocation {
  const q = new URLSearchParams(window.location.search);
  const date = (name: string) => {
    const v = q.get(name);
    return v !== null && isBusinessDate(v) ? v : undefined;
  };
  return { tab: q.get('tab') ?? undefined, from: date('from'), to: date('to') };
}

/**
 * The tab and dates in the address bar. A tab or a quick range is a step in the browser's
 * history (Back returns to the one before); typing a date replaces the step. Nothing is
 * written until someone chooses, so a plain visit keeps a clean address.
 */
export function useReportsLocation(): [
  ReportsLocation,
  (next: ReportsLocation, mode?: 'push' | 'replace') => void,
] {
  const [location, setLocation] = useState(readLocation);
  useEffect(() => {
    const onPop = () => {
      setLocation(readLocation());
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
    };
  }, []);
  const go = useCallback((next: ReportsLocation, mode: 'push' | 'replace' = 'push') => {
    const q = new URLSearchParams(window.location.search);
    for (const [name, value] of [
      ['tab', next.tab],
      ['from', next.from],
      ['to', next.to],
    ] as const) {
      if (value === undefined || value === '') q.delete(name);
      else q.set(name, value);
    }
    const query = q.toString();
    const url = `${window.location.pathname}${query === '' ? '' : `?${query}`}${window.location.hash}`;
    if (mode === 'push') window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
    setLocation(next);
  }, []);
  return [location, go];
}
