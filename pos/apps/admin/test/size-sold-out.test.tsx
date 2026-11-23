import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { MenuDocument } from '@cassidys/contracts';
import { FakeHub } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { getNavItem, renderApp } from './render';

/**
 * Q-80: a size can be sold out (one tap at the shop, `variant.available: false`). The editor
 * must keep that flag through Save and Publish, name it on the Changes tab, and let a manager
 * flip it on the size row.
 */
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function largeOut(): MenuDocument {
  const d = smallMenu();
  const large = d.items[0]?.variants.find((v) => v.sizeKey === 'large');
  if (large === undefined) throw new Error('fixture');
  large.available = false;
  return d;
}
const published = {
  status: 201,
  body: {
    menuVersionId: '00000000-0000-7000-8000-000000000009',
    version: 3,
    checksum: 'c'.repeat(64),
    publishedAt: '2026-11-22T12:00:00.000Z',
  },
};
const savedVariants = (hub: FakeHub) => {
  const body = hub.callsTo('PUT', '/v1/admin/menu/draft').at(-1)?.body as {
    document: MenuDocument;
  };
  return body.document.items[0]?.variants ?? [];
};

describe('a sold-out size in the menu editor (Q-80)', () => {
  it('keeps the flag through an unrelated edit, Save and Publish', async () => {
    const hub = new FakeHub()
      .withDraft(largeOut(), 3)
      .withPublished(largeOut(), 2)
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-22T11:00:00.000Z' },
      })
      .on('POST', '/v1/admin/menu/publish', published)
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } });
    hub.install();
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /^Items & sizes/ }));
    const row = await screen.findByTestId('row-items-0');
    fireEvent.click(within(row).getByRole('button', { name: /^Build Your Own Pizza/ }));
    const toggle = within(row).getByRole('switch', { name: 'Build Your Own Pizza Large in stock' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toMatch(/Sold out/);
    fireEvent.change(within(row).getByLabelText('Build Your Own Pizza size 1 name'), {
      target: { value: 'Small 10"' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    expect(savedVariants(hub).find((v) => v.sizeKey === 'large')?.available).toBe(false);
    expect(savedVariants(hub).find((v) => v.sizeKey === 'small')).not.toHaveProperty('available');

    fireEvent.click(getNavItem('Changes'));
    const publish = await screen.findByRole('button', { name: 'Publish version 3' });
    await waitFor(() => {
      expect(publish.hasAttribute('disabled')).toBe(false);
    });
    fireEvent.click(publish);
    expect(await screen.findByText(/^Published version 3 at/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/admin/menu/publish')[0]?.body).toEqual({ expectedRevision: 4 });
  });

  const draftHub = () => {
    const hub = new FakeHub()
      .withDraft(largeOut(), 3)
      .withPublished(smallMenu(), 2)
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-22T11:00:00.000Z' },
      })
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } });
    hub.install();
    return hub;
  };

  it('names the size on the Changes tab', async () => {
    draftHub();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(getNavItem('Changes'));
    expect(
      await screen.findByText('Build Your Own Pizza › Large available (86) yes → no'),
    ).toBeTruthy();
  });

  it('a size the counter tapped out, switched here: the tap`s mark goes either way (R-89)', async () => {
    const tappedOut = () => {
      const doc = largeOut();
      for (const i of doc.items)
        for (const v of i.variants) if (v.sizeKey === 'large') v.soldOutByTap = true;
      return doc;
    };
    const hub = new FakeHub()
      .withDraft(tappedOut(), 3)
      .withPublished(tappedOut(), 2)
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-22T11:00:00.000Z' },
      })
      .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } });
    hub.install();
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /^Items & sizes/ }));
    const row = await screen.findByTestId('row-items-0');
    fireEvent.click(within(row).getByRole('button', { name: /^Build Your Own Pizza/ }));
    const toggle = () =>
      within(row).getByRole('switch', { name: 'Build Your Own Pizza Large in stock' });
    // On, then off again: now it is off on purpose, so "back in stock" at the counter
    // would leave it off.
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    const large = savedVariants(hub).find((v) => v.sizeKey === 'large');
    expect(large?.available).toBe(false);
    expect(large).not.toHaveProperty('soldOutByTap');
  });

  it('the size toggle brings it back without leaving a stray flag', async () => {
    const hub = draftHub();
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /^Items & sizes/ }));
    const row = await screen.findByTestId('row-items-0');
    fireEvent.click(within(row).getByRole('button', { name: /^Build Your Own Pizza/ }));
    fireEvent.click(
      within(row).getByRole('switch', { name: 'Build Your Own Pizza Large in stock' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    expect(savedVariants(hub).find((v) => v.sizeKey === 'large')).not.toHaveProperty('available');
  });
});
