import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SupportTab } from '../src/components/SupportTab';
// The tab's code as text (Vite's ?raw), for the guard at the end.
import supportTabSource from '../src/components/SupportTab.tsx?raw';
import incidentPanelSource from '../src/components/SupportIncidentPanel.tsx?raw';
import supportModelSource from '../src/model/support.ts?raw';
import { FakeHub } from './fake-hub';
import {
  HOSTILE,
  HOSTILE_LINE,
  HOSTILE_LINES,
  hostile,
  hostileDetail,
  list,
  NOW,
} from './support-fixtures';

/**
 * THREAT_MODEL T-24: text a terminal sent (an error's message, its stacks, a device name, a
 * manager's name and note) is shown on the Support tab as plain characters. Nothing in it
 * becomes an element, a link or a script.
 */

const LIST = '/v1/support/incidents';
const pwned = () => (window as { __pwned?: unknown }).__pwned;

let hub: FakeHub;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  delete (window as { __pwned?: unknown }).__pwned;
  hub = new FakeHub()
    .on('GET', LIST, { status: 200, body: list([hostile]) })
    .on('GET', `${LIST}/${hostile.id}`, { status: 200, body: hostileDetail });
  hub.install();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = render(
    <QueryClientProvider client={client}>
      <SupportTab />
    </QueryClientProvider>,
  );
  const tab = view.container.querySelector('section.support');
  if (!(tab instanceof HTMLElement)) throw new Error('the Support tab did not render');
  return tab;
}

/** No element the hostile text could have become, anywhere inside the Support tab. */
function expectNoMarkupFromText(tab: HTMLElement) {
  expect(tab.querySelectorAll('script, img, a, iframe, object, embed').length).toBe(0);
  expect(tab.querySelectorAll('[href], [src], [srcdoc], [onerror], [onclick]').length).toBe(0);
  expect(pwned()).toBeUndefined();
}

describe('Support tab: text a terminal sent is shown as plain text (T-24)', () => {
  it('in the list row: the title, the hint, the screens and who saw it', async () => {
    const tab = renderTab();
    const button = await screen.findByRole('button', { name: /window\.__pwned/ });
    expect(button.querySelector('.support-row-title')?.textContent).toBe(HOSTILE_LINE);
    // The hint is the first 89 characters of the detail and an ellipsis (ROW_HINT_MAX 90).
    expect(button.querySelector('.support-row-hint')?.textContent).toBe(
      `${HOSTILE_LINE.slice(0, 89).trimEnd()}…`,
    );
    expect(button.querySelector('.support-row-meta')?.textContent).toContain(
      `on ${HOSTILE.script} and 3 others`,
    );
    expect(button.querySelector('.support-status')?.textContent).toBe(`Seen by ${HOSTILE_LINE}`);
    expectNoMarkupFromText(tab);
  });

  it('in the detail, the history and "For the developer"', async () => {
    const tab = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /window\.__pwned/ }));
    const region = await screen.findByRole('region', { name: `Details: ${HOSTILE_LINE}` });
    expect(region.querySelector('.support-detail-text')?.textContent).toBe(HOSTILE_LINE);
    const where = within(region).getByText('Where').parentElement?.querySelector('dd');
    expect(where?.textContent).toBe(Object.values(HOSTILE).join(', '));

    const history = await within(region).findByRole('list', { name: 'What happened' });
    expect(
      within(history)
        .getAllByRole('listitem')
        .map((li) => li.querySelector('span')?.textContent),
    ).toEqual([
      `${HOSTILE_LINE} marked it as seen: '${HOSTILE_LINE}'`,
      `First seen on ${HOSTILE.img}`,
    ]);
    expectNoMarkupFromText(tab);

    const summary = within(region).getByText('For the developer');
    fireEvent.click(summary);
    expect(summary.closest('details')?.open).toBe(true);
    const stack = within(region).getByLabelText('Stack');
    expect(stack.tagName).toBe('PRE');
    expect(stack.textContent).toBe(`${HOSTILE_LINES}\n\nComponent stack:\n${HOSTILE_LINES}`);
    expectNoMarkupFromText(tab);

    // Every planted string is on the page as its exact characters.
    for (const text of Object.values(HOSTILE)) {
      expect(tab.textContent).toContain(text);
    }
  });
});

describe('Support tab: no way to turn incident text into markup (source guard, T-24)', () => {
  const files: [string, string][] = [
    ['SupportTab.tsx', supportTabSource],
    ['SupportIncidentPanel.tsx', incidentPanelSource],
    ['model/support.ts', supportModelSource],
  ];
  it.each(files)('%s writes no HTML and builds no link or source', (_name, source) => {
    expect(source.length).toBeGreaterThan(1_000);
    expect(source).not.toMatch(
      /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser/,
    );
    // No link, image source or frame anywhere on the tab, so none can be made from its text.
    expect(source).not.toMatch(/\b(href|src|srcSet|srcDoc|formAction)\s*=/);
    expect(source).not.toMatch(/<(a|img|iframe|object|embed|script)[\s>]/);
  });
});
