import { useCallback, useEffect, useRef, useState } from 'react';
import type { DispatchRunDetail, DriverAssignment, PlannedRun } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { feed, HubError, mine, send, start, STAFF, type Session } from './api';
import { destination, money, navigation, number } from './format';
import { NextRun, notReady, signature } from './NextRun';
import {
  clearPending,
  clearStart,
  pendingPrefix,
  readPending,
  readStart,
  savePending,
  saveStart,
  startPrefix,
  type DriverCommand,
  type SavedChange,
  type SavedStart,
} from './pending';

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : 'Request failed. Retry.';
const denied = (cause: unknown) => cause instanceof HubError && [401, 403].includes(cause.status);
/** Many phones, and every test environment, have no vibration: never let that throw. */
function buzz() {
  try {
    const vibrate = (navigator as Partial<Navigator>).vibrate;
    if (typeof vibrate === 'function') vibrate.call(navigator, [200, 100, 200]);
  } catch {
    // A missing or refused vibration only loses the buzz; the notice still shows.
  }
}
type Plan = Pick<DriverAssignment, 'next' | 'line'>;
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
  const startKey = startPrefix(session.deviceId, session.employee.id);
  const [startRecovery] = useState(() => {
    try {
      return { saved: readStart(startKey), failed: false };
    } catch {
      return { saved: undefined, failed: true };
    }
  });
  // A START the hub has not confirmed: pressing Start run again resends this exact one.
  const [pendingStart, setPendingStart] = useState(startRecovery.saved);
  const startRef = useRef(startRecovery.saved);
  const [plan, setPlan] = useState<Plan>();
  const [askFood, setAskFood] = useState(false);
  const [startError, setStartError] = useState('');
  const [notice, setNotice] = useState('');
  // undefined until the first answer: what the driver sees on opening the page is no news.
  const seen = useRef<string | null>(undefined);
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
    setPlan(undefined);
    setAskFood(false);
    setConfirm(undefined);
    setReason('');
    setLoading(false);
  }, []);
  const dropStart = useCallback(
    (key: string) => {
      startRef.current = undefined;
      setPendingStart(undefined);
      try {
        clearStart(startKey, key);
      } catch {
        // Ids only; a left-over copy is resent once and refused as stale, never doubled.
      }
    },
    [startKey],
  );
  const load = useCallback(async () => {
    const version = ++sequence.current;
    setLoading(true);
    try {
      const value = await mine();
      if (!active() || version !== sequence.current) return;
      const current = value.active;
      // Defense in depth; /mine is already scoped by the hub.
      if (
        current &&
        (current.run.employeeId !== session.employee.id ||
          current.run.locationId !== session.locationId ||
          current.run.status !== 'DEPARTED')
      )
        throw new Error('Run access changed. Refresh or sign in again.');
      if (value.next && value.next.employeeId !== session.employee.id)
        throw new Error('Run access changed. Refresh or sign in again.');
      // A planned run only matters while nothing is on the road.
      const next = current ? null : value.next;
      setDetail(current);
      setPlan({ next, line: current ? null : value.line });
      const saved = startRef.current;
      if (saved && current?.run.id === saved.command.runId) dropStart(saved.key);
      const now = signature(next);
      if (seen.current !== undefined && now !== null && now !== seen.current) {
        buzz();
        setNotice(seen.current === null ? 'New run assigned' : 'Your run changed');
      } else if (now === null) setNotice('');
      seen.current = now;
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
  }, [active, purge, dropStart, session.employee.id, session.locationId]);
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
  const next = detail === null ? (plan?.next ?? null) : null;
  const transmitStart = async (saved: SavedStart) => {
    if (lock.current || !active()) return;
    lock.current = true;
    setBusy(true);
    setStartError('');
    try {
      await start(saved);
      if (!active()) return;
      dropStart(saved.key);
      setNotice('');
      // The run that left now comes back as the active run.
      await load();
    } catch (cause) {
      if (!active()) return;
      if (denied(cause)) {
        purge();
        setStartError(message(cause));
      } else if (cause instanceof HubError && cause.status === 409) {
        dropStart(saved.key);
        setStartError('Your run changed. Check it again.');
        await load();
      } else if (
        cause instanceof HubError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable
      ) {
        // Refused, e.g. a stop not marked ready: nothing left, so a new press starts over.
        dropStart(saved.key);
        setStartError(message(cause));
        await load();
      } else {
        // Lost or unreadable reply: keep the saved start so the retry cannot leave twice.
        setStartError(
          cause instanceof HubError && cause.status === 0
            ? 'Cannot reach the shop hub. Your run has not started. Reconnect and press Start run again.'
            : 'The hub did not confirm the start. Press Start run again to check.',
        );
      }
    } finally {
      lock.current = false;
      if (active()) setBusy(false);
    }
  };
  const begin = (run: PlannedRun, foodInHand: boolean) => {
    if (lock.current || !active()) return;
    const saved: SavedStart = {
      key: crypto.randomUUID(),
      command: {
        type: 'START',
        shiftId: run.shiftId,
        expectedVersion: run.version,
        runId: crypto.randomUUID(),
        foodInHand,
      },
    };
    try {
      saveStart(startKey, saved);
    } catch {
      setAskFood(false);
      setStartError(
        'Could not save the start. Free local storage and try again. Nothing was sent.',
      );
      return;
    }
    startRef.current = saved;
    setPendingStart(saved);
    setAskFood(false);
    void transmitStart(saved);
  };
  const startBlocked = busy || loading || !!readError || startRecovery.failed || !next;
  const pressStart = () => {
    if (!next || startBlocked || lock.current) return;
    if (pendingStart) {
      void transmitStart(pendingStart);
      return;
    }
    if (notReady(next).length > 0) setAskFood(true);
    else begin(next, false);
  };
  const target =
    confirm && confirm.type !== 'RETURN'
      ? detail?.orders.find((order) => order.id === confirm.orderId)
      : undefined;
  return (
    <main className={next ? 'driver-main driver-main-start' : 'driver-main'}>
      <h1>My run</h1>
      <p className="driver-notice" aria-live="polite">
        {notice}
      </p>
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
      {startRecovery.failed && (
        <p role="alert">A saved start could not be read. Ask a manager before starting this run.</p>
      )}
      {startError && <p role="alert">{startError}</p>}
      {loading && <p>Loading assigned run…</p>}
      {detail === null && plan && (
        <NextRun
          run={plan.next}
          line={plan.line}
          disabled={startBlocked}
          unconfirmed={!!pendingStart}
          onStart={pressStart}
        />
      )}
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
      <Sheet
        open={askFood && !!next}
        title="Is all the food for this run in your bag?"
        onClose={() => {
          if (!busy) setAskFood(false);
        }}
        actions={
          <div className="driver-actions">
            <Button
              disabled={busy}
              onClick={() => {
                setAskFood(false);
              }}
            >
              Not yet
            </Button>
            <Button
              variant="primary"
              disabled={startBlocked}
              onClick={() => {
                if (next) begin(next, true);
              }}
            >
              Yes, start
            </Button>
          </div>
        }
      >
        <p>
          Not marked ready:{' '}
          {notReady(next)
            .map((stop) => number(stop.order))
            .join(', ')}
          . Starting marks them ready.
        </p>
      </Sheet>
    </main>
  );
}
