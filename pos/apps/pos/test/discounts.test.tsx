import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  Adjustment,
  CartLine,
  OrderEditEvent,
  OrderSnapshot,
  PricedOrderSnapshot,
} from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { DiscountSheet } from '../src/order/discount/DiscountSheet';
import { chooseEvents, discountTiles, removeEvents } from '../src/order/discount/discountTiles';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { DOWN, draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Owner, 2026-11-14 (Q-73): "There should be a button for coupons/% discounts", coupons do
 * not stack, and ">10% needs manager". The sheet only chooses; the hub prices and decides.
 */
const menu = cassidysMenu('loc_hub');
const REVISE = `/v1/orders/${ORDER_ID}/revise`;

const LARGE: CartLine = {
  lineId: 'lg',
  itemId: 'pizza_cheese',
  variantId: 'large',
  quantity: 1,
  modifiers: [],
};

function orderWith(
  lines: CartLine[],
  extra: { couponCodes?: string[]; channel?: string; adjustments?: Adjustment[] } = {},
): LocalOrder {
  const base = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot;
  const priced = lines.map((l) => pricedLine(menu, l, 2189));
  const subtotal = priced.reduce((s, l) => s + l.extendedCents, 0);
  const discount = (extra.adjustments ?? []).reduce((s, a) => s - a.cents, 0);
  return localFromSnapshot({
    ...base,
    channel: extra.channel ?? 'COUNTER',
    cart: { ...base.cart, lines, couponCodes: extra.couponCodes ?? [] },
    quote: {
      ...QuoteOkSchema.parse(base.quote),
      lines: priced,
      adjustments: extra.adjustments ?? [],
      subtotalCents: subtotal,
      discountCents: discount,
      totalCents: subtotal - discount,
    },
  } as PricedOrderSnapshot);
}

describe('which discounts the sheet offers (display only; the hub decides)', () => {
  it('lists the staff discounts: percent ones first, then the $ off ones', () => {
    const tiles = discountTiles(menu, orderWith([LARGE]));
    expect(tiles.map((t) => t.code)).toEqual([
      'OTHER10',
      'BUSINESS15',
      'SCHOOL15',
      'EMPLOYEE20',
      'XL3OFF',
      'LG2OFF',
      'MED1OFF',
    ]);
    expect(tiles.find((t) => t.code === 'OTHER10')?.label).toBe('10% discount (other)');
  });

  it('shows a coupon that does not fit the ticket disabled, with the reason', () => {
    const tiles = discountTiles(menu, orderWith([LARGE]));
    const byCode = new Map(tiles.map((t) => [t.code, t]));
    expect(byCode.get('XL3OFF')?.disabledReason).toBe('No Extra Large pizza on the ticket');
    expect(byCode.get('MED1OFF')?.disabledReason).toBe('No Medium pizza on the ticket');
    expect(byCode.get('LG2OFF')?.disabledReason).toBeUndefined();
    expect(byCode.get('OTHER10')?.disabledReason).toBeUndefined();
    const empty = discountTiles(menu, orderWith([]));
    expect(empty.every((t) => t.disabledReason === 'Add an item first')).toBe(true);
  });

  it('says which ones need a manager: over 10% (the hub checks it)', () => {
    const tiles = discountTiles(menu, orderWith([LARGE]));
    expect(tiles.filter((t) => t.needsManager).map((t) => t.code)).toEqual([
      'BUSINESS15',
      'SCHOOL15',
      'EMPLOYEE20',
    ]);
  });

  it('marks the discount already on the order', () => {
    const tiles = discountTiles(menu, orderWith([LARGE], { couponCodes: ['other10'] }));
    expect(tiles.filter((t) => t.applied).map((t) => t.code)).toEqual(['OTHER10']);
  });

  it('a website order cannot take the staff-only percent discounts', () => {
    const tiles = discountTiles(menu, orderWith([LARGE], { channel: 'WEB' }));
    const byCode = new Map(tiles.map((t) => [t.code, t]));
    expect(byCode.get('EMPLOYEE20')?.disabledReason).toBe('Not for website orders');
    expect(byCode.get('LG2OFF')?.disabledReason).toBeUndefined();
  });

  it('choosing replaces what is on the order; Remove takes everything off', () => {
    const on = orderWith([LARGE], { couponCodes: ['OTHER10'] });
    expect(chooseEvents(on, 'EMPLOYEE20')).toEqual([
      { type: 'AdjustmentRemoved', adjustment: { kind: 'COUPON', code: 'OTHER10' } },
      { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'EMPLOYEE20' } },
    ]);
    const manual: LocalOrder = {
      ...on,
      cart: { ...on.cart, manualDiscount: { kind: 'PERCENT', bps: 500, reason: 'regular' } },
    };
    expect(chooseEvents(manual, 'LG2OFF')).toEqual([
      { type: 'AdjustmentRemoved', adjustment: { kind: 'COUPON', code: 'OTHER10' } },
      { type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } },
      { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'LG2OFF' } },
    ]);
    expect(removeEvents(manual)).toEqual([
      { type: 'AdjustmentRemoved', adjustment: { kind: 'COUPON', code: 'OTHER10' } },
      { type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } },
    ]);
    expect(chooseEvents(orderWith([LARGE]), 'OTHER10')).toEqual([
      { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'OTHER10' } },
    ]);
  });
});

describe('the Discounts sheet', () => {
  const sheet = (order: LocalOrder) => {
    const onChoose = vi.fn();
    const onRemove = vi.fn();
    const onClose = vi.fn();
    render(
      <DiscountSheet
        menu={menu}
        order={order}
        busy={false}
        onChoose={onChoose}
        onRemove={onRemove}
        onClose={onClose}
      />,
    );
    return {
      onChoose,
      onRemove,
      onClose,
      dialog: screen.getByRole('dialog', { name: 'Discounts' }),
    };
  };

  it('shows large tiles; a tile that does not fit is disabled with its reason', () => {
    const { dialog, onChoose } = sheet(orderWith([LARGE]));
    const xl = within(dialog).getByRole('button', { name: /\$3\.00 off an Extra Large pizza/ });
    expect(xl.hasAttribute('disabled')).toBe(true);
    expect(xl.textContent).toContain('No Extra Large pizza on the ticket');
    expect(xl.className).toContain('ui-target-lg');
    fireEvent.click(xl);
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: /\$2\.00 off a Large pizza/ }));
    expect(onChoose).toHaveBeenCalledWith('LG2OFF', '$2.00 off a Large pizza', false);
    expect(within(dialog).getByText(/One discount per order/)).toBeTruthy();
    expect(
      within(dialog).getByRole('button', { name: 'Remove discount' }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('marks the one on the order and says another replaces it', () => {
    const { dialog, onRemove, onChoose } = sheet(orderWith([LARGE], { couponCodes: ['OTHER10'] }));
    const on = within(dialog).getByRole('button', { name: /10% discount \(other\)/ });
    expect(on.getAttribute('aria-pressed')).toBe('true');
    expect(on.textContent).toContain('On this order');
    expect(
      within(dialog).getByText(/Choosing another replaces 10% discount \(other\)/),
    ).toBeTruthy();
    fireEvent.click(on);
    expect(onChoose).not.toHaveBeenCalled();
    expect(
      within(dialog).getByRole('button', { name: /20% employee discount/ }).textContent,
    ).toContain('Manager PIN');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove discount' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});

// ---- On the order screen ----

let hub: FakeHub;
let outbox: OutboxStore;
let snapshot: OrderSnapshot;

const ADJUSTMENT: Record<string, Adjustment> = {
  OTHER10: {
    id: 'coupon:other10',
    kind: 'COUPON',
    code: 'OTHER10',
    label: '10% discount (other)',
    cents: -219,
    lineIds: ['lg'],
    requiresManager: false,
  },
  EMPLOYEE20: {
    id: 'coupon:employee20',
    kind: 'COUPON',
    code: 'EMPLOYEE20',
    label: '20% employee discount',
    cents: -438,
    lineIds: ['lg'],
    requiresManager: true,
  },
  XL3OFF: {
    id: 'coupon:xl3off',
    kind: 'COUPON',
    code: 'XL3OFF',
    label: '$3.00 off an Extra Large pizza',
    cents: -300,
    lineIds: ['xl'],
    requiresManager: false,
  },
};

/** The hub's snapshot for a ticket with these lines and codes on it. */
function hubSnapshot(codes: string[], lines: CartLine[] = [LARGE]): OrderSnapshot {
  const made = orderWith(lines, {
    couponCodes: codes,
    adjustments: codes.flatMap((c) => (ADJUSTMENT[c] ? [ADJUSTMENT[c]] : [])),
  }).snapshot;
  if (made === undefined) throw new Error('no snapshot');
  return made;
}

const XL: CartLine = { ...LARGE, lineId: 'xl', variantId: 'xlarge' };

/** The hub's refusal when a code no longer fits (packages/pricing COUPON_NOT_ELIGIBLE). */
const notEligible = (code: string, index: number) =>
  envelope(
    422,
    'ORDER_NOT_PRICEABLE',
    'The order cannot be priced as it stands; fix the listed problems and retry',
    {
      details: {
        errors: [
          {
            code: 'COUPON_NOT_ELIGIBLE',
            message: `${code} does not apply to anything in this order`,
            path: `couponCodes.${String(index)}`,
            suggestions: [],
          },
        ],
      },
    },
  );

function setUp(couponCodes: string[] = [], startLines: CartLine[] = [LARGE]) {
  snapshot = hubSnapshot(couponCodes, startLines);
  hub
    .on('POST', REVISE, (call) => {
      const body = call.body as { overrideId?: string; events: OrderEditEvent[] };
      let codes = [...snapshot.cart.couponCodes];
      let lines = [...snapshot.cart.lines];
      for (const e of body.events) {
        if (e.type === 'AdjustmentApplied' && e.adjustment.kind === 'COUPON')
          codes.push(e.adjustment.code);
        if (e.type === 'AdjustmentRemoved' && e.adjustment.kind === 'COUPON') {
          const code = e.adjustment.code;
          codes = codes.filter((c) => c !== code);
        }
        if (e.type === 'LineVoided') lines = lines.filter((l) => l.lineId !== e.lineId);
      }
      // Like the engine: XL3OFF needs an Extra Large pizza on the order; LG2OFF a Large.
      const needs: Record<string, string> = { XL3OFF: 'xlarge', LG2OFF: 'large' };
      const lost = codes.findIndex(
        (c) => needs[c] !== undefined && !lines.some((l) => l.variantId === needs[c]),
      );
      if (lost >= 0) return notEligible(codes[lost] ?? '', lost);
      if (codes.includes('EMPLOYEE20') && body.overrideId !== 'ov-1')
        return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
          details: {
            permission: 'DISCOUNT_OVER_LIMIT',
            overridable: true,
            challenge: 'b'.repeat(64),
          },
        });
      const next = hubSnapshot(codes, lines);
      snapshot = { ...next, revision: snapshot.revision + 1 };
      return { status: 200, body: snapshot };
    })
    .on('POST', '/v1/auth/override', (call) =>
      (call.body as { pin: string }).pin === '9999'
        ? {
            status: 201,
            body: {
              overrideId: 'ov-1',
              approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
              permission: 'DISCOUNT_OVER_LIMIT',
              expiresAt: '2026-11-07T19:05:00.000Z',
            },
          }
        : envelope(401, 'PIN_INVALID', 'Wrong PIN'),
    )
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
    .install();
}

beforeEach(() => {
  hub = new FakeHub();
  outbox = memoryOutbox();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function renderEntry(props: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(outbox);
  let current = localFromSnapshot(snapshot);
  const onOrderChanged = vi.fn((next: LocalOrder) => {
    current = next;
    result.rerender(ui());
  });
  const ui = () => (
    <ToastProvider>
      <OrderEntryScreen
        order={current}
        menu={menu}
        client={client}
        sp1
        onOrderChanged={onOrderChanged}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...props}
      />
    </ToastProvider>
  );
  const result = render(ui());
  return result;
}

const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);
const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));

describe('the Discounts button on the order screen', () => {
  it('sits with the order actions and applies a 10% discount; the ticket shows the hub amount', async () => {
    setUp();
    renderEntry();
    const actions = screen.getByRole('group', { name: 'Order actions' });
    fireEvent.click(within(actions).getByRole('button', { name: 'Discounts' }));
    const dialog = screen.getByRole('dialog', { name: 'Discounts' });
    fireEvent.click(within(dialog).getByRole('button', { name: /10% discount \(other\)/ }));
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'OTHER10' } }],
      ]);
    });
    await waitFor(() => {
      expect(ticket().getByText('10% discount (other)')).toBeTruthy();
    });
    expect(ticket().getByText('-$2.19')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Discounts' })).toBeNull();
  });

  it('replacing 10% with 20% employee asks a manager, then sends the same change approved', async () => {
    setUp(['OTHER10']);
    renderEntry();
    fireEvent.click(screen.getByRole('button', { name: 'Discounts' }));
    const dialog = screen.getByRole('dialog', { name: 'Discounts' });
    fireEvent.click(within(dialog).getByRole('button', { name: /20% employee discount/ }));
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    expect(approval.textContent).toContain('20% employee discount');
    for (const d of '9999') fireEvent.click(within(approval).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(2);
    });
    const replace = [
      { type: 'AdjustmentRemoved', adjustment: { kind: 'COUPON', code: 'OTHER10' } },
      { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'EMPLOYEE20' } },
    ];
    expect(revises()).toEqual([replace, replace]);
    expect(
      (hub.callsTo('POST', REVISE)[1]?.body as { overrideId?: string } | undefined)?.overrideId,
    ).toBe('ov-1');
    await waitFor(() => {
      expect(ticket().getByText('20% employee discount')).toBeTruthy();
    });
  });

  it('Remove discount takes it off', async () => {
    setUp(['OTHER10']);
    renderEntry();
    fireEvent.click(screen.getByRole('button', { name: 'Discounts' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Discounts' })).getByRole('button', {
        name: 'Remove discount',
      }),
    );
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'AdjustmentRemoved', adjustment: { kind: 'COUPON', code: 'OTHER10' } }],
      ]);
    });
    await waitFor(() => {
      expect(ticket().queryByText('10% discount (other)')).toBeNull();
    });
  });

  it('shows the hub’s refusal of a discount as a toast; nothing else changes', async () => {
    setUp([], [{ ...LARGE, variantId: 'medium' }]);
    renderEntry();
    fireEvent.click(screen.getByRole('button', { name: 'Discounts' }));
    // The sheet would grey LG2OFF out; a stale menu or another terminal can still get here.
    const tiles = within(screen.getByRole('dialog', { name: 'Discounts' }));
    expect(
      tiles.getByRole('button', { name: /\$2\.00 off a Large pizza/ }).hasAttribute('disabled'),
    ).toBe(true);
    fireEvent.click(tiles.getByRole('button', { name: /10% discount \(other\)/ }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    hub.on('POST', REVISE, () => notEligible('OTHER10', 0));
    fireEvent.click(screen.getByRole('button', { name: 'Discounts' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Discounts' })).getByRole('button', {
        name: /15% business discount/,
      }),
    );
    expect(await screen.findByText('Could not change the order')).toBeTruthy();
    expect(screen.getByText(/The order cannot be priced as it stands/)).toBeTruthy();
    // A refusal for a discount change alone never offers the line-change choice.
    expect(screen.queryByRole('dialog', { name: 'The discount no longer fits' })).toBeNull();
    expect(ticket().getByText('10% discount (other)')).toBeTruthy();
    expect(await outbox.count()).toBe(0);
  });
});

describe('a manager-needing discount needs the hub', () => {
  it('greys out 15% and 20% while changes wait for the hub, or the hub is away', () => {
    const waiting: LocalOrder = { ...orderWith([LARGE]), queued: 1 };
    const reason = (tiles: ReturnType<typeof discountTiles>) =>
      tiles.map((t) => [t.code, t.disabledReason]);
    expect(reason(discountTiles(menu, waiting)).slice(0, 4)).toEqual([
      ['OTHER10', undefined],
      ['BUSINESS15', 'Needs the hub for a manager PIN'],
      ['SCHOOL15', 'Needs the hub for a manager PIN'],
      ['EMPLOYEE20', 'Needs the hub for a manager PIN'],
    ]);
    const away = discountTiles(menu, orderWith([LARGE]), { hubAway: true });
    expect(away.find((t) => t.code === 'EMPLOYEE20')?.disabledReason).toBe(
      'Needs the hub for a manager PIN',
    );
    expect(away.find((t) => t.code === 'LG2OFF')?.disabledReason).toBeUndefined();
  });

  it('on the screen: the shell’s hub-away flag greys them out', () => {
    setUp();
    renderEntry({ hubAway: true });
    fireEvent.click(screen.getByRole('button', { name: 'Discounts' }));
    const tile = within(screen.getByRole('dialog', { name: 'Discounts' })).getByRole('button', {
      name: /20% employee discount/,
    });
    expect(tile.hasAttribute('disabled')).toBe(true);
    expect(tile.textContent).toContain('Needs the hub for a manager PIN');
  });

  it('a hub that stopped answering is found before the change is queued', async () => {
    setUp();
    renderEntry();
    hub.on('GET', `/v1/orders/${ORDER_ID}`, DOWN);
    fireEvent.click(screen.getByRole('button', { name: 'Discounts' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Discounts' })).getByRole('button', {
        name: /20% employee discount/,
      }),
    );
    expect(await screen.findByText('Needs the hub for a manager PIN')).toBeTruthy();
    expect(revises()).toEqual([]);
    expect(await outbox.count()).toBe(0);
  });
});

describe('changing the pizza a coupon needs', () => {
  const removeXl = [{ type: 'LineVoided', lineId: 'xl', reason: 'removed before sending' }];

  it('offers to take the coupon off and make the change, in one batch', async () => {
    setUp(['XL3OFF'], [XL, { ...LARGE }]);
    renderEntry();
    const bin = ticket()
      .getAllByRole('button', { name: /^Remove / })
      .find((b) => (b.getAttribute('aria-label') ?? '').includes('Extra Large'));
    if (bin === undefined) throw new Error('no bin for the XL');
    fireEvent.click(bin);
    const ask = await screen.findByRole('dialog', { name: 'The discount no longer fits' });
    expect(revises()).toEqual([removeXl]);
    fireEvent.click(
      within(ask).getByRole('button', {
        name: 'Remove the $3.00 off an Extra Large pizza discount and make the change',
      }),
    );
    await waitFor(() => {
      expect(revises()).toHaveLength(2);
    });
    expect(revises()[1]).toEqual([
      { type: 'AdjustmentRemoved', adjustment: { kind: 'COUPON', code: 'XL3OFF' } },
      ...removeXl,
    ]);
    await waitFor(() => {
      expect(ticket().queryByText('$3.00 off an Extra Large pizza')).toBeNull();
    });
    expect(screen.queryByRole('dialog', { name: 'The discount no longer fits' })).toBeNull();
  });

  it('or keeps the order as it is', async () => {
    setUp(['XL3OFF'], [XL, { ...LARGE }]);
    renderEntry();
    const bin = ticket()
      .getAllByRole('button', { name: /^Remove / })
      .find((b) => (b.getAttribute('aria-label') ?? '').includes('Extra Large'));
    if (bin === undefined) throw new Error('no bin for the XL');
    fireEvent.click(bin);
    const ask = await screen.findByRole('dialog', { name: 'The discount no longer fits' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep the order as it is' }));
    expect(screen.queryByRole('dialog', { name: 'The discount no longer fits' })).toBeNull();
    expect(revises()).toEqual([removeXl]);
    expect(ticket().getByText('$3.00 off an Extra Large pizza')).toBeTruthy();
  });
});
