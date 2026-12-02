import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { OverviewItem, OverviewReport, OverviewTab } from '@cassidys/contracts';
import { getOverviewReport } from '../../api/report-overview';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { Delta, Stat, minutesText, percentText } from './charts';
import { REPORT_TABS } from './tabs';

/** What a tab is called on its button ("Open Kitchen"). */
const tabLabel = (tab: OverviewTab) => REPORT_TABS.find((t) => t.key === tab)?.label ?? tab;

/**
 * Open a report tab through the address bar (`?tab=`, keeping the dates), as a tab button
 * does: a step in the browser's history, so Back returns to the Overview. The Reports view
 * reads the address again on `popstate`, which is sent here as the browser sends it on Back.
 */
function openTab(tab: OverviewTab): void {
  const q = new URLSearchParams(window.location.search);
  q.set('tab', tab);
  window.history.pushState(
    null,
    '',
    `${window.location.pathname}?${q.toString()}${window.location.hash}`,
  );
  window.dispatchEvent(new PopStateEvent('popstate'));
  document.getElementById(`reports-tab-${tab}`)?.focus();
}

/**
 * RPT-O (audit G9): under the Overview's headline figures, the late-delivery, kitchen and
 * (for the owner) labor figures, then "Needs a look": the hub's fixed rules that fired for
 * these dates, each a sentence with a warning mark and a button to the tab behind it. Every
 * number and sentence is the hub's (GET /v1/reports/overview); the screen only formats them.
 * Shows nothing for someone the hub does not let see it, or a hub without the Overview yet.
 */
export function OverviewNeedsALook({ from, to }: { from: string; to: string }) {
  const overview = useQuery({
    queryKey: ['overview-report', from, to],
    queryFn: () => getOverviewReport(from, to),
    retry: false,
  });
  if (overview.isPending) return <p className="loading">Loading what needs a look…</p>;
  if (overview.error !== null) {
    if (
      overview.error instanceof ApiError &&
      (overview.error.status === 403 || overview.error.status === 404)
    )
      return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load what needs a look: {describeError(overview.error)}
      </div>
    );
  }
  const r = overview.data;
  return (
    <>
      <Tiles r={r} />
      <section className="reports-section overview-look" aria-labelledby="overview-look-title">
        <div className="reports-section-head">
          <h3 id="overview-look-title">Needs a look</h3>
        </div>
        {r.needsALook.length === 0 ? (
          <p className="reports-empty" role="status">
            <span aria-hidden="true">✓ </span>Nothing needs a look for these dates.
          </p>
        ) : (
          <ul className="overview-look-list">
            {r.needsALook.map((item) => (
              <LookItem key={item.key} item={item} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function LookItem({ item }: { item: OverviewItem }) {
  const id = useId();
  return (
    <li className="overview-look-item">
      <p id={id}>
        <span className="overview-look-mark" aria-hidden="true">
          ⚠{' '}
        </span>
        <strong>Check: </strong>
        {item.sentence}
      </p>
      <button
        type="button"
        className="btn btn-small"
        aria-describedby={id}
        onClick={() => {
          openTab(item.tab);
        }}
      >
        Open {tabLabel(item.tab)}
      </button>
    </li>
  );
}

/** The figures the business summary does not show: late deliveries, the kitchen, labor. */
function Tiles({ r }: { r: OverviewReport }) {
  const late = r.lateDeliveries;
  const days = Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86_400_000) + 1;
  const before = days === 1 ? 'the day before' : `the ${String(days)} days before`;
  const labor = r.labor;
  return (
    <dl className="rc-kpis overview-tiles" aria-label="Service and labor">
      <Stat
        label="Late deliveries"
        value={late === null ? '—' : String(late.late)}
        foot={
          late === null ? (
            <span className="muted">No deliveries on these dates.</span>
          ) : (
            <>
              <span className="muted">
                {late.deliveries === 0
                  ? 'None delivered yet'
                  : `of ${String(late.deliveries)} delivered (${percentText(late.lateBps)})`}
                , over {late.thresholdMinutes} minutes from sent to delivered
              </span>
              {r.hadPreviousSales && (
                <>
                  <br />
                  <Delta
                    now={late.change.now}
                    before={late.change.before}
                    goodWhenUp={false}
                    label={`against ${before}`}
                  />
                </>
              )}
            </>
          )
        }
      />
      <Stat
        label="Kitchen, 9 in 10 ready within"
        define="kitchenTime"
        value={r.kitchen.p90Seconds === null ? '—' : minutesText(r.kitchen.p90Seconds / 60)}
        foot={
          r.kitchen.p90Seconds === null ? (
            <span className="muted">Nothing timed on these dates.</span>
          ) : r.kitchen.change === null ? undefined : (
            <Delta
              now={r.kitchen.change.now}
              before={r.kitchen.change.before}
              goodWhenUp={false}
              label={`against ${before}`}
            />
          )
        }
      />
      {labor !== undefined && (
        <Stat
          label="Labor % of net sales"
          define="labor"
          value={labor.status === 'MEASURED' ? percentText(labor.laborBps) : '—'}
          foot={
            labor.status === 'RANGE_TOO_LONG' ? (
              <span className="muted">
                Labor is worked out for at most {labor.maxDays} days. Choose fewer dates.
              </span>
            ) : (
              <span className="muted">
                {labor.laborBps === null ? (
                  'No sales to compare with. '
                ) : labor.laborBps > labor.targetBps ? (
                  <>
                    <span aria-hidden="true">▲ </span>Above the target.{' '}
                  </>
                ) : labor.missingRates.length > 0 ? (
                  // Some hours have no pay rate: the figure is too low to call it on target.
                  'Not everyone is costed. '
                ) : (
                  <>
                    <span aria-hidden="true">✓ </span>At or under the target.{' '}
                  </>
                )}
                Target {percentText(labor.targetBps)}.
                {labor.missingRates.length > 0 &&
                  ` No pay rate for ${labor.missingRates.join(', ')}: not costed.`}
                {labor.openShifts > 0 && ` ${String(labor.openShifts)} still clocked in.`}
              </span>
            )
          }
        />
      )}
    </dl>
  );
}
