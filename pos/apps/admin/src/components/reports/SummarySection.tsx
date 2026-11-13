import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  SummaryChange,
  SummaryItemRow,
  SummaryReport,
  SummaryReportSection,
} from '@cassidys/contracts';
import { getSummaryCsv, getSummaryReport } from '../../api/report-summary';
import { saveCsv } from '../../api/reports';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { Delta, Panel, Stat, dollarsText, percentText } from './charts';
import './trend.css';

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

/**
 * Wave 16: the business summary, first on the Reports view. The day's sales against the
 * same number of days just before, then where the sales came from (channel, order type) and
 * what sold (menu group, pizza, topping, item), each table with its own CSV. Every number
 * is the hub's (GET /v1/reports/summary); the screen only formats them. Shows nothing for
 * someone the hub does not let see it.
 */
export function SummarySection({ from, to }: { from: string; to: string }) {
  const summary = useQuery({
    queryKey: ['summary-report', from, to],
    queryFn: () => getSummaryReport(from, to),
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
  const before = days === 1 ? 'the day before' : `the ${String(days)} days before`;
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
      {r.totals.orders === 0 ? (
        <p className="reports-empty">Nothing sold on these dates yet.</p>
      ) : (
        <>
          <div className="rc-pair">
            <Channels r={r} />
            <OrderTypes r={r} />
          </div>
          <Dayparts r={r} />
          <Groups r={r} />
          <Pizzas r={r} />
          <Toppings r={r} />
          <Items r={r} />
          <Coupons r={r} />
        </>
      )}
    </section>
  );
}

function Figures({ r, before }: { r: SummaryReport; before: string }) {
  const f = r.figures;
  const rows: {
    label: string;
    c: SummaryChange;
    text: (n: number) => string;
    strong?: boolean;
    goodWhenUp?: boolean;
  }[] = [
    { label: 'Net sales', c: f.netCents, text: dollarsText, strong: true },
    { label: 'Gross sales', c: f.grossCents, text: dollarsText },
    { label: 'Discounts', c: f.discountCents, text: dollarsText, goodWhenUp: false },
    { label: 'Tax', c: f.taxCents, text: dollarsText },
    { label: 'Delivery fees', c: f.deliveryFeeCents, text: dollarsText },
    { label: 'Orders', c: f.orders, text: String },
    { label: 'Average ticket', c: f.averageTicketCents, text: dollarsText },
    { label: 'Items per order', c: f.itemsPerOrderHundredths, text: hundredthsText },
  ];
  return (
    <dl className="reports-totals summary-figures" aria-label="The day's sales">
      {rows.map((row) => (
        <Stat
          key={row.label}
          label={row.label}
          value={row.text(row.c.now)}
          foot={
            r.hadPreviousSales ? (
              <>
                <Delta
                  now={row.c.now}
                  before={row.c.before}
                  goodWhenUp={row.goodWhenUp ?? true}
                  label={`against ${before}`}
                />
                <br />
                <span className="muted">
                  {signed(row.c.change, row.text)} against {row.text(row.c.before)} {before}
                </span>
              </>
            ) : undefined
          }
        />
      ))}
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

function Num({ children }: { children: ReactNode }) {
  return (
    <th scope="col" className="num">
      {children}
    </th>
  );
}

function Channels({ r }: { r: SummaryReport }) {
  return (
    <Table r={r} id="summary-channels" title="Sales by channel" section="channels">
      <thead>
        <tr>
          <th scope="col">Channel</th>
          <Num>Orders</Num>
          <Num>Net sales</Num>
          <Num>Share</Num>
          <Num>Average ticket</Num>
        </tr>
      </thead>
      <tbody>
        {r.channels.map((c) => (
          <tr key={c.channel}>
            <td>{CHANNEL[c.channel] ?? c.channel}</td>
            <td className="num">{c.orders}</td>
            <td className="num">{dollarsText(c.netCents)}</td>
            <ShareCell bps={c.shareBps} />
            <td className="num">{c.orders === 0 ? '—' : dollarsText(c.averageCents)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function OrderTypes({ r }: { r: SummaryReport }) {
  return (
    <Table r={r} id="summary-order-types" title="Sales by order type" section="order-types">
      <thead>
        <tr>
          <th scope="col">Order type</th>
          <Num>Orders</Num>
          <Num>Net sales</Num>
          <Num>Share</Num>
          <Num>Average ticket</Num>
        </tr>
      </thead>
      <tbody>
        {r.orderTypes.map((c) => (
          <tr key={c.fulfillmentType}>
            <td>{ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType}</td>
            <td className="num">{c.orders}</td>
            <td className="num">{dollarsText(c.netCents)}</td>
            <ShareCell bps={c.shareBps} />
            <td className="num">{c.orders === 0 ? '—' : dollarsText(c.averageCents)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Groups({ r }: { r: SummaryReport }) {
  return (
    <Table
      r={r}
      id="summary-groups"
      title="Menu groups"
      section="menu-groups"
      note="What sold by the menu's groups. A half-and-half pizza is in its own pizza's group (build your own)."
    >
      <thead>
        <tr>
          <th scope="col">Menu group</th>
          <Num>Units</Num>
          <Num>Share of units</Num>
          <Num>Net sales</Num>
          <Num>Share of sales</Num>
        </tr>
      </thead>
      <tbody>
        {r.groups.map((g) => (
          <tr key={g.categoryId ?? 'other'}>
            <td>{g.name}</td>
            <td className="num">{g.units}</td>
            <td className="num">{percentText(g.unitShareBps)}</td>
            <td className="num">{dollarsText(g.netCents)}</td>
            <ShareCell bps={g.shareBps} />
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Pizzas({ r }: { r: SummaryReport }) {
  if (r.specialties.length === 0) return null;
  return (
    <Table
      r={r}
      id="summary-pizzas"
      title="Pizzas"
      section="specialties"
      note="Each specialty and build your own. A half-and-half counts as half of each pizza (a third as a third), and its sales are shared the same way."
    >
      <thead>
        <tr>
          <th scope="col">Pizza</th>
          <th scope="col">Kind</th>
          <Num>Pizzas</Num>
          <Num>Share of pizzas</Num>
          <Num>Net sales</Num>
          <Num>Share of pizza sales</Num>
          <th scope="col">By size</th>
        </tr>
      </thead>
      <tbody>
        {r.specialties.map((p) => (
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
  if (r.ingredients.length === 0) return null;
  return (
    <Table
      r={r}
      id="summary-toppings"
      title="Toppings"
      section="ingredients"
      shares={false}
      note="Times each topping went on a pizza, in whole pizzas (a half is 0.5). In a recipe: a specialty's own topping. Added by the customer: added, swapped in, or made extra or light. Removed is counted apart."
    >
      <thead>
        <tr>
          <th scope="col">Topping</th>
          <Num>Times</Num>
          <Num>In a recipe</Num>
          <Num>Added by the customer</Num>
          <Num>Extra</Num>
          <Num>Light</Num>
          <Num>Removed</Num>
        </tr>
      </thead>
      <tbody>
        {r.ingredients.map((i) => (
          <tr key={i.modifierId}>
            <td>{i.name}</td>
            <td className="num">{countText(i.timesTwelfths)}</td>
            <td className="num">{countText(i.recipeTwelfths)}</td>
            <td className="num">{countText(i.addedTwelfths)}</td>
            <td className="num">{countText(i.extraTwelfths)}</td>
            <td className="num">{countText(i.lightTwelfths)}</td>
            <td className="num">{countText(i.removedTwelfths)}</td>
          </tr>
        ))}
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
  return (
    <Table
      r={r}
      id="summary-dayparts"
      title="Parts of the day"
      section="dayparts"
      note="By the time each order was sent. Late runs until the business day ends."
    >
      <thead>
        <tr>
          <th scope="col">Part of the day</th>
          <th scope="col">Hours</th>
          <Num>Orders</Num>
          <Num>Net sales</Num>
          <Num>Share</Num>
          <Num>Average ticket</Num>
        </tr>
      </thead>
      <tbody>
        {rows.map((d) => (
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
    </Table>
  );
}

function Coupons({ r }: { r: SummaryReport }) {
  if (r.coupons.length === 0) return null;
  return (
    <Table
      r={r}
      id="summary-coupons"
      title="Coupons and discounts"
      section="coupons"
      shares={false}
      note="Each coupon or discount: how often it was used, what it gave away, and the average ticket of the orders that used it against the orders that did not."
    >
      <thead>
        <tr>
          <th scope="col">Coupon or discount</th>
          <th scope="col">Kind</th>
          <Num>Times used</Num>
          <Num>Discount given</Num>
          <Num>Sales with it</Num>
          <Num>Average with it</Num>
          <Num>Average without</Num>
        </tr>
      </thead>
      <tbody>
        {r.coupons.map((c) => (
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
  shares = true,
  children,
}: {
  r: SummaryReport;
  id: string;
  title: string;
  section: SummaryReportSection;
  note?: string;
  /** The table has a share column: say that rounded shares may not add to 100%. */
  shares?: boolean;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <Panel
      id={id}
      title={title}
      note={note}
      actions={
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
