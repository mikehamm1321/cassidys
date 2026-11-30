import { StrictMode } from 'react';
import { render, type RenderResult } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReportsTab } from '../src/components/ReportsTab';

/** A Sunday noon in the shop's zone: 2026-11-29 (the business day is 2026-11-29). */
export const SUNDAY = () => new Date('2026-11-29T20:00:00Z');

/** The Reports view on its own (no side menu), with a fixed clock and the right it is given. */
export function renderReports(
  options: {
    now?: () => Date;
    labor?: boolean;
    customers?: boolean;
    strict?: boolean;
  } = {},
): RenderResult {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = (
    <QueryClientProvider client={client}>
      <ReportsTab
        now={options.now ?? SUNDAY}
        showLabor={options.labor ?? false}
        showCustomers={options.customers ?? false}
      />
    </QueryClientProvider>
  );
  return render(options.strict === true ? <StrictMode>{view}</StrictMode> : view);
}

/** Put the tab and dates in the address bar, as a bookmark would. */
export function setAddress(query: string): void {
  window.history.replaceState(null, '', query === '' ? '/' : `/?${query}`);
}
