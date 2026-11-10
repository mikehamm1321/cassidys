import { useCallback, useEffect, useRef, useState } from 'react';
import type { DispatchOrder, DispatchRunDetail } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { feed, HubError, mine, send, STAFF, type Session } from './api';
import {
  clearPending,
  pendingPrefix,
  readPending,
  savePending,
  type DriverCommand,
  type SavedChange,
} from './pending';

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : 'Request failed. Retry.';
const denied = (cause: unknown) => cause instanceof HubError && [401, 403].includes(cause.status);
const number = (order: DispatchOrder) =>
  order.displayNumber === null ? `Order ${order.id.slice(-6)}` : `#${order.displayNumber}`;
const money = (cents: number) =>
  `$${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
function destination(order: DispatchOrder) {
  const address = order.customer?.address;
  return address
    ? [
        address.line1,
        address.line2,
        address.city,
        address.region,
        address.postalCode,
        address.country,
      ]
        .filter(Boolean)
        .join(', ')
    : '';
}
function navigation(order: DispatchOrder) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('destination', destination(order));
  url.searchParams.set('travelmode', 'driving');
  return url.toString();
}
export function MyRun({ session }: { session: Session }) {
  const prefix = pendingPrefix(session.deviceId, session.employee.id);
  const [recovery] = useState(() => {
    try {
      return { saved: readPending(prefix), failed: false };
    } catch {
      return { saved: undefined, failed: true };
    }
  });
  const [pending, setPending] = useState(recovery.saved);
  const [detail, setDetail] = useState<DispatchRunDetail | null>();
  const [confirm, setConfirm] = useState<DriverCommand>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [connected, setConnected] = useState(false);
  const [error, setError] = useState(''),
    [readError, setReadError] = useState('');
  const alive = useRef(true),
    lock = useRef(false),
    sequence = useRef(0),
    token = useRef(sessionStorage.getItem(STAFF));
  const active = useCallback(
    () => alive.current && token.current === sessionStorage.getItem(STAFF),
    [],
  );
  const purge = useCallback(() => {
    sequence.current++;
    setDetail(undefined);
    setConfirm(undefined);
    setReason('');
    setLoading(false);
  }, []);
  const load = useCallback(async () => {
    const version = ++sequence.current;
    setLoading(true);
    try {
      const next = await mine();
      if (!active() || version !== sequence.current) return;
      // Defense in depth; /mine is already scoped by the hub.
      if (
        next &&
        (next.run.employeeId !== session.employee.id ||
          next.run.locationId !== session.locationId ||
          next.run.status !== 'DEPARTED')
      )
        throw new Error('Run access changed. Refresh or sign in again.');
      setDetail(next);
      setReadError('');
    } catch (cause) {
      if (!active()) return;
      if (denied(cause) || version === sequence.current) {
        purge();
        setReadError(message(cause));
      }
    } finally {
      if (active() && version === sequence.current) setLoading(false);
    }
  }, [active, purge, session.employee.id, session.locationId]);
  useEffect(() => {
    alive.current = true;
    void load();
    const updates = feed(
      session.locationId,
      () => {
        void load();
      },
      (state) => {
        if (active()) setConnected(state);
      },
      session.permissions.includes('CASH_COLLECT') ? ['dispatch', 'money'] : ['dispatch'],
    );
    const visible = () => {
      if (document.visibilityState === 'visible' && active()) void load();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive.current = false;
      sequence.current++;
      updates.close();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [load, session.locationId, session.permissions, active]);
  const current = (command: DriverCommand) =>
    !!detail &&
    detail.run.id === command.runId &&
    detail.run.version === command.expectedVersion &&
    (command.type === 'RETURN'
      ? detail.run.stops.every((stop) => !!stop.deliveredAt || !!stop.resolution)
      : detail.run.stops.some(
          (stop) =>
            stop.orderId === command.orderId &&
            !stop.deliveredAt &&
            !stop.failure &&
            !stop.resolution,
        ) &&
        detail.orders.some(
          (order) => order.id === command.orderId && order.revision === command.expectedRevision,
        ));
  const transmit = async (saved: SavedChange) => {
    if (lock.current || !active()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    let acknowledged = false;
    try {
      await send(saved);
      acknowledged = true;
      if (!active()) return;
      // Access to returned-run contacts ends before fallible local bookkeeping.
      purge();
      clearPending(prefix, saved.key);
      setPending(readPending(prefix));
      setConfirm(undefined);
      // Remove old customer data immediately, including after RETURN.
      await load();
    } catch (cause) {
      if (!active()) return;
      if (
        !acknowledged &&
        cause instanceof HubError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable &&
        !denied(cause)
      ) {
        purge();
        try {
          clearPending(prefix, saved.key);
          setPending(readPending(prefix));
        } catch {
          setError('Could not update saved request. Keep it for recovery and retry.');
          return;
        }
        setConfirm(undefined);
        purge();
        await load();
      }
      if (denied(cause)) purge();
      setError(
        acknowledged ? 'Saved change needs local recovery. Retry to confirm it.' : message(cause),
      );
    } finally {
      lock.current = false;
      if (active()) setBusy(false);
    }
  };
  const blocked = busy || !!pending || recovery.failed || loading || !!readError || !detail;
  const commit = () => {
    if (!confirm || blocked || lock.current || !current(confirm)) return;
    if (confirm.type === 'REPORT_FAILURE' && !reason.trim()) return;
    const saved = {
      key: crypto.randomUUID(),
      command: confirm.type === 'REPORT_FAILURE' ? { ...confirm, reason: reason.trim() } : confirm,
    };
    try {
      savePending(prefix, saved);
    } catch {
      setError('Could not save this change. Free local storage and try again. Nothing was sent.');
      return;
    }
    setPending(saved);
    setConfirm(undefined);
    void transmit(saved);
  };
  const target =
    confirm && confirm.type !== 'RETURN'
      ? detail?.orders.find((order) => order.id === confirm.orderId)
      : undefined;
  return (
    <main className="driver-main">
      <h1>My run</h1>
      <div className="driver-actions">
        <Button
          disabled={busy || loading}
          onClick={() => {
            void load();
          }}
        >
          Refresh my run
        </Button>
        <span role="status">
          {connected ? 'Live updates connected' : 'Hub updates disconnected'}
        </span>
      </div>
      {!connected && <p>Reconnect to the shop hub to confirm changes.</p>}
      {readError && <p role="alert">{readError}</p>}
      {error && <p role="alert">{error}</p>}
      {recovery.failed && (
        <p role="alert">
          Saved change could not be read. Keep this device and ask a manager before repeating it
          elsewhere.
        </p>
      )}
      {pending && (
        <section className="driver-pending">
          <p>A saved change needs confirmation. Do not repeat it on another device.</p>
          <Button
            disabled={busy}
            onClick={() => {
              void transmit(pending);
            }}
          >
            Retry saved change
          </Button>
        </section>
      )}
      {loading && <p>Loading assigned run…</p>}
      {detail === null && <p>No active run assigned.</p>}
      {detail && (
        <>
          <ol className="driver-stops">
            {detail.run.stops.map((stop) => {
              const order = detail.orders.find((entry) => entry.id === stop.orderId);
              if (!order)
                return <li key={stop.orderId}>Stop unavailable. Refresh or ask dispatch.</li>;
              return (
                <li key={stop.orderId} className="driver-stop">
                  <h2>
                    Stop {stop.position} · {number(order)}
                  </h2>
                  {!stop.resolution && (
                    <>
                      <p>{order.customer?.name ?? 'Delivery customer'}</p>
                      <p>
                        {money(order.totalCents)} ·{' '}
                        {order.paymentStatus.toLowerCase().replaceAll('_', ' ')}
                      </p>
                      {order.promisedAt && (
                        <p>Promised {new Date(order.promisedAt).toLocaleString()}</p>
                      )}
                      <p>{destination(order)}</p>
                      {order.customer?.address?.instructions && (
                        <p>{order.customer.address.instructions}</p>
                      )}
                      {order.note && <p>{order.note}</p>}
                      {order.customer?.phone && <p>{order.customer.phone.number}</p>}
                    </>
                  )}
                  {stop.resolution ? (
                    <>
                      <strong>
                        {stop.resolution.outcome === 'RETRY'
                          ? 'Retry authorized by manager'
                          : 'Cancelled by manager'}
                      </strong>
                      <p>{stop.resolution.reason}</p>
                    </>
                  ) : stop.failure ? (
                    <>
                      <strong>Waiting for manager resolution</strong>
                      <p>{stop.failure.reason}</p>
                    </>
                  ) : stop.deliveredAt ? (
                    <strong>Delivered</strong>
                  ) : (
                    <div className="driver-actions">
                      {destination(order) && (
                        <a
                          className="driver-link"
                          href={navigation(order)}
                          target="_blank"
                          rel="noopener noreferrer"
                          referrerPolicy="no-referrer"
                        >
                          Navigate in Google Maps
                        </a>
                      )}
                      <Button
                        disabled={blocked}
                        onClick={() => {
                          setConfirm({
                            type: 'DELIVER',
                            runId: detail.run.id,
                            expectedVersion: detail.run.version,
                            orderId: order.id,
                            expectedRevision: order.revision,
                          });
                        }}
                      >
                        Mark {number(order)} delivered
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={blocked}
                        onClick={() => {
                          setReason('');
                          setConfirm({
                            type: 'REPORT_FAILURE',
                            runId: detail.run.id,
                            expectedVersion: detail.run.version,
                            orderId: order.id,
                            expectedRevision: order.revision,
                            reason: '',
                          });
                        }}
                      >
                        Report problem with {number(order)}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          <p>
            Delivery does not record a payment.{' '}
            {session.permissions.includes('CASH_COLLECT')
              ? 'Use My cash to record customer cash separately.'
              : 'Ask a manager to record cash collection.'}
          </p>
          {detail.run.stops.some((stop) => !stop.deliveredAt && !stop.resolution) && (
            <p>
              Deliver each stop or report a problem. A manager must resolve failed stops before you
              return.
            </p>
          )}
          <Button
            disabled={
              blocked || detail.run.stops.some((stop) => !stop.deliveredAt && !stop.resolution)
            }
            onClick={() => {
              setConfirm({
                type: 'RETURN',
                runId: detail.run.id,
                expectedVersion: detail.run.version,
              });
            }}
          >
            Return to shop
          </Button>
        </>
      )}
      <Sheet
        open={!!confirm}
        title={
          confirm?.type === 'RETURN'
            ? 'Confirm return'
            : confirm?.type === 'REPORT_FAILURE'
              ? 'Confirm failure report'
              : 'Confirm delivery'
        }
        onClose={() => {
          if (!busy) setConfirm(undefined);
        }}
        actions={
          <div className="driver-actions">
            <Button
              disabled={busy}
              onClick={() => {
                setConfirm(undefined);
              }}
            >
              Go back
            </Button>
            <Button
              variant="primary"
              disabled={
                blocked ||
                !confirm ||
                !current(confirm) ||
                (confirm.type === 'REPORT_FAILURE' && !reason.trim())
              }
              onClick={commit}
            >
              {confirm?.type === 'RETURN'
                ? 'Confirm return'
                : confirm?.type === 'REPORT_FAILURE'
                  ? 'Confirm failure report'
                  : 'Confirm delivery'}
            </Button>
          </div>
        }
      >
        <p>
          {confirm?.type === 'REPORT_FAILURE'
            ? `Report why ${target ? number(target) : 'this delivery'} could not be completed. A manager will decide whether to retry or cancel.`
            : target
              ? `Confirm ${number(target)} was delivered to ${target.customer?.name ?? 'the customer'}.`
              : 'Confirm you have returned to the shop.'}
        </p>
        <p>This does not collect cash or settle your shift.</p>
        {confirm?.type === 'REPORT_FAILURE' && (
          <label className="driver-reason">
            Reason
            <textarea
              value={reason}
              maxLength={200}
              onChange={(e) => {
                setReason(e.target.value);
              }}
            />
          </label>
        )}
        {confirm && !current(confirm) && (
          <p role="alert">The run changed. Go back and review the latest stops.</p>
        )}
      </Sheet>
    </main>
  );
}
