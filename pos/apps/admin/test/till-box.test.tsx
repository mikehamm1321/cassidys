import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type {
  BusinessDayReview,
  DailyClosePreview,
  SaveTillRequest,
  Till,
  TillView,
} from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay } from './leave';
import { renderApp, navItem } from './render';

// RPT-S4 (owner, 2026-12-01): SelbySoft's Opening Till / Closing Till / Difference on the
// daily close. Business day 2026-11-09 is a Monday; 2026-11-08 a Sunday.

const DAY = '2026-11-09';
const reviewUrl = '/v1/business-days/review';
const closeUrl = '/v1/business-days/close';
const tillUrl = '/v1/business-days/till';

const zero = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };
const preview = (): DailyClosePreview => ({
  status: 'PREVIEW',
  businessDate: DAY,
  timeZone: 'America/Los_Angeles',
  cutoff: '04:00',
  periodStart: `${DAY}T12:00:00.000Z`,
  periodEnd: '2026-11-10T12:00:00.000Z',
  asOf: '2026-11-10T03:00:00.000Z',
  generatedAt: '2026-11-10T03:00:00.000Z',
  totals: {
    earlierOrderChanges: {
      orders: 0,
      netCents: 0,
      taxCents: 0,
      feeCents: 0,
      totalCents: 0,
      voidedOrders: 0,
      voidedCents: 0,
    },
    sales: {
      orders: 3,
      grossCents: 14000,
      discountCents: 0,
      netCents: 14000,
      taxCents: 1000,
      feeCents: 0,
      totalCents: 15000,
      averageCents: 4667,
      voidedOrders: 0,
      voidedCents: 0,
      byType: [{ type: 'PICKUP', orders: 3 }],
    },
    tenders: {
      cash: { ...zero, receivedCents: 5000, netCents: 5000 },
      credit: { ...zero, receivedCents: 10000, netCents: 10000 },
      online: zero,
      otherCard: zero,
      testCard: zero,
      customerCredit: zero,
      shopNetCents: 15000,
      shopRefundedCents: 0,
      counterCashCents: 5000,
      driverCashCents: 0,
    },
    register: { movementCents: 5000, bankIssuedCents: 0, handedInCents: 0, cardTipsPaidCents: 0 },
  },
  noSaleCount: 0,
});

/** A till as the hub saves it; the difference is typed here by hand for each test. */
const tillSaved = (
  openingCents: number | null,
  closingCents: number | null,
  differenceCents: number | null,
  version = 1,
  updatedByName = 'Synthetic manager',
): Till => ({
  businessDate: DAY,
  openingCents,
  closingCents,
  differenceCents,
  version,
  updatedAt: '2026-11-10T02:00:00.000Z',
  updatedByName,
});
const noTill: TillView = { saved: null, suggestedOpeningCents: null, suggestedFrom: null };

const closedMeta = {
  id: '00000000-0000-7000-8000-000000000011',
  locationId: '00000000-0000-7000-8000-000000000012',
  businessDate: DAY,
  closedAt: '2026-11-10T03:00:00.000Z',
  employeeId: '00000000-0000-7000-8000-000000000013',
  employeeName: 'Synthetic manager',
};

function review(till: TillView | undefined, closed = false): BusinessDayReview {
  return {
    report: preview(),
    close: closed ? closedMeta : null,
    reviewToken: 'a'.repeat(64),
    readiness: {
      ready: true,
      openOrders: 0,
      pendingPayments: 0,
      pendingRefunds: 0,
      unsettledDrivers: 0,
    },
    ...(till === undefined ? {} : { till }),
  };
}

function hub(review: () => BusinessDayReview, permissions = ['REPORTS_VIEW', 'DAY_CLOSE']) {
  return new FakeHub()
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, ...permissions] },
    })
    .on('GET', reviewUrl, () => ({ status: 200, body: review() }));
}

async function openDailyClose() {
  renderApp();
  fireEvent.click(await navItem('Daily close'));
  return screen.findByRole('region', { name: 'Till' });
}

const input = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name });
const type = (name: string, value: string) => {
  fireEvent.change(input(name), { target: { value } });
};
const puts = (server: FakeHub) => server.calls.filter((c) => c.method === 'PUT');

afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

describe('the Till box on the daily close', () => {
  it('prefills the opening from the last closing till and says where it came from', async () => {
    hub(() =>
      review({ saved: null, suggestedOpeningCents: 20000, suggestedFrom: '2026-11-08' }),
    ).install();
    const box = await openDailyClose();
    expect(input('Opening till').value).toBe('200.00');
    expect(input('Closing till').value).toBe('');
    expect(within(box).getByText('From the closing till of Sun Nov 8')).toBeTruthy();
    expect(within(box).getByText('No till saved for this day yet.')).toBeTruthy();
    // A changed opening is no longer the suggestion: the label goes.
    type('Opening till', '180');
    expect(within(box).queryByText(/From the closing till/)).toBeNull();
  });

  it('saves the opening alone, then the closing over version 1, and shows the difference', async () => {
    // A small hub that keeps what is saved and refuses a save over a version it no longer has.
    let stored: Till | null = null;
    const server = hub(() =>
      review({ saved: stored, suggestedOpeningCents: 20000, suggestedFrom: '2026-11-08' }),
    ).on('PUT', tillUrl, (call) => {
      const body = call.body as SaveTillRequest;
      if ((stored?.version ?? 0) !== body.expectedVersion)
        return envelope(409, 'TILL_CHANGED', 'Someone else saved this till first');
      stored =
        stored === null
          ? tillSaved(20000, null, null, 1)
          : tillSaved(20000, 21500, 1500, stored.version + 1);
      return { status: 200, body: stored };
    });
    server.install();
    const box = await openDailyClose();
    // The morning: the suggested opening, saved alone.
    fireEvent.click(within(box).getByRole('button', { name: 'Save till' }));
    await waitFor(() => {
      expect(within(box).getByLabelText('Till saved').textContent).toBe(
        'Opening till$200.00Closing tillNot countedDifferenceNot yet',
      );
    });
    expect(within(box).getByLabelText('Till difference').textContent).toBe(
      'The difference shows once both the opening and the closing till are saved.',
    );
    expect(within(box).getByText(/Saved by Synthetic manager/)).toBeTruthy();
    // The form now holds what was saved; no suggestion label once a till is saved.
    expect(input('Opening till').value).toBe('200.00');
    expect(within(box).queryByText(/From the closing till/)).toBeNull();
    // The night: the closing.
    type('Closing till', '215');
    fireEvent.click(within(box).getByRole('button', { name: 'Save till' }));
    await waitFor(() => {
      expect(within(box).getByLabelText('Till saved').textContent).toBe(
        'Opening till$200.00Closing till$215.00Difference+$15.00',
      );
    });
    expect(within(box).getByLabelText('Till difference').textContent).toBe(
      '$15.00 more left in the register than it started with.',
    );
    const sent = puts(server);
    expect(sent.map((c) => c.body)).toEqual([
      { businessDate: DAY, openingCents: 20000, closingCents: null, expectedVersion: 0 },
      { businessDate: DAY, openingCents: 20000, closingCents: 21500, expectedVersion: 1 },
    ]);
    expect(sent.map((c) => c.url)).toEqual([tillUrl, tillUrl]);
    const keys = sent.map((c) => c.headers['idempotency-key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[1]).not.toBe(keys[0]);
    // Saved from this screen without a reload of the day.
    expect(server.calls.filter((c) => c.url.startsWith(reviewUrl))).toHaveLength(1);
  });

  it.each([
    [20000, 21500, 1500, '+$15.00', '$15.00 more left in the register than it started with.'],
    [20000, 18500, -1500, '-$15.00', '$15.00 less left in the register than it started with.'],
    [20000, 20000, 0, '$0.00', 'Same as it started.'],
  ])(
    'opening %i, closing %i: difference %i shown signed and in words',
    async (opening, closing, difference, signed, words) => {
      hub(() =>
        review({
          saved: tillSaved(opening, closing, difference),
          suggestedOpeningCents: null,
          suggestedFrom: null,
        }),
      ).install();
      const box = await openDailyClose();
      const figures = within(box).getByLabelText('Till saved');
      expect(within(figures).getByText(signed)).toBeTruthy();
      expect(within(box).getByLabelText('Till difference').textContent).toBe(words);
    },
  );

  it('someone else saved first: reloads the day, says so, and shows their till', async () => {
    let theirs = false;
    const server = hub(() =>
      review({
        saved: theirs
          ? tillSaved(20000, 19000, -1000, 2, 'Other manager')
          : tillSaved(20000, null, null, 1),
        suggestedOpeningCents: null,
        suggestedFrom: null,
      }),
    ).on('PUT', tillUrl, () => {
      theirs = true;
      return envelope(409, 'TILL_CHANGED', 'Someone else saved this till first; look at it again');
    });
    server.install();
    await openDailyClose();
    type('Closing till', '250');
    fireEvent.click(screen.getByRole('button', { name: 'Save till' }));
    const alert = await screen.findByText(
      'Someone else saved the till first; check it and save again.',
    );
    expect(alert.getAttribute('role')).toBe('alert');
    const box = screen.getByRole('region', { name: 'Till' });
    expect(within(box).getByText(/Saved by Other manager/)).toBeTruthy();
    expect(input('Closing till').value).toBe('190.00');
    expect(server.calls.filter((c) => c.url.startsWith(reviewUrl))).toHaveLength(2);
    expect(puts(server)[0]?.body).toEqual({
      businessDate: DAY,
      openingCents: 20000,
      closingCents: 25000,
      expectedVersion: 1,
    });
  });

  it('refuses over $5,000.00, negative, malformed and empty amounts before sending', async () => {
    const server = hub(() => review(noTill)).on('PUT', tillUrl, (call) => ({
      status: 200,
      body: tillSaved((call.body as SaveTillRequest).openingCents, null, null),
    }));
    server.install();
    const box = await openDailyClose();
    const save = within(box).getByRole('button', { name: 'Save till' });
    // Both empty: nothing to save.
    fireEvent.click(save);
    expect(within(box).getByRole('alert').textContent).toBe(
      'Type the opening till, the closing till or both.',
    );
    type('Opening till', '5000.01');
    fireEvent.click(save);
    expect(within(box).getByText('Must be at most $5,000.00')).toBeTruthy();
    expect(within(box).getByRole('alert').textContent).toContain('not filled in correctly');
    type('Opening till', '-5');
    fireEvent.click(save);
    expect(within(box).getByText('The amount cannot be negative')).toBeTruthy();
    type('Opening till', '12.3.4');
    fireEvent.click(save);
    expect(within(box).getByText('Enter dollars and cents, like 12.50')).toBeTruthy();
    type('Opening till', '20O');
    fireEvent.click(save);
    expect(within(box).getByText('Enter dollars and cents, like 12.50')).toBeTruthy();
    type('Closing till', '1.999');
    fireEvent.click(save);
    expect(
      within(box).getByText('Use at most two digits after the point, like 12.50'),
    ).toBeTruthy();
    expect(puts(server)).toHaveLength(0);
    // $5,000.00 itself is allowed, sent as integer cents; an empty closing is null.
    type('Closing till', '');
    type('Opening till', '$5,000.00');
    fireEvent.click(save);
    await waitFor(() => {
      expect(puts(server)).toHaveLength(1);
    });
    expect(puts(server)[0]?.body).toEqual({
      businessDate: DAY,
      openingCents: 500000,
      closingCents: null,
      expectedVersion: 0,
    });
  });

  it('a closed day shows its till read-only, with no boxes to type in', async () => {
    hub(() =>
      review(
        {
          saved: tillSaved(20000, 21500, 1500),
          suggestedOpeningCents: null,
          suggestedFrom: null,
        },
        true,
      ),
    ).install();
    const box = await openDailyClose();
    await screen.findByRole('heading', { name: 'Day closed' });
    expect(within(box).queryByRole('textbox')).toBeNull();
    expect(within(box).queryByRole('button')).toBeNull();
    expect(within(box).getByLabelText('Till saved').textContent).toBe(
      'Opening till$200.00Closing till$215.00Difference+$15.00',
    );
    expect(
      within(box).getByText('The day is closed, so its till can no longer change.'),
    ).toBeTruthy();
  });

  it('a closed day with no till says none was recorded', async () => {
    hub(() => review(noTill, true)).install();
    const box = await openDailyClose();
    expect(within(box).getByText('No till was recorded for this day.')).toBeTruthy();
    expect(within(box).queryByRole('textbox')).toBeNull();
  });

  it('without close permission the till shows read-only', async () => {
    hub(
      () =>
        review({
          saved: tillSaved(20000, null, null),
          suggestedOpeningCents: null,
          suggestedFrom: null,
        }),
      ['REPORTS_VIEW'],
    ).install();
    const box = await openDailyClose();
    expect(within(box).getByLabelText('Till saved').textContent).toContain('$200.00');
    expect(within(box).queryByRole('textbox')).toBeNull();
    expect(within(box).queryByRole('button', { name: 'Save till' })).toBeNull();
  });

  it('an older hub sends no till: no Till box, and the day still closes', async () => {
    hub(() => review(undefined))
      .on('POST', closeUrl, { status: 201, body: { ...closedMeta, report: preview() } })
      .install();
    renderApp();
    fireEvent.click(await navItem('Daily close'));
    fireEvent.click(await screen.findByRole('button', { name: 'Close day' }));
    expect(screen.queryByRole('region', { name: 'Till' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
    await screen.findByRole('heading', { name: 'Day closed' });
    expect(screen.queryByRole('heading', { name: 'Till' })).toBeNull();
  });

  it('the day closes with no till saved; the closed day says none was recorded', async () => {
    const server = hub(() => review(noTill)).on('POST', closeUrl, {
      status: 201,
      body: { ...closedMeta, report: preview() },
    });
    server.install();
    await openDailyClose();
    const close = screen.getByRole('button', { name: 'Close day' });
    expect(close).toHaveProperty('disabled', false);
    fireEvent.click(close);
    fireEvent.click(screen.getByRole('checkbox', { name: /reviewed/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and close day' }));
    await screen.findByRole('heading', { name: 'Day closed' });
    expect(puts(server)).toHaveLength(0);
    expect(server.calls.filter((c) => c.url === closeUrl)).toHaveLength(1);
    const box = screen.getByRole('region', { name: 'Till' });
    expect(within(box).getByText('No till was recorded for this day.')).toBeTruthy();
    expect(within(box).queryByRole('textbox')).toBeNull();
  });

  it('a typed till survives opening the close, which warns it is not saved; leaving asks', async () => {
    hub(() => review(noTill)).install();
    await openDailyClose();
    type('Closing till', '215');
    await expectAskedAndStay('Editor', 'the till for Nov 9');
    fireEvent.click(screen.getByRole('button', { name: 'Close day' }));
    const warning = screen.getByText(/The till above has amounts that are not saved\./);
    expect(warning.getAttribute('role')).toBe('status');
    expect(input('Closing till').value).toBe('215');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel close' }));
    expect(input('Closing till').value).toBe('215');
  });

  it('the hub refusing a future day shows its message; an unanswered save retries with the same key', async () => {
    let sends = 0;
    const server = hub(() => review(noTill)).on('PUT', tillUrl, () =>
      ++sends === 1
        ? envelope(
            400,
            'TILL_FUTURE_DAY',
            'The till can be recorded for today or an earlier day only',
          )
        : sends === 2
          ? envelope(503, 'UNAVAILABLE', 'Reply lost', { retryable: true })
          : { status: 200, body: tillSaved(null, 21500, null) },
    );
    server.install();
    const box = await openDailyClose();
    type('Closing till', '215');
    const save = within(box).getByRole('button', { name: 'Save till' });
    fireEvent.click(save);
    expect((await within(box).findByRole('alert')).textContent).toBe(
      'The till can be recorded for today or an earlier day only (TILL_FUTURE_DAY).',
    );
    fireEvent.click(save);
    expect((await within(box).findByText(/Reply lost/)).textContent).toContain(
      'The till may not be saved',
    );
    fireEvent.click(save);
    await waitFor(() => {
      expect(within(box).getByLabelText('Till saved').textContent).toContain('$215.00');
    });
    const keys = puts(server).map((c) => c.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    // A known refusal starts a new key; the retry of the unanswered save reuses its own.
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[1]);
    expect(puts(server)[2]?.body).toEqual({
      businessDate: DAY,
      openingCents: null,
      closingCents: 21500,
      expectedVersion: 0,
    });
  });

  it('shows a validation refusal from the hub', async () => {
    hub(() => review(noTill))
      .on(
        'PUT',
        tillUrl,
        envelope(400, 'VALIDATION_FAILED', 'Type the opening till, the closing till or both'),
      )
      .install();
    const box = await openDailyClose();
    type('Opening till', '200');
    fireEvent.click(within(box).getByRole('button', { name: 'Save till' }));
    expect((await within(box).findByRole('alert')).textContent).toBe(
      'Type the opening till, the closing till or both (VALIDATION_FAILED).',
    );
  });

  it('a day closed meanwhile: reloads it and shows the till read-only', async () => {
    let closed = false;
    const server = hub(() => review(noTill, closed)).on('PUT', tillUrl, () => {
      closed = true;
      return envelope(
        409,
        'TILL_ALREADY_CLOSED',
        'This business day is closed; its till can no longer change',
      );
    });
    server.install();
    await openDailyClose();
    type('Opening till', '200');
    fireEvent.click(screen.getByRole('button', { name: 'Save till' }));
    await screen.findByRole('heading', { name: 'Day closed' });
    const box = screen.getByRole('region', { name: 'Till' });
    expect(within(box).getByRole('alert').textContent).toBe(
      'This business day is closed; its till can no longer change.',
    );
    expect(within(box).queryByRole('textbox')).toBeNull();
    expect(server.calls.filter((c) => c.url.startsWith(reviewUrl))).toHaveLength(2);
  });
});
