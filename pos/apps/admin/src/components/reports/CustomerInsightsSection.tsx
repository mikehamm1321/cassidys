import { useQuery } from '@tanstack/react-query';
import type { CustomersReport } from '@cassidys/contracts';
import { getCustomersReport } from '../../api/report-customers';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { Panel, RankBars, Stat, dollarsText, percentText } from './charts';
import { CsvButton } from './CsvButton';
import { Compared } from './Compared';

/**
 * Wave 10: who the customers are, on the Reports view (mounted only for CUSTOMER_VIEW; the
 * hub checks it too). Only customers with a record on the order are named; everyone else is
 * "no customer on the order".
 */
export function CustomerInsightsSection({ from, to }: { from: string; to: string }) {
  const report = useQuery({
    queryKey: ['customers-report', from, to],
    queryFn: () => getCustomersReport(from, to),
    retry: false,
  });
  if (report.isPending) return <p className="loading">Loading customers ...</p>;
  if (report.error !== null) {
    // Not allowed to see customers: show nothing rather than an error.
    if (report.error instanceof ApiError && report.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load customers: {describeError(report.error)}
      </div>
    );
  }
  const r = report.data;
  if (r.summary.knownOrders + r.summary.otherOrders === 0)
    return <p className="reports-empty">No customers to show on these dates.</p>;
  return <CustomersBody r={r} />;
}

function CustomersBody({ r }: { r: CustomersReport }) {
  const s = r.summary;
  const allOrders = s.knownOrders + s.otherOrders;
  const noCustomerShare = Math.round((s.otherOrders * 10_000) / allOrders);
  const f = r.frequency;
  const often = [
    { key: 'once', label: 'Once', value: f.once },
    { key: 'twice', label: 'Twice', value: f.twice },
    { key: 'three', label: '3 to 4 times', value: f.threeToFour },
    { key: 'five', label: '5 or more', value: f.fivePlus },
  ].map((row) => ({ ...row, text: String(row.value) }));
  return (
    <>
      <Panel
        id="reports-customers"
        title="Customers"
        note="Only orders with a saved customer count here. Orders without one are shown apart."
      >
        <dl className="reports-totals" aria-label="Customer figures">
          <Stat
            label="Customers who ordered"
            define="customersOrdered"
            value={String(s.customers)}
          />
          <Stat
            label="New customers"
            define="newCustomers"
            value={String(s.newCustomers)}
            foot="First order ever"
          />
          <Stat
            label="Returning customers"
            define="returningCustomers"
            value={String(s.returningCustomers)}
            foot={`${percentText(s.repeatRateBps)} came back`}
          />
          <Stat
            label="Orders with no customer"
            define="noCustomer"
            value={String(s.otherOrders)}
            foot={`${percentText(noCustomerShare)} of orders`}
          />
        </dl>
        <Compared
          comparison={r.comparison}
          items={[
            { key: 'customers', label: 'Customers' },
            { key: 'newCustomers', label: 'New' },
            { key: 'returningCustomers', label: 'Returning' },
            { key: 'knownNetCents', label: 'Their sales' },
          ]}
        />
      </Panel>

      <div className="rc-pair">
        <Panel
          id="reports-customers-best"
          title="Best customers"
          define="bestCustomers"
          actions={
            <CsvButton
              report="customers"
              file="top"
              title="Best customers"
              from={r.from}
              to={r.to}
            />
          }
          note="The 20 customers who spent the most in these dates, after discounts."
        >
          {r.top.length === 0 ? (
            <p className="muted">No saved customers ordered in these dates.</p>
          ) : (
            <div className="table-scroll">
              <table className="grid-table reports-table">
                <thead>
                  <tr>
                    <th scope="col">Customer</th>
                    <th scope="col" className="num">
                      Orders
                    </th>
                    <th scope="col" className="num">
                      Net sales
                    </th>
                    <th scope="col">Last order</th>
                  </tr>
                </thead>
                <tbody>
                  {r.top.map((c) => (
                    <tr key={c.customerId}>
                      <td>{c.name}</td>
                      <td className="num">{c.orders}</td>
                      <td className="num">{dollarsText(c.netCents)}</td>
                      <td>{c.lastOrderDate}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel
          id="reports-customers-often"
          title="How often they order"
          define="howOften"
          note="Saved customers by how many orders they placed in these dates."
        >
          <RankBars rows={often} label="Customers by number of orders" />
        </Panel>
      </div>

      <Panel
        id="reports-customers-stopped"
        title="Stopped ordering"
        define="stoppedOrdering"
        actions={
          <CsvButton
            report="customers"
            file="lapsed"
            title="Stopped ordering"
            from={r.from}
            to={r.to}
          />
        }
        note="Ordered at least twice in the 90 days before these dates, and not at all in them."
      >
        {r.lapsed === null ? (
          <p className="muted">Choose at least two weeks to see who has stopped ordering.</p>
        ) : r.lapsed.count === 0 ? (
          <p className="muted">Nobody: every regular ordered in these dates.</p>
        ) : (
          <>
            {r.lapsed.count > r.lapsed.customers.length && (
              <p className="muted">
                {r.lapsed.count} regulars stopped; the {r.lapsed.customers.length} who spent the
                most are listed.
              </p>
            )}
            <div className="table-scroll">
              <table className="grid-table reports-table">
                <thead>
                  <tr>
                    <th scope="col">Customer</th>
                    <th scope="col" className="num">
                      Orders before
                    </th>
                    <th scope="col">Last order</th>
                  </tr>
                </thead>
                <tbody>
                  {r.lapsed.customers.map((c) => (
                    <tr key={c.customerId}>
                      <td>{c.name}</td>
                      <td className="num">{c.ordersBefore}</td>
                      <td>{c.lastOrderDate}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Panel>
    </>
  );
}
