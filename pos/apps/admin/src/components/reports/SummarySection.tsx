import { Fragment, useId, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  ReportCompareMode,
  SummaryChange,
  SummaryChoiceRow,
  SummaryGroupRow,
  SummaryIngredientGroup,
  SummaryItemRow,
  SummaryReport,
  SummaryReportSection,
} from '@cassidys/contracts';
import { HubCsvButton } from './CsvButton';
import { getSummaryCsv } from '../../api/report-summary';
import { getComparedSummary } from '../../api/report-drill';
import { saveCsv } from '../../api/reports';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import {
  Delta,
  Panel,
  Stat,
  comparedWithText,
  countBeforeText,
  dollarsText,
  percentText,
} from './charts';
import { DrillValue } from './DrillDialog';
import type { DefinitionKey } from './definitions';
import { useSort } from './sort';
import './trend.css';
import './summary-detail.css';

const CHANNEL: Record<string, string> = {
  COUNTER: 'Counter',
  PHONE: 'Phone',
  AI_PHONE: 'AI phone',
  WEB: 'Web',
  MARKETPLACE: 'Marketplace',
};
const DAYPART: Record<string, string> = {
  EARLY: 'Before lunch',
  LUNCH: 'Lunch',
  AFTERNOON: 'Afternoon',
  DINNER: 'Dinner',
  LATE: 'Late',
};
const DISCOUNT_KIND: Record<string, string> = {
  COUPON: 'Coupon',
  AUTOMATIC_DEAL: 'Deal',
  COMBO: 'Combo',
  MANUAL: 'Manual',
  PRICE_RULE: 'Price rule',
};
const ORDER_TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

/** Twelfths of a pizza as whole pizzas: "2.5", "0.33", "2". */
const wholes = (twelfths: number) => (twelfths / 12).toFixed(2).replace(/\.?0+$/, '') || '0';
/** A count column: a dash for none, so the figures that matter stand out. */
const countText = (twelfths: number) => (twelfths === 0 ? '—' : wholes(twelfths));
const hundredthsText = (h: number) => (h / 100).toFixed(2);
const signed = (value: number, text: (abs: number) => string) =>
  `${value > 0 ? '+' : value < 0 ? '−' : '±'}${text(Math.abs(value))}`;

/** Which part of the summary a Reports tab shows: its figures, its sales tables or its menu tables. */
export type SummaryPart = 'overview' | 'sales' | 'menu';

/**
 * Wave 16: the business summary. The day's sales against the same number of days just before
 * (Overview tab), then where the sales came from (channel, order type, parts of the day,
 * coupons: Sales tab) and what sold (menu group, pizza, topping, item: Menu tab), each table
 * with its own CSV. Every number is the hub's (GET /v1/reports/summary); the screen only
 * formats them. Shows nothing for someone the hub does not let see it.
 */
export function SummarySection({
  from,
  to,
  part = 'overview',
  compare = 'previous',
}: {
  from: string;
  to: string;
  part?: SummaryPart;
  /** RPT-R56: what the figures are compared with (the Overview's date bar choice). */
  compare?: ReportCompareMode;
}) {
  // Only the figures depend on the comparison; the tables share the plain report.
  const mode = part === 'overview' ? compare : 'previous';
  const summary = useQuery({
    queryKey: ['summary-report', from, to, mode],
    queryFn: () => getComparedSummary(from, to, mode),
    retry: false,
  });
  if (summary.isPending) return <p className="loading">Loading the business summary…</p>;
  if (summary.error !== null) {
    if (summary.error instanceof ApiError && summary.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load the business summary: {describeError(summary.error)}
      </div>
    );
  }
  const r = summary.data;
  const days = Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86_400_000) + 1;
  const before = comparedWithText(r.compare, days);
  if (part === 'sales')
    return r.totals.orders === 0 ? null : (
      <div className="summary">
        <div className="rc-pair">
          <Channels r={r} />
          <OrderTypes r={r} />
        </div>
        <Dayparts r={r} />
        <Coupons r={r} />
      </div>
    );
  if (part === 'menu')
    return r.totals.orders === 0 ? null : (
      <div className="summary">
        <Groups r={r} />
        <Pizzas r={r} />
        <Toppings r={r} />
        <Choices r={r} />
        <Items r={r} />
      </div>
    );
  return (
    <section className="summary" aria-labelledby="summary-title">
      <div className="reports-section-head">
        <h3 id="summary-title">Business summary</h3>
      </div>
      <p className="muted rc-note">
        Net sales are after discounts, before tax and fees. Each figure is compared with {before}.
      </p>
      {!r.hadPreviousSales && (
        <p className="summary-compare muted" role="status">
          No earlier sales to compare.
        </p>
      )}
      <Figures r={r} before={before} />
      {r.totals.orders === 0 && <p className="reports-empty">Nothing sold on these dates yet.</p>}
    </section>
  );
}

function Figures({ r, before }: { r: SummaryReport; before: string }) {
  const f = r.figures;
  // The first row (net sales, orders, average ticket) is larger; the list keeps the order
  // screen readers meet, and the larger three are drawn first (CSS order). Refunds and net
  // after refunds (wave R1, Q-128) follow net sales, when the hub sends them.
  const rows: {
    label: string;
    c: SummaryChange;
    text: (n: number) => string;
    define: DefinitionKey;
    lead?: boolean;
    goodWhenUp?: boolean;
    count?: boolean;
    note?: string;
  }[] = [
    {
      label: 'Net sales',
      c: f.netCents,
      text: dollarsText,
      define: 'netSales',
      lead: true,
      // The money given back has its own tile beside this one (screen check, 2026-11-29: a
      // note under net sales said the same figure twice).
    },
    ...(f.refundCents === undefined
      ? []
      : [
          {
            label: 'Refunds',
            c: f.refundCents,
            text: dollarsText,
            define: 'refunds' as const,
            goodWhenUp: false,
          },
        ]),
    ...(f.netAfterRefundsCents === undefined
      ? []
      : [
          {
            label: 'Net after refunds',
            c: f.netAfterRefundsCents,
            text: dollarsText,
            define: 'netAfterRefunds' as const,
          },
        ]),
    { label: 'Gross sales', c: f.grossCents, text: dollarsText, define: 'grossSales' },
    {
      label: 'Discounts',
      c: f.discountCents,
      text: dollarsText,
      define: 'discounts',
      goodWhenUp: false,
    },
    { label: 'Tax', c: f.taxCents, text: dollarsText, define: 'tax' },
    { label: 'Delivery fees', c: f.deliveryFeeCents, text: dollarsText, define: 'deliveryFees' },
    { label: 'Orders', c: f.orders, text: String, define: 'orders', lead: true, count: true },
    {
      label: 'Average ticket',
      c: f.averageTicketCents,
      text: dollarsText,
      define: 'averageTicket',
      lead: true,
    },
    {
      label: 'Items per order',
      c: f.itemsPerOrderHundredths,
      text: hundredthsText,
      define: 'itemsPerOrder',
    },
  ];
  return (
    <dl className="rc-kpis summary-figures" aria-label="The day's sales">
      {rows.map((row) => {
        // A count against an average of weeks is a decimal (2.3 orders): in tenths.
        const tenths = row.count === true && row.c.beforeTenths !== undefined;
        const beforeText = row.count === true ? countBeforeText(row.c) : row.text(row.c.before);
        const changeText = tenths
          ? signed(row.c.changeTenths ?? 0, (n) => (n / 10).toFixed(1))
          : signed(row.c.change, row.text);
        return (
          <Stat
            key={row.label}
            label={row.label}
            define={row.define}
            lead={row.lead === true}
            value={row.text(row.c.now)}
            foot={
              r.hadPreviousSales || row.note !== undefined ? (
                <>
                  {row.note !== undefined && (
                    <>
                      <span className="summary-refunds">{row.note}</span>
                      {r.hadPreviousSales && <br />}
                    </>
                  )}
                  {r.hadPreviousSales && (
                    <>
                      <Delta
                        now={tenths ? row.c.now * 10 : row.c.now}
                        before={tenths ? (row.c.beforeTenths ?? 0) : row.c.before}
                        goodWhenUp={row.goodWhenUp ?? true}
                        label={`against ${before}`}
                      />
                      <br />
                      <span className="muted">
                        {changeText} against {beforeText} {before}
                      </span>
                    </>
                  )}
                </>
              ) : undefined
            }
          />
        );
      })}
    </dl>
  );
}

/** A net-sales share with its bar behind it, as the product mix shows it. */
function ShareCell({ bps }: { bps: number }) {
  return (
    <td className="num reports-share">
      <span
        className="reports-share-bar"
        aria-hidden="true"
        style={{ width: `${String(Math.max(0, Math.min(100, bps / 100)))}%` }}
      />
      <span className="reports-share-value">{percentText(bps)}</span>
    </td>
  );
}

/**
 * RPT-R56: a row's orders and net sales, each opening the orders behind them (the same list:
 * its count is the orders, its total the net).
 */
function DrillCells({
  title,
  filters,
  orders,
  netCents,
}: {
  title: string;
  filters: Parameters<typeof DrillValue>[0]['filters'];
  orders: number;
  netCents: number;
}) {
  return (
    <>
      <td className="num">
        <DrillValue title={title} filters={filters} empty={orders === 0}>
          {orders}
        </DrillValue>
      </td>
      <td className="num">
        <DrillValue title={title} filters={filters} empty={orders === 0}>
          {dollarsText(netCents)}
        </DrillValue>
      </td>
    </>
  );
}

function Num({ children }: { children: ReactNode }) {
  return (
    <th scope="col" className="num">
      {children}
    </th>
  );
}

/**
 * The Total row under channels, order types and parts of the day: the hub's own totals (its
 * orders, net sales and average ticket), never a sum worked out here. `hours` leaves a cell
 * for a table with an hours column.
 */
function TotalRow({ r, hours = false }: { r: SummaryReport; hours?: boolean }) {
  return (
    <tfoot>
      <tr>
        <th scope="row">Total</th>
        {hours && <td />}
        <td className="num">{r.totals.orders}</td>
        <td className="num">{dollarsText(r.totals.netCents)}</td>
        <td className="num">{percentText(10_000)}</td>
        <td className="num">
          {r.totals.orders === 0 ? '—' : dollarsText(r.figures.averageTicketCents.now)}
        </td>
      </tr>
    </tfoot>
  );
}

function Channels({ r }: { r: SummaryReport }) {
  const { sorted, head } = useSort(r.channels, {
    orders: (c) => c.orders,
    net: (c) => c.netCents,
    share: (c) => c.shareBps,
    average: (c) => (c.orders === 0 ? null : c.averageCents),
  });
  return (
    <Table
      r={r}
      id="summary-channels"
      title="Sales by channel"
      section="channels"
      define="byChannel"
    >
      <thead>
        <tr>
          <th scope="col">Channel</th>
          {head('orders', 'Orders')}
          {head('net', 'Net sales')}
          {head('share', 'Share')}
          {head('average', 'Average ticket')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((c) => (
          <tr key={c.channel}>
            <td>{CHANNEL[c.channel] ?? c.channel}</td>
            <DrillCells
              title={`${CHANNEL[c.channel] ?? c.channel} orders`}
              filters={{ channel: c.channel }}
              orders={c.orders}
              netCents={c.netCents}
            />
            <ShareCell bps={c.shareBps} />
            <td className="num">{c.orders === 0 ? '—' : dollarsText(c.averageCents)}</td>
          </tr>
        ))}
      </tbody>
      <TotalRow r={r} />
    </Table>
  );
}

function OrderTypes({ r }: { r: SummaryReport }) {
  const { sorted, head } = useSort(r.orderTypes, {
    orders: (c) => c.orders,
    net: (c) => c.netCents,
    share: (c) => c.shareBps,
    average: (c) => (c.orders === 0 ? null : c.averageCents),
  });
  return (
    <Table
      r={r}
      id="summary-order-types"
      title="Sales by order type"
      section="order-types"
      define="byOrderType"
    >
      <thead>
        <tr>
          <th scope="col">Order type</th>
          {head('orders', 'Orders')}
          {head('net', 'Net sales')}
          {head('share', 'Share')}
          {head('average', 'Average ticket')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((c) => (
          <tr key={c.fulfillmentType}>
            <td>{ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType}</td>
            <DrillCells
              title={`${ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType} orders`}
              filters={{ type: c.fulfillmentType }}
              orders={c.orders}
              netCents={c.netCents}
            />
            <ShareCell bps={c.shareBps} />
            <td className="num">{c.orders === 0 ? '—' : dollarsText(c.averageCents)}</td>
          </tr>
        ))}
      </tbody>
      <TotalRow r={r} />
    </Table>
  );
}

/** A price per unit: a dash when nothing was sold (the hub sends 0 then). */
const priceText = (units: number, cents: number) => (units === 0 ? '—' : dollarsText(cents));
/** Money charged for a topping or choice: a dash for none, as the count columns. */
const chargedText = (cents: number) => (cents === 0 ? '—' : dollarsText(cents));

/**
 * RPT-S1/S2: which rows of a table are open to show their breakdown. Closed rows keep their
 * breakdown in the page, hidden, so printing shows every one (summary-detail.css).
 */
function useOpenRows() {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const base = useId();
  return {
    isOpen: (key: string) => open.has(key),
    idOf: (index: number) => `${base}-detail-${String(index)}`,
    toggle: (key: string) => {
      setOpen((was) => {
        const next = new Set(was);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
  };
}

/**
 * A row's name that opens its breakdown: the whole name is the button (a large target for a
 * finger); the arrow before it is drawn by CSS, so the name reads as it is.
 */
function OpenName({
  name,
  open,
  controls,
  onToggle,
}: {
  name: string;
  open: boolean;
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="summary-open"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      {name}
    </button>
  );
}

/** The breakdown under a row, across the whole table; hidden until its row is opened. */
function DetailRow({
  id,
  open,
  span,
  children,
}: {
  id: string;
  open: boolean;
  span: number;
  children: ReactNode;
}) {
  return (
    <tr id={id} className="summary-detail" hidden={!open}>
      <td colSpan={span}>
        <div className="summary-detail-body">{children}</div>
      </td>
    </tr>
  );
}

/** One row of a group's breakdown: an order type or a size. */
interface GroupPart {
  key: string;
  label: string;
  units: number;
  unitShareBps: number;
  netCents: number;
  shareBps: number;
  averagePriceCents: number;
}

/** A menu group by order type or by size, with the shares of the group, as SelbySoft shows it. */
function GroupPartTable({
  caption,
  first,
  rows,
}: {
  caption: string;
  first: string;
  rows: readonly GroupPart[];
}) {
  return (
    <table className="grid-table reports-table summary-subtable">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">{first}</th>
          <Num>Units</Num>
          <Num>Share of the group’s units</Num>
          <Num>Net sales</Num>
          <Num>Share of the group’s sales</Num>
          <Num>Average price</Num>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => (
          <tr key={p.key}>
            <th scope="row">{p.label}</th>
            <td className="num">{p.units}</td>
            <td className="num">{percentText(p.unitShareBps)}</td>
            <td className="num">{dollarsText(p.netCents)}</td>
            <td className="num">{percentText(p.shareBps)}</td>
            <td className="num">{priceText(p.units, p.averagePriceCents)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const hasGroupDetail = (g: SummaryGroupRow) =>
  (g.byType?.length ?? 0) > 0 || (g.sizes?.length ?? 0) > 0;

function GroupDetail({ g }: { g: SummaryGroupRow }) {
  return (
    <>
      {g.byType !== undefined && g.byType.length > 0 && (
        <GroupPartTable
          caption={`${g.name} by order type`}
          first="Order type"
          rows={g.byType.map((t) => ({
            ...t,
            key: t.fulfillmentType,
            label: ORDER_TYPE[t.fulfillmentType] ?? t.fulfillmentType,
          }))}
        />
      )}
      {g.sizes !== undefined && g.sizes.length > 0 && (
        <GroupPartTable
          caption={`${g.name} by size`}
          first="Size"
          rows={g.sizes.map((s) => ({ ...s, label: s.name }))}
        />
      )}
    </>
  );
}

function Groups({ r }: { r: SummaryReport }) {
  const { sorted, head } = useSort(r.groups, {
    units: (g) => g.units,
    unitShare: (g) => g.unitShareBps,
    net: (g) => g.netCents,
    share: (g) => g.shareBps,
    average: (g) =>
      g.averagePriceCents === undefined || g.units === 0 ? null : g.averagePriceCents,
  });
  const rows = useOpenRows();
  // RPT-S1: an older hub sends neither; the table is then as it was.
  const average = r.groups.some((g) => g.averagePriceCents !== undefined);
  const detail = r.groups.some(hasGroupDetail);
  const span = average ? 6 : 5;
  return (
    <Table
      r={r}
      id="summary-groups"
      title="Menu groups"
      section="menu-groups"
      define="menuGroups"
      note={`What sold by the menu's groups. A half-and-half pizza is in its own pizza's group (build your own).${
        detail ? ' Choose a group to see it by order type and by size.' : ''
      }`}
      more={[
        ...(r.groups.some((g) => g.byType !== undefined)
          ? [
              {
                section: 'menu-group-types' as const,
                title: 'Menu groups by order type',
                label: 'By order type CSV',
              },
            ]
          : []),
        ...(r.groups.some((g) => g.sizes !== undefined)
          ? [
              {
                section: 'menu-group-sizes' as const,
                title: 'Menu groups by size',
                label: 'By size CSV',
              },
            ]
          : []),
      ]}
    >
      <thead>
        <tr>
          <th scope="col">Menu group</th>
          {head('units', 'Units')}
          {head('unitShare', 'Share of units')}
          {head('net', 'Net sales')}
          {head('share', 'Share of sales')}
          {average && head('average', 'Average price')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((g) => {
          const key = g.categoryId ?? 'other';
          const id = rows.idOf(r.groups.indexOf(g));
          const open = rows.isOpen(key);
          const opens = hasGroupDetail(g);
          return (
            <Fragment key={key}>
              <tr>
                <td>
                  {opens ? (
                    <OpenName
                      name={g.name}
                      open={open}
                      controls={id}
                      onToggle={() => {
                        rows.toggle(key);
                      }}
                    />
                  ) : (
                    g.name
                  )}
                </td>
                <td className="num">{g.units}</td>
                <td className="num">{percentText(g.unitShareBps)}</td>
                <td className="num">{dollarsText(g.netCents)}</td>
                <ShareCell bps={g.shareBps} />
                {average && (
                  <td className="num">
                    {g.averagePriceCents === undefined
                      ? '—'
                      : priceText(g.units, g.averagePriceCents)}
                  </td>
                )}
              </tr>
              {opens && (
                <DetailRow id={id} open={open} span={span}>
                  <GroupDetail g={g} />
                </DetailRow>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

/**
 * RPT-S2: a topping's or choice's times and charge by menu group, each group followed by its
 * sizes (indented), as SelbySoft's ingredient report lists them.
 */
function IngredientDetail({
  name,
  groups,
}: {
  name: string;
  groups: readonly SummaryIngredientGroup[];
}) {
  return (
    <table className="grid-table reports-table summary-subtable">
      <caption>{`${name} by menu group and size`}</caption>
      <thead>
        <tr>
          <th scope="col">Menu group and size</th>
          <Num>Times</Num>
          <Num>Charged</Num>
        </tr>
      </thead>
      <tbody>
        {groups.map((g) => (
          <Fragment key={g.categoryId ?? 'other'}>
            <tr className="summary-subgroup">
              <th scope="row">{g.name}</th>
              <td className="num">{countText(g.timesTwelfths)}</td>
              <td className="num">{chargedText(g.chargedCents)}</td>
            </tr>
            {g.sizes.map((s) => (
              <tr key={s.key} className="summary-subsize">
                <th scope="row">{s.name}</th>
                <td className="num">{countText(s.timesTwelfths)}</td>
                <td className="num">{chargedText(s.chargedCents)}</td>
              </tr>
            ))}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

function Pizzas({ r }: { r: SummaryReport }) {
  const { sorted, head } = useSort(r.specialties, {
    pizzas: (p) => p.unitsTwelfths,
    unitShare: (p) => p.unitShareBps,
    net: (p) => p.netCents,
    share: (p) => p.shareBps,
  });
  if (r.specialties.length === 0) return null;
  return (
    <Table
      r={r}
      id="summary-pizzas"
      title="Pizzas"
      section="specialties"
      define="pizzas"
      note="Each specialty and build your own. A half-and-half counts as half of each pizza (a third as a third), and its sales are shared the same way."
    >
      <thead>
        <tr>
          <th scope="col">Pizza</th>
          <th scope="col">Kind</th>
          {head('pizzas', 'Pizzas')}
          {head('unitShare', 'Share of pizzas')}
          {head('net', 'Net sales')}
          {head('share', 'Share of pizza sales')}
          <th scope="col">By size</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((p) => (
          <tr key={p.itemId}>
            <td>{p.name}</td>
            <td>{p.specialty ? 'Specialty' : 'Build your own'}</td>
            <td className="num">{wholes(p.unitsTwelfths)}</td>
            <td className="num">{percentText(p.unitShareBps)}</td>
            <td className="num">{dollarsText(p.netCents)}</td>
            <ShareCell bps={p.shareBps} />
            <td className="summary-sizes">
              {p.sizes.map((s) => `${s.name} ${wholes(s.unitsTwelfths)}`).join(' · ')}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Toppings({ r }: { r: SummaryReport }) {
  const { sorted, head } = useSort(r.ingredients, {
    times: (i) => i.timesTwelfths,
    recipe: (i) => i.recipeTwelfths,
    added: (i) => i.addedTwelfths,
    extra: (i) => i.extraTwelfths,
    light: (i) => i.lightTwelfths,
    removed: (i) => i.removedTwelfths,
    charged: (i) => i.chargedCents ?? null,
  });
  const rows = useOpenRows();
  if (r.ingredients.length === 0) return null;
  // RPT-S2: an older hub sends no charge and no breakdown; the table is then as it was.
  const charged = r.ingredients.some((i) => i.chargedCents !== undefined);
  const detail = r.ingredients.some((i) => (i.groups?.length ?? 0) > 0);
  const span = charged ? 8 : 7;
  return (
    <Table
      r={r}
      id="summary-toppings"
      title="Toppings"
      section="ingredients"
      define="toppings"
      shares={false}
      note={`Times each topping went on a pizza, in whole pizzas (a half is 0.5). In a recipe: a specialty's own topping. Added by the customer: added, swapped in, or made extra or light. Removed is counted apart.${
        charged
          ? ' Charged: the topping’s price on the orders, before discounts (a topping in a recipe is in the pizza’s price).'
          : ''
      }${detail ? ' Choose a topping to see it by menu group and size.' : ''}`}
      more={
        r.ingredients.some((i) => i.groups !== undefined)
          ? [
              {
                section: 'ingredient-sizes',
                title: 'Toppings by menu group and size',
                label: 'By group and size CSV',
              },
            ]
          : []
      }
    >
      <thead>
        <tr>
          <th scope="col">Topping</th>
          {head('times', 'Times')}
          {head('recipe', 'In a recipe')}
          {head('added', 'Added by the customer')}
          {head('extra', 'Extra')}
          {head('light', 'Light')}
          {head('removed', 'Removed')}
          {charged && head('charged', 'Charged')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((i) => {
          const id = rows.idOf(r.ingredients.indexOf(i));
          const open = rows.isOpen(i.modifierId);
          const groups = i.groups ?? [];
          return (
            <Fragment key={i.modifierId}>
              <tr>
                <td>
                  {groups.length > 0 ? (
                    <OpenName
                      name={i.name}
                      open={open}
                      controls={id}
                      onToggle={() => {
                        rows.toggle(i.modifierId);
                      }}
                    />
                  ) : (
                    i.name
                  )}
                </td>
                <td className="num">{countText(i.timesTwelfths)}</td>
                <td className="num">{countText(i.recipeTwelfths)}</td>
                <td className="num">{countText(i.addedTwelfths)}</td>
                <td className="num">{countText(i.extraTwelfths)}</td>
                <td className="num">{countText(i.lightTwelfths)}</td>
                <td className="num">{countText(i.removedTwelfths)}</td>
                {charged && <td className="num">{chargedText(i.chargedCents ?? 0)}</td>}
              </tr>
              {groups.length > 0 && (
                <DetailRow id={id} open={open} span={span}>
                  <IngredientDetail name={i.name} groups={groups} />
                </DetailRow>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

/**
 * RPT-S2: every other choice on a line (crust, sauce, cheese, a drink's flavour, a dressing, a
 * sandwich's extras and what it comes with), each opening to its menu groups and sizes. Left
 * out for an older hub (no `choices`) and when there were none.
 */
function Choices({ r }: { r: SummaryReport }) {
  const choices: readonly SummaryChoiceRow[] = r.choices ?? [];
  const { sorted, head } = useSort(choices, {
    times: (c) => c.timesTwelfths,
    default: (c) => c.defaultTwelfths,
    removed: (c) => c.removedTwelfths,
    charged: (c) => c.chargedCents,
  });
  const rows = useOpenRows();
  if (choices.length === 0) return null;
  const detail = choices.some((c) => c.groups.length > 0);
  return (
    <Table
      r={r}
      id="summary-choices"
      title="Other choices"
      section="choices"
      define="otherChoices"
      shares={false}
      note={`Every choice on an item that is not a pizza topping, in whole items (a half is 0.5). Came with it: the item's own choice, left as it comes; it is part of the times. Taken off is counted apart. Charged is before discounts.${
        detail ? ' Choose one to see it by menu group and size.' : ''
      }`}
    >
      <thead>
        <tr>
          <th scope="col">Choice</th>
          {head('times', 'Times')}
          {head('default', 'Came with it')}
          {head('removed', 'Taken off')}
          {head('charged', 'Charged')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((c) => {
          const id = rows.idOf(choices.indexOf(c));
          const open = rows.isOpen(c.modifierId);
          return (
            <Fragment key={c.modifierId}>
              <tr>
                <td>
                  {c.groups.length > 0 ? (
                    <OpenName
                      name={c.name}
                      open={open}
                      controls={id}
                      onToggle={() => {
                        rows.toggle(c.modifierId);
                      }}
                    />
                  ) : (
                    c.name
                  )}
                </td>
                <td className="num">{countText(c.timesTwelfths)}</td>
                <td className="num">{countText(c.defaultTwelfths)}</td>
                <td className="num">{countText(c.removedTwelfths)}</td>
                <td className="num">{chargedText(c.chargedCents)}</td>
              </tr>
              {c.groups.length > 0 && (
                <DetailRow id={id} open={open} span={5}>
                  <IngredientDetail name={c.name} groups={c.groups} />
                </DetailRow>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

/** "11:00" → "11 AM", "21:30" → "9:30 PM". */
function clockText(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}${m === 0 ? '' : `:${String(m).padStart(2, '0')}`} ${h < 12 ? 'AM' : 'PM'}`;
}

function Dayparts({ r }: { r: SummaryReport }) {
  const rows = r.dayparts.filter((d) => d.daypart !== 'EARLY' || d.orders > 0);
  const { sorted, head } = useSort(rows, {
    orders: (d) => d.orders,
    net: (d) => d.netCents,
    share: (d) => d.shareBps,
    average: (d) => (d.orders === 0 ? null : d.averageCents),
  });
  return (
    <Table
      r={r}
      id="summary-dayparts"
      title="Parts of the day"
      section="dayparts"
      define="dayparts"
      note="By the time each order was sent. Late runs until the business day ends."
    >
      <thead>
        <tr>
          <th scope="col">Part of the day</th>
          <th scope="col">Hours</th>
          {head('orders', 'Orders')}
          {head('net', 'Net sales')}
          {head('share', 'Share')}
          {head('average', 'Average ticket')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((d) => (
          <tr key={d.daypart}>
            <td>{DAYPART[d.daypart] ?? d.daypart}</td>
            <td>
              {clockText(d.startsAt)} to {d.daypart === 'LATE' ? 'close' : clockText(d.endsAt)}
            </td>
            <td className="num">{d.orders}</td>
            <td className="num">{dollarsText(d.netCents)}</td>
            <ShareCell bps={d.shareBps} />
            <td className="num">{d.orders === 0 ? '—' : dollarsText(d.averageCents)}</td>
          </tr>
        ))}
      </tbody>
      <TotalRow r={r} hours />
    </Table>
  );
}

function Coupons({ r }: { r: SummaryReport }) {
  const { sorted, head } = useSort(r.coupons, {
    uses: (c) => c.uses,
    given: (c) => c.discountCents,
    net: (c) => c.netCents,
    average: (c) => c.averageCents,
    without: (c) => c.averageWithoutCents,
  });
  if (r.coupons.length === 0) return null;
  return (
    <Table
      r={r}
      id="summary-coupons"
      title="Coupons and discounts"
      section="coupons"
      define="coupons"
      shares={false}
      note="Each coupon or discount: how often it was used, what it gave away, and the average ticket of the orders that used it against the orders that did not."
    >
      <thead>
        <tr>
          <th scope="col">Coupon or discount</th>
          <th scope="col">Kind</th>
          {head('uses', 'Times used')}
          {head('given', 'Discount given')}
          {head('net', 'Sales with it')}
          {head('average', 'Average with it')}
          {head('without', 'Average without')}
        </tr>
      </thead>
      <tbody>
        {sorted.map((c) => (
          <tr key={`${c.kind} ${c.label}`}>
            <td>{c.label}</td>
            <td>{DISCOUNT_KIND[c.kind] ?? c.kind}</td>
            <td className="num">{c.uses}</td>
            <td className="num">{dollarsText(c.discountCents)}</td>
            <td className="num">{dollarsText(c.netCents)}</td>
            <td className="num">{dollarsText(c.averageCents)}</td>
            <td className="num">
              {c.averageWithoutCents === null ? '—' : dollarsText(c.averageWithoutCents)}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

type ItemSort = 'units' | 'net';

function Items({ r }: { r: SummaryReport }) {
  const [sort, setSort] = useState<ItemSort>('net');
  const rows = [...r.items].sort(byItem(sort));
  const header = (key: ItemSort, label: string) => (
    <th scope="col" className="num" aria-sort={sort === key ? 'descending' : 'none'}>
      <button
        type="button"
        className={`summary-sort${sort === key ? ' summary-sort-on' : ''}`}
        onClick={() => {
          setSort(key);
        }}
      >
        {label}
      </button>
    </th>
  );
  return (
    <Table
      r={r}
      id="summary-items"
      title="Items"
      section="items"
      define="items"
      note="Every item and size. Choose Units or Net sales to rank by it."
    >
      <thead>
        <tr>
          <th scope="col">Item</th>
          <th scope="col">Size</th>
          {header('units', 'Units')}
          <Num>Share of units</Num>
          {header('net', 'Net sales')}
          <Num>Share of sales</Num>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => (
          <tr key={`${p.itemId} ${p.variantId} ${p.itemName}`}>
            <td>{p.itemName}</td>
            <td>{p.variantName}</td>
            <td className="num">{p.quantity}</td>
            <td className="num">{percentText(p.unitShareBps)}</td>
            <td className="num">{dollarsText(p.netCents)}</td>
            <ShareCell bps={p.shareBps} />
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function byItem(sort: ItemSort) {
  return (a: SummaryItemRow, b: SummaryItemRow) =>
    (sort === 'units'
      ? b.quantity - a.quantity || b.netCents - a.netCents
      : b.netCents - a.netCents || b.quantity - a.quantity) ||
    a.itemName.localeCompare(b.itemName) ||
    a.variantName.localeCompare(b.variantName);
}

/** A summary table in its panel, with its CSV download. */
function Table({
  r,
  id,
  title,
  section,
  note,
  define,
  shares = true,
  more = [],
  children,
}: {
  r: SummaryReport;
  id: string;
  title: string;
  section: SummaryReportSection;
  note?: string;
  define?: DefinitionKey;
  /** The table has a share column: say that rounded shares may not add to 100%. */
  shares?: boolean;
  /** RPT-S1/S2: the table's breakdowns as their own CSV files, each with its own button. */
  more?: readonly { section: SummaryReportSection; title: string; label: string }[];
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <Panel
      id={id}
      title={title}
      note={note}
      define={define}
      actions={
        <>
          <button
            type="button"
            className="btn btn-small btn-csv"
            disabled={busy}
            aria-label={`Download ${title} as CSV`}
            onClick={() => {
              setBusy(true);
              setError(undefined);
              getSummaryCsv(section, r.from, r.to)
                .then((text) => {
                  saveCsv(text, `${section}-${r.from}-to-${r.to}.csv`);
                })
                .catch((cause: unknown) => {
                  setError(describeError(cause));
                })
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {busy ? 'Preparing…' : 'Download CSV'}
          </button>
          {more.map((m) => (
            <HubCsvButton
              key={m.section}
              title={m.title}
              label={m.label}
              fileName={`${m.section}-${r.from}-to-${r.to}.csv`}
              load={() => getSummaryCsv(m.section, r.from, r.to)}
            />
          ))}
        </>
      }
    >
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          Could not download: {error}
        </div>
      )}
      <div className="table-scroll">
        <table className="grid-table reports-table">{children}</table>
      </div>
      {shares && (
        <p className="muted summary-share-note">
          Shares are rounded, so they may not add up to exactly 100%.
        </p>
      )}
    </Panel>
  );
}
