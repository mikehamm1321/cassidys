import { render, screen, within, type RenderResult } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from '../src/components/App';

export function renderApp(): RenderResult {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

/** The back office's side menu: plain navigation, one button per view. */
export const NAV = { name: 'Back office' } as const;

/** A view's button in the side menu, once the menu is there. */
export async function navItem(name: string): Promise<HTMLElement> {
  return within(await screen.findByRole('navigation', NAV)).findByRole('button', { name });
}

export function getNavItem(name: string): HTMLElement {
  return within(screen.getByRole('navigation', NAV)).getByRole('button', { name });
}

/** Null when the view is not offered (or nobody is signed in). */
export function queryNavItem(name: string): HTMLElement | null {
  const nav = screen.queryByRole('navigation', NAV);
  return nav === null ? null : within(nav).queryByRole('button', { name });
}
