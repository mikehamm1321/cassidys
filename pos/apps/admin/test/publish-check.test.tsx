import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { PRICE_CHECK_OVER_CENTS, pricesToCheck } from '../src/components/ChangesTab';
import { FakeHub, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { getNavItem, renderApp } from './render';

/** The entry, which the fixture always has (no non-null assertions here). */
function one<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture entry');
  return value;
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

const published = (version: number) => ({
  status: 201,
  body: {
    menuVersionId: '00000000-0000-7000-8000-000000000009',
    version,
    checksum: 'c'.repeat(64),
    publishedAt: '2026-11-06T12:00:00.000Z',
  },
});

describe('publishing only the draft that was reviewed', () => {
  it('says the draft changed, offers Reload draft, then publishes the reloaded revision', async () => {
    // Manager A opens revision 3; manager B saves revision 4 before A presses Publish.
    const hubRevision = 4;
    const bDraft = smallMenu();
    one(bDraft.items[1]).name = 'Garlic Breadsticks';
    hub
      .withDraft(smallMenu(), 3)
      .withPublished(smallMenu(), 2)
      .on('POST', '/v1/admin/menu/publish', (call) => {
        const body = call.body as { expectedRevision: number };
        return body.expectedRevision === hubRevision
          ? published(3)
          : envelope(409, 'DRAFT_CHANGED', 'The draft was changed after you reviewed it', {
              details: { expectedRevision: body.expectedRevision, actualRevision: hubRevision },
            });
      })
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } })
      .install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(getNavItem('Changes'));
    fireEvent.click(await screen.findByRole('button', { name: 'Publish version 3' }));

    const alert = await screen.findByText(
      'The draft was changed by someone else after you opened it. Reload to see their changes, then publish.',
    );
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Publish version 3' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(hub.callsTo('POST', '/v1/admin/menu/publish')[0]?.body).toEqual({
      expectedRevision: 3,
    });
    expect(screen.queryByText(/^Published version 3 at/)).toBeNull();

    // Reload brings in B's draft; A reads it and publishes that revision.
    hub.withDraft(bDraft, hubRevision);
    fireEvent.click(screen.getByRole('button', { name: 'Reload draft' }));
    expect(await screen.findByText(/Breadsticks → Garlic Breadsticks$/)).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Reload draft' })).toBeNull();
    });
    const publish = screen.getByRole('button', { name: 'Publish version 3' });
    await waitFor(() => {
      expect(publish.hasAttribute('disabled')).toBe(false);
    });
    fireEvent.click(publish);
    expect(await screen.findByText(/^Published version 3 at/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/admin/menu/publish').map((c) => c.body)).toEqual([
      { expectedRevision: 3 },
      { expectedRevision: 4 },
    ]);
  });
});

describe('the price check before publishing (a warning, never a limit)', () => {
  const withPrices = (edit: (d: MenuDocument) => void): MenuDocument => {
    const d = smallMenu();
    edit(d);
    return d;
  };

  it('lists prices over 5 times, under a fifth, or over $200.00, with old and new', () => {
    expect(PRICE_CHECK_OVER_CENTS).toBe(20_000);
    const draft = withPrices((d) => {
      one(one(d.items[0]).variants[1]).priceCents = 159_900; // 1599 typed for 15.99
      one(one(d.items[0]).variants[0]).priceCents = 199; // under a fifth of 10.99
      one(one(d.items[1]).variants[0]).priceCents = 2995; // exactly 5 times 5.99: not listed
      one(d.modifiers[0]).pricesBySize['large'] = 1001; // over 5 times 2.00
      one(d.coupons[0]).amountCents = 600; // an ordinary change
    });
    expect(pricesToCheck(smallMenu(), draft)).toEqual([
      {
        path: 'items.pizza_cheese.variants.small.priceCents',
        label: 'Build Your Own Pizza › Small › price',
        oldCents: 1099,
        newCents: 199,
        why: 'less than a fifth of the live price',
      },
      {
        path: 'items.pizza_cheese.variants.large.priceCents',
        label: 'Build Your Own Pizza › Large › price',
        oldCents: 1599,
        newCents: 159_900,
        why: 'more than 5 times the live price, over $200.00',
      },
      {
        path: 'modifiers.pepperoni.pricesBySize.large',
        label: 'Pepperoni › large price',
        oldCents: 200,
        newCents: 1001,
        why: 'more than 5 times the live price',
      },
    ]);
  });

  it('judges a new price by the $200.00 line only, and leaves unchanged prices alone', () => {
    const draft = withPrices((d) => {
      d.items.push({
        ...one(d.items[1]),
        id: 'party_tray',
        name: 'Party tray',
        variants: [
          { id: 'tray', sizeKey: 'tray', name: 'Tray', priceCents: 20_001, sortOrder: 0 },
          { id: 'half', sizeKey: 'half', name: 'Half', priceCents: 20_000, sortOrder: 1 },
          { id: 'one', sizeKey: 'one', name: 'One', priceCents: 1, sortOrder: 2 },
        ],
      } as MenuDocument['items'][number]);
    });
    expect(pricesToCheck(smallMenu(), draft).map((p) => [p.label, p.oldCents, p.why])).toEqual([
      ['Party tray › Tray › price', undefined, 'over $200.00'],
    ]);
    // Nothing published yet: every price is new.
    expect(pricesToCheck(undefined, smallMenu())).toEqual([]);
    // A price already over the line that does not change is not listed again.
    const live = withPrices((d) => {
      one(one(d.items[0]).variants[1]).priceCents = 25_000;
    });
    expect(pricesToCheck(live, live)).toEqual([]);
    // From $0.00 there is no ratio to judge.
    const free = withPrices((d) => {
      one(d.modifiers[0]).pricesBySize['large'] = 0;
    });
    expect(pricesToCheck(free, smallMenu())).toEqual([]);
  });

  it('asks for "I checked these prices" before Publish, and still publishes the price', async () => {
    const draft = withPrices((d) => {
      one(one(d.items[0]).variants[1]).priceCents = 125_000; // "1250" typed for 12.50
    });
    hub
      .withDraft(draft, 3)
      .withPublished(smallMenu(), 2)
      .on('POST', '/v1/admin/menu/publish', published(3))
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } })
      .install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(getNavItem('Changes'));
    const check = await screen.findByRole('region', {
      name: 'Check these prices before you publish',
    });
    expect(within(check).getByRole('list', { name: 'Prices to check' }).textContent).toBe(
      'Build Your Own Pizza › Large › price: was $15.99, now $1,250.00 (more than 5 times the live price, over $200.00)',
    );
    const publish = screen.getByRole('button', { name: 'Publish version 3' });
    expect(publish.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Tick “I checked these prices” to publish.')).toBeTruthy();
    fireEvent.click(within(check).getByRole('checkbox', { name: 'I checked these prices' }));
    expect(publish.hasAttribute('disabled')).toBe(false);
    fireEvent.click(publish);
    expect(await screen.findByText(/^Published version 3 at/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/admin/menu/publish')).toHaveLength(1);
  });

  it('shows no check when no price looks wrong', async () => {
    hub.withDraft(smallMenu(), 3).withPublished(smallMenu(), 2).install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(getNavItem('Changes'));
    await screen.findByRole('button', { name: 'Publish version 3' });
    expect(screen.queryByText('Check these prices before you publish')).toBeNull();
  });
});
