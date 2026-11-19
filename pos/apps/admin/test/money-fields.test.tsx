import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { MenuDocument, PayRates, SettlementDay, SettlementRange } from '@cassidys/contracts';
import { DeliveryAreaSection } from '../src/components/sections/DeliveryAreaSection';
import { NO_ISSUES } from '../src/model/issues';
import {
  MoneyField,
  MoneyFieldScope,
  menuEditorMoneyFields,
  useMoneyFieldGroup,
} from '../src/components/fields';
import { FakeHub, PRINCIPAL } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { navItem, renderApp } from './render';

afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

/** The message an input points at with aria-describedby. */
function messageOf(input: HTMLElement): HTMLElement | null {
  const ids = (input.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el?.classList.contains('field-problem') === true) return el;
  }
  return null;
}

function Form({
  onSave,
  blank = false,
}: {
  onSave: (c: number | undefined) => void;
  blank?: boolean;
}) {
  const group = useMoneyFieldGroup();
  const [first, setFirst] = useState<number | undefined>(1250);
  const [second, setSecond] = useState<number | undefined>(blank ? undefined : 500);
  return (
    <form
      aria-label="Test form"
      onSubmit={(e) => {
        e.preventDefault();
        if (group.check()) onSave(first);
      }}
    >
      <MoneyFieldScope group={group}>
        <MoneyField label="First" cents={first} onChange={setFirst} />
        <MoneyField label="Second" cents={second} allowBlank={blank} onChange={setSecond} />
      </MoneyFieldScope>
      <button type="submit">Save</button>
    </form>
  );
}

describe('MoneyField reports what is typed, not only the last good value', () => {
  it('blocks Enter on "1,2O4.50", focuses the field and shows its message at once', () => {
    const saved: (number | undefined)[] = [];
    render(<Form onSave={(c) => saved.push(c)} />);
    const first = screen.getByLabelText('First');
    fireEvent.change(first, { target: { value: '1,2O4.50' } });
    // No blur yet: the message is not shown while typing.
    expect(first.getAttribute('aria-invalid')).toBeNull();
    fireEvent.submit(screen.getByRole('form', { name: 'Test form' }));
    expect(saved).toEqual([]);
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute('aria-invalid')).toBe('true');
    const message = messageOf(first);
    expect(message?.textContent).toBe('Enter dollars and cents, like 12.50');
    expect(message?.getAttribute('aria-live')).toBe('polite');
    // Fixed: it saves the amount now typed.
    fireEvent.change(first, { target: { value: '1,204.50' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Test form' }));
    expect(saved).toEqual([120_450]);
    expect(first.getAttribute('aria-invalid')).toBeNull();
    expect(messageOf(first)).toBeNull();
  });

  it('an emptied required amount is invalid; the first invalid field gets the focus', () => {
    const saved: (number | undefined)[] = [];
    render(<Form onSave={(c) => saved.push(c)} />);
    fireEvent.change(screen.getByLabelText('Second'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('First'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(saved).toEqual([]);
    expect(document.activeElement).toBe(screen.getByLabelText('First'));
    expect(messageOf(screen.getByLabelText('Second'))?.textContent).toBe(
      'Enter an amount, like 12.50',
    );
  });

  it('an empty optional amount is not an error', () => {
    const saved: (number | undefined)[] = [];
    render(<Form blank onSave={(c) => saved.push(c)} />);
    fireEvent.submit(screen.getByRole('form', { name: 'Test form' }));
    expect(saved).toEqual([1250]);
  });

  it('shows the message after leaving the field, and a max with its own message', () => {
    function One() {
      const [c, setC] = useState<number | undefined>(undefined);
      return <MoneyField label="Rate" cents={c} max={100_000} onChange={setC} hint="Per hour" />;
    }
    render(<One />);
    const input = screen.getByLabelText('Rate');
    fireEvent.change(input, { target: { value: '1000.01' } });
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(messageOf(input)?.textContent).toBe('Must be at most $1,000.00');
    // The hint stays linked too.
    expect(input.getAttribute('aria-describedby')?.split(' ')).toHaveLength(2);
  });
});

describe('menu editor: Save is blocked while a price holds text that is not an amount', () => {
  it('"1,2O4.50" and an emptied price never save the last value that parsed', async () => {
    const hub = new FakeHub().withDraft(smallMenu(), 3).withPublished(smallMenu(), 2);
    hub.install();
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /^Items & sizes/ }));
    const row = await screen.findByTestId('row-items-1');
    fireEvent.click(within(row).getByRole('button', { name: /^Breadsticks/ }));
    const price = await screen.findByLabelText('Breadsticks Regular price');
    // A good edit first, so the draft is dirty and Save is offered.
    fireEvent.change(price, { target: { value: '6.49' } });
    fireEvent.change(price, { target: { value: '1,2O4.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(0);
    expect(document.activeElement).toBe(price);
    expect(price.getAttribute('aria-invalid')).toBe('true');
    expect(messageOf(price)?.textContent).toBe('Enter dollars and cents, like 12.50');
    expect(
      await screen.findByText(
        'An amount is not filled in correctly. Fix the highlighted field, then save.',
      ),
    ).toBeTruthy();

    fireEvent.change(price, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(0);
    expect(messageOf(price)?.textContent).toBe('Enter an amount, like 12.50');
    expect(menuEditorMoneyFields.hasInvalid).toBe(true);
  });
});

describe('menu editor: a percent field holds up Save the same way (audit A9-04)', () => {
  it('"9.725" and an emptied tax rate never save the last rate that parsed', async () => {
    const hub = new FakeHub().withDraft(smallMenu(), 3).withPublished(smallMenu(), 2);
    hub.install();
    renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /^Tax categories/ }));
    const row = await screen.findByTestId('row-taxCategories-0');
    fireEvent.click(within(row).getByRole('button', { name: /^Prepared food/ }));
    const rate = await screen.findByLabelText('Tax rate');
    fireEvent.change(rate, { target: { value: '9.72' } });
    fireEvent.change(rate, { target: { value: '9.725' } });
    expect(menuEditorMoneyFields.hasInvalid).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(0);
    expect(document.activeElement).toBe(rate);
    expect(rate.getAttribute('aria-invalid')).toBe('true');
    expect(messageOf(rate)?.textContent).toBe('Enter a percentage like 8.25');
    expect(
      await screen.findByText(
        'An amount is not filled in correctly. Fix the highlighted field, then save.',
      ),
    ).toBeTruthy();

    fireEvent.change(rate, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(0);
    expect(menuEditorMoneyFields.hasInvalid).toBe(true);

    // Fixed: the guard lets go.
    fireEvent.change(rate, { target: { value: '9.25' } });
    expect(menuEditorMoneyFields.hasInvalid).toBe(false);
    expect(rate.getAttribute('aria-invalid')).toBeNull();
  });
});

describe('delivery radius: "Use this delivery radius" checks what is typed', () => {
  it('does not apply the last fee that parsed when the fee field holds "7.O0"', () => {
    let latest: MenuDocument | undefined;
    function Harness() {
      const [doc, setDoc] = useState(smallMenu());
      latest = doc;
      return <DeliveryAreaSection doc={doc} onChange={setDoc} issues={NO_ISSUES} />;
    }
    render(<Harness />);
    const before = latest;
    fireEvent.change(screen.getByLabelText('Shop latitude'), { target: { value: '36.9741' } });
    fireEvent.change(screen.getByLabelText('Shop longitude'), { target: { value: '-122.0308' } });
    fireEvent.change(screen.getByLabelText('Radius in miles'), { target: { value: '5' } });
    const fee = screen.getByLabelText('Delivery fee');
    fireEvent.change(fee, { target: { value: '7.00' } });
    fireEvent.change(fee, { target: { value: '7.O0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this delivery radius' }));
    expect(latest).toBe(before);
    expect(document.activeElement).toBe(fee);
    expect(
      screen.getByText('Fix the highlighted amount: it is not dollars and cents'),
    ).toBeTruthy();
    fireEvent.change(fee, { target: { value: '7.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this delivery radius' }));
    expect(latest?.delivery.zones.find((z) => z.active)?.feeCents).toBe(700);
    // Its amounts are its own: they never held up the editor's Save.
    expect(menuEditorMoneyFields.hasInvalid).toBe(false);
  });
});

describe('settlement entry: Enter does not save a cleared total', () => {
  const DATE = '2026-11-02';
  const day: SettlementDay = {
    businessDate: DATE,
    closed: true,
    pos: { salesCount: 0, salesCents: 0, refundsCount: 0, refundsCents: 0 },
    online: { status: 'NOT_AVAILABLE', receivedCents: 0, refundedCents: 0 },
    reconciliation: {
      status: 'NO_BATCH',
      batchTotals: null,
      fees: null,
      differences: [],
      deposits: [],
      batchesWithoutDeposit: 0,
    },
    entry: null,
    history: [],
  };
  const range: SettlementRange = {
    from: DATE,
    to: DATE,
    days: [
      {
        businessDate: DATE,
        status: 'NO_BATCH',
        closed: true,
        posSalesCents: 0,
        batchSalesCents: null,
        differences: 0,
        revision: 0,
      },
    ],
  };

  it('focuses the emptied sales total and sends nothing; blank fees are fine', async () => {
    const hub = new FakeHub()
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', {
        status: 200,
        body: {
          ...PRINCIPAL,
          permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'DAY_CLOSE'],
        },
      })
      .on('GET', '/v1/settlements', { status: 200, body: range })
      .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day })
      .on('POST', `/v1/settlements/${DATE}`, { status: 201, body: day });
    hub.install();
    renderApp();
    fireEvent.click(await navItem('Card settlement'));
    fireEvent.click(await screen.findByRole('button', { name: `Open ${DATE}` }));
    const form = await screen.findByRole('form', { name: 'Enter batches' });
    const sales = within(form).getByLabelText('Batch 1 sales total');
    fireEvent.change(sales, { target: { value: '247.64' } });
    fireEvent.change(sales, { target: { value: '' } });
    fireEvent.submit(form);
    expect(hub.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(document.activeElement).toBe(sales);
    expect(messageOf(sales)?.textContent).toBe('Enter an amount, like 12.50');
    expect(within(form).getByRole('alert').textContent).toBe(
      'An amount is not filled in correctly. Fix the highlighted field, then save.',
    );

    fireEvent.change(sales, { target: { value: '247.64' } });
    fireEvent.submit(form);
    await waitFor(() => {
      expect(hub.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    });
    const body = hub.calls.find((c) => c.method === 'POST')?.body as {
      batches: { salesCents: number; feesCents: number | null }[];
    };
    expect(body.batches[0]).toMatchObject({ salesCents: 24_764, feesCents: null });
  });
});

describe('pay rates: a MoneyField with a most', () => {
  const ANA = '019a0000-0000-7000-8000-0000000000a1';
  const rates: PayRates = {
    today: '2026-11-09',
    employees: [
      { employee: { id: ANA, displayName: 'Ana', active: true }, currentCents: null, history: [] },
    ],
  };
  it('reads "1,000" (the old parser refused it) and refuses $1,000.01 on the field', async () => {
    const hub = new FakeHub()
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', {
        status: 200,
        body: {
          ...PRINCIPAL,
          permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'PAY_RATES_MANAGE'],
        },
      })
      .on('GET', '/v1/staff/pay-rates', { status: 200, body: rates })
      .on('POST', `/v1/staff/${ANA}/pay-rates`, { status: 500, body: {} });
    hub.install();
    renderApp();
    fireEvent.click(await navItem('Pay rates'));
    const ana = await screen.findByRole('region', { name: 'Ana' });
    fireEvent.click(within(ana).getByRole('button', { name: 'New rate' }));
    const form = within(ana).getByRole('form', { name: 'New rate for Ana' });
    const rate = within(form).getByLabelText('Hourly rate');
    fireEvent.change(within(form).getByLabelText(/^Reason/), { target: { value: 'Raise' } });
    fireEvent.change(rate, { target: { value: '1000.01' } });
    fireEvent.submit(form);
    expect(document.activeElement).toBe(rate);
    expect(messageOf(rate)?.textContent).toBe('Must be at most $1,000.00');
    expect(hub.callsTo('POST', `/v1/staff/${ANA}/pay-rates`)).toHaveLength(0);
    fireEvent.change(rate, { target: { value: '1,000' } });
    fireEvent.submit(form);
    await waitFor(() => {
      expect(hub.callsTo('POST', `/v1/staff/${ANA}/pay-rates`)[0]?.body).toMatchObject({
        hourlyCents: 100_000,
      });
    });
  });
});
