import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AiDiscrepancy,
  AiOrderReviewRow,
  AiReviewLine,
  AiReviewOutcome,
} from '@cassidys/contracts';
import {
  getAiReview,
  getAiReviewDetail,
  getTranscriptSettings,
  saveTranscriptSettings,
} from '../api/ai-review';
import { addDays, businessDate } from '../api/reports';
import { dollars } from '../model/money';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedWork } from '../state/unsaved';

const OUTCOME: Record<AiReviewOutcome, string> = {
  ACCEPTED_UNCHANGED: 'Sent as taken',
  ACCEPTED_CHANGED: 'Sent with changes',
  REJECTED: 'Rejected by staff',
  CANCELLED_BY_CALLER: 'Cancelled by caller',
  WAITING: 'Not sent yet',
};
const ORDER_TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};
const CHANGE: Record<string, string> = {
  ITEM: 'item',
  SIZE: 'size',
  OPTIONS: 'toppings or options',
  QUANTITY: 'quantity',
  NOTE: 'note',
};
const KIND_LABEL: Record<string, string> = {
  LINE_ADDED: 'added',
  LINE_REMOVED: 'removed',
  LINE_CHANGED: 'changed',
  ORDER_TYPE_CHANGED: 'order type',
  TOTAL_CHANGED: 'total',
};

const time = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

function describeLine(l: AiReviewLine): string {
  const options = l.options.length > 0 ? `: ${l.options.join(', ')}` : '';
  const note = l.note === undefined ? '' : ` (note: ${l.note})`;
  return `${String(l.quantity)} × ${l.size} ${l.name}${options}${note}`;
}

export function describeDiscrepancy(d: AiDiscrepancy): string {
  switch (d.kind) {
    case 'LINE_ADDED':
      return `Staff added ${describeLine(d.line)}`;
    case 'LINE_REMOVED':
      return `Staff removed ${describeLine(d.line)}`;
    case 'LINE_CHANGED':
      return `Staff changed the ${d.changes.map((c) => CHANGE[c] ?? c).join(', ')}: ${describeLine(d.before)} → ${describeLine(d.after)}`;
    case 'ORDER_TYPE_CHANGED':
      return `Order type ${ORDER_TYPE[d.before] ?? d.before} → ${ORDER_TYPE[d.after] ?? d.after}`;
    case 'TOTAL_CHANGED':
      return `Total ${dollars(d.beforeCents)} → ${dollars(d.afterCents)}`;
  }
}

function changeSummary(row: AiOrderReviewRow): string {
  const parts = Object.entries(row.discrepancyCounts).map(
    ([kind, n]) => `${String(n)} ${KIND_LABEL[kind] ?? kind}`,
  );
  return parts.length === 0 ? '—' : parts.join(', ');
}

/**
 * M7-T11: how the AI phone agent's orders went. Each order: sent as taken, sent with
 * changes, rejected or cancelled, with what staff changed; one order's call transcript with
 * personal and payment details removed (each read is logged). Managers and the owner.
 */
export function AiReviewTab({
  now = () => new Date(),
  canChangeSettings = false,
}: {
  now?: () => Date;
  /** The transcript switch is a privacy setting (CUSTOMER_PRIVACY). */
  canChangeSettings?: boolean;
}) {
  const today = businessDate(now());
  const [from, setFrom] = useState(addDays(today, -6));
  const [to, setTo] = useState(today);
  const [open, setOpen] = useState<string | undefined>(undefined);
  const valid = from !== '' && to !== '' && from <= to;
  const list = useQuery({
    queryKey: ['ai-review', from, to],
    queryFn: () => getAiReview(from, to),
    enabled: valid,
    retry: false,
  });

  return (
    <section className="reports" aria-labelledby="ai-review-title">
      <div className="reports-head">
        <h2 id="ai-review-title">AI phone calls</h2>
        <p className="muted">
          Orders the phone agent took, by business date, and what staff changed before sending them
          to the kitchen.
        </p>
      </div>
      <TranscriptSettings canChange={canChangeSettings} />
      <div className="reports-range" role="group" aria-label="Dates">
        <label className="reports-date">
          From
          <input
            type="date"
            value={from}
            max={to}
            onChange={(e) => {
              setFrom(e.target.value);
            }}
          />
        </label>
        <label className="reports-date">
          To
          <input
            type="date"
            value={to}
            min={from}
            onChange={(e) => {
              setTo(e.target.value);
            }}
          />
        </label>
      </div>
      {!valid && (
        <div className="banner banner-error" role="alert">
          The start date must be on or before the end date.
        </div>
      )}
      {valid && list.isPending && <p className="loading">Loading AI orders…</p>}
      {list.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load AI orders: {describeError(list.error)}
        </div>
      )}
      {list.data !== undefined && (
        <>
          <dl className="reports-totals" aria-label="AI order counts">
            <div>
              <dt>Sent as taken</dt>
              <dd>{list.data.counts.acceptedUnchanged}</dd>
            </div>
            <div>
              <dt>Sent with changes</dt>
              <dd>{list.data.counts.acceptedChanged}</dd>
            </div>
            <div>
              <dt>Rejected</dt>
              <dd>{list.data.counts.rejected}</dd>
            </div>
            <div>
              <dt>Cancelled by caller</dt>
              <dd>{list.data.counts.cancelledByCaller}</dd>
            </div>
            <div>
              <dt>Not sent yet</dt>
              <dd>{list.data.counts.waiting}</dd>
            </div>
          </dl>
          {list.data.truncated && (
            <p className="banner banner-info" role="status">
              Only the newest {list.data.orders.length} orders are shown. Pick fewer days.
            </p>
          )}
          {list.data.orders.length === 0 ? (
            <p className="muted">No AI phone orders on these dates.</p>
          ) : (
            <table className="grid-table reports-table" aria-label="AI orders">
              <thead>
                <tr>
                  <th scope="col">Called</th>
                  <th scope="col">Order</th>
                  <th scope="col">Result</th>
                  <th scope="col">Changes</th>
                  <th scope="col">Agent total</th>
                  <th scope="col">Sent total</th>
                  <th scope="col">Transcript</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {list.data.orders.map((row) => (
                  <tr key={row.orderId}>
                    <td>{time(row.calledAt)}</td>
                    <td>{row.displayNumber === null ? '—' : `#${String(row.displayNumber)}`}</td>
                    <td>{OUTCOME[row.outcome]}</td>
                    <td>{changeSummary(row)}</td>
                    <td>{row.agentTotalCents === null ? '—' : dollars(row.agentTotalCents)}</td>
                    <td>{row.sentTotalCents === null ? '—' : dollars(row.sentTotalCents)}</td>
                    <td>{row.hasTranscript ? 'Yes' : 'No'}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-expanded={open === row.orderId}
                        aria-label={`Details for the call at ${time(row.calledAt)}`}
                        onClick={() => {
                          setOpen(open === row.orderId ? undefined : row.orderId);
                        }}
                      >
                        {open === row.orderId ? 'Close' : 'Details'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
      {open !== undefined && <AiOrderDetail orderId={open} />}
    </section>
  );
}

function AiOrderDetail({ orderId }: { orderId: string }) {
  // Never cached between views: each look at a transcript is a logged read.
  const detail = useQuery({
    queryKey: ['ai-review-detail', orderId],
    queryFn: () => getAiReviewDetail(orderId),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  return (
    <section className="reports-section" aria-label="AI order details">
      {detail.isPending && <p className="loading">Loading the order…</p>}
      {detail.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the order: {describeError(detail.error)}
        </div>
      )}
      {detail.data !== undefined && (
        <>
          <div className="reports-section-head">
            <h3>
              {OUTCOME[detail.data.order.outcome]}
              {detail.data.order.displayNumber !== null &&
                ` · order #${String(detail.data.order.displayNumber)}`}
            </h3>
          </div>
          <h4>What changed</h4>
          {detail.data.discrepancies.length === 0 ? (
            <p className="muted">
              {detail.data.order.outcome === 'ACCEPTED_UNCHANGED'
                ? 'Nothing: staff sent it as the agent took it.'
                : 'Nothing to compare: the order was not sent to the kitchen.'}
            </p>
          ) : (
            <ul aria-label="Changes">
              {detail.data.discrepancies.map((d, i) => (
                <li key={i}>{describeDiscrepancy(d)}</li>
              ))}
            </ul>
          )}
          <h4>
            As the agent took it (
            {ORDER_TYPE[detail.data.agentOrderType] ?? detail.data.agentOrderType})
          </h4>
          <ul aria-label="As the agent took it">
            {detail.data.agentLines.map((l, i) => (
              <li key={i}>{describeLine(l)}</li>
            ))}
          </ul>
          {detail.data.sentLines !== null && (
            <>
              <h4>
                As staff sent it (
                {ORDER_TYPE[detail.data.sentOrderType ?? ''] ?? detail.data.sentOrderType})
              </h4>
              <ul aria-label="As staff sent it">
                {detail.data.sentLines.map((l, i) => (
                  <li key={i}>{describeLine(l)}</li>
                ))}
              </ul>
            </>
          )}
          <h4>Call transcript</h4>
          {detail.data.transcript === null ? (
            <p className="muted">No transcript kept for this call.</p>
          ) : (
            <>
              <p className="muted">
                Card, phone, email, address and other numbers were removed before it was kept. It is
                deleted after {time(detail.data.transcript.deleteAfter)}.
              </p>
              <ol aria-label="Call transcript" className="timeclock-shifts">
                {detail.data.transcript.lines.map((l, i) => (
                  <li key={i}>
                    <strong>{l.speaker === 'CALLER' ? 'Caller' : 'Agent'}:</strong> {l.text}
                  </li>
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </section>
  );
}

function TranscriptSettings({ canChange }: { canChange: boolean }) {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: ['ai-transcript-settings'],
    queryFn: getTranscriptSettings,
    retry: false,
  });
  const [editing, setEditing] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [days, setDays] = useState('30');
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // Changed from what the hub has (switched back is not a change); Save and Cancel close it.
  const loaded = settings.data;
  useUnsavedWork(
    editing &&
      loaded !== undefined &&
      (enabled !== loaded.enabled || days.trim() !== String(loaded.retentionDays))
      ? 'the call transcript setting'
      : undefined,
  );

  if (settings.data === undefined)
    return settings.error === null ? null : (
      <div className="banner banner-error" role="alert">
        Could not load the transcript setting: {describeError(settings.error)}
      </div>
    );
  const current = settings.data;
  const save = () => {
    const n = /^\d{1,2}$/.test(days.trim()) ? Number(days.trim()) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 90) {
      setError('Keep transcripts for 1 to 90 days');
      return;
    }
    setBusy(true);
    setError(undefined);
    saveTranscriptSettings({ enabled, retentionDays: n })
      .then(async () => {
        await client.invalidateQueries({ queryKey: ['ai-transcript-settings'] });
        setEditing(false);
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <div className="reports-section" aria-label="Call transcripts setting">
      <p role="status">
        {current.enabled
          ? `Call transcripts are kept for ${String(current.retentionDays)} days, with personal and card details removed.`
          : 'Call transcripts are off: the hub does not keep them.'}
        {canChange && !editing && (
          <>
            {' '}
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                setEnabled(current.enabled);
                setDays(String(current.retentionDays));
                setEditing(true);
              }}
            >
              Change
            </button>
          </>
        )}
      </p>
      {editing && (
        <form
          aria-label="Change the transcript setting"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <p className="muted">
            Keeping call transcripts is the owner&rsquo;s decision: callers may need to be told the
            call is recorded.
          </p>
          <label className="reports-date">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => {
                setEnabled(e.target.checked);
              }}
            />{' '}
            Keep call transcripts
          </label>
          <label className="reports-date">
            Days to keep them (1 to 90)
            <input
              type="text"
              inputMode="numeric"
              value={days}
              onChange={(e) => {
                setDays(e.target.value);
              }}
            />
          </label>
          {error !== undefined && (
            <div className="banner banner-error" role="alert">
              {error}
            </div>
          )}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>{' '}
          <button
            type="button"
            className="btn"
            onClick={() => {
              setEditing(false);
              setError(undefined);
            }}
          >
            Cancel
          </button>
        </form>
      )}
    </div>
  );
}
