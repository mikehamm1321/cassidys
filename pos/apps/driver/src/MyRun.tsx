import { useCallback, useEffect, useRef, useState } from 'react';
import type { DispatchRunDetail, DriverAssignment, PlannedRun } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { feed, HubError, mine, send, start, STAFF, type Session } from './api';
import { formatPhoneForDisplay, phoneDialString } from '@cassidys/domain';
import { amount, destination, navigation, number } from './format';
import { NextRun, notReady, signature } from './NextRun';
import {
  clearPending,
  clearStart,
  pendingPrefix,
  readQueue,
  readStart,
  savePending,
  saveStart,
  startPrefix,
  type DriverCommand,
  type SavedChange,
  type SavedStart,
} from './pending';
import { markHub } from './reach';

/** A run kept on the phone away from the shop is wiped this long after the hub last sent it. */
export const KEEP_MS = 4 * 60 * 60 * 1000;
/** How often saved changes are tried again while any are waiting. */
export const RESEND_MS = 20_000;
const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : 'Request failed. Retry.';
const denied = (cause: unknown) => cause instanceof HubError && [401, 403].includes(cause.status);
/** Off the shop's Wi-Fi: a network failure or the request timeout, never an answer. */
const unreachable = (cause: unknown) => cause instanceof HubError && cause.status === 0;
/** The hub answered and said no for good: a 4xx that is not a timeout or a sign-in problem. */
const refused = (cause: unknown) =>
  cause instanceof HubError &&
  cause.status >= 400 &&
  cause.status < 500 &&
  ![401, 403, 408, 429].includes(cause.status) &&
  !cause.retryable;
const reasonOf = (cause: unknown) => message(cause).trim().replace(/\.+$/, '');
const clock = (time: number) =>
  new Date(time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
/** Many phones, and every test environment, have no vibration: never let that throw. */
function buzz() {
  try {
    const vibrate = (navigator as Partial<Navigator>).vibrate;
    if (typeof vibrate === 'function') vibrate.call(navigator, [200, 100, 200]);
  } catch {
    // A missing or refused vibration only loses the buzz; the notice still shows.
  }
}
/**
 * Customer details leave the phone when the stop is delivered: on the hub's word, or as soon
 * as the driver saves "delivered" here, whichever comes first.
 */
function forget(detail: DispatchRunDetail, gone: ReadonlySet<string>): DispatchRunDetail {
  if (!detail.orders.some((order) => gone.has(order.id))) return detail;
  return {
    ...detail,
    orders: detail.orders.map((order) =>
      gone.has(order.id) ? { ...order, customer: null, note: null, location: null } : order,
    ),
  };
}
function delivered(detail: DispatchRunDetail, queue: readonly SavedChange[]) {
  return new Set([
    ...detail.run.stops.filter((stop) => !!stop.deliveredAt).map((stop) => stop.orderId),
    ...queue.flatMap(({ command }) =>
      command.type === 'DELIVER' && command.runId === detail.run.id ? [command.orderId] : [],
    ),
  ]);
}
const RETURN = 'return';
const slot = (command: DriverCommand) => (command.type === 'RETURN' ? RETURN : command.orderId);
type Plan = Pick<DriverAssignment, 'next' | 'line' | 'needs'>;
/** Q-82: the hub refuses a start until the driver is clocked in and has a cash bank. */
const READINESS = new Set(['DRIVER_NOT_CLOCKED_IN', 'DRIVER_BANK_NOT_ISSUED']);
export function MyRun({ session, now = Date.now }: { session: Session; now?: () => number }) {
  const prefix = pendingPrefix(session.deviceId, session.employee.id);
  const [recovery] = useState(() => {
    try {
      return { saved: readQueue(prefix), failed: false };
    } catch {
      return { saved: [] as SavedChange[], failed: true };
    }
  });
  // Saved changes, oldest first: at most one per stop and one return, each sent once in order.
  const [queue, setQueue] = useState(recovery.saved);
  const queueRef = useRef(recovery.saved);
  const [queueFailed, setQueueFailed] = useState(recovery.failed);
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
    [sending, setSending] = useState(false),
    [loading, setLoading] = useState(false),
    [connected, setConnected] = useState(false);
  const [error, setError] = useState(''),
    [readError, setReadError] = useState('');
  // Away from the shop: the hub could not be reached, so the screen shows the kept run.
  const [away, setAway] = useState(false);
  // When the hub last sent the run on screen; the kept copy is wiped KEEP_MS after this.
  const [keptAt, setKeptAt] = useState<number>();
  const keptRef = useRef<number | undefined>(undefined),
    wiped = useRef(false);
  // What the hub refused, shown on the stop it was for, keyed by order id or RETURN.
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  // The run version the hub last confirmed after one of this driver's changes.
  const known = useRef<{ runId: string; version: number } | undefined>(undefined);
  const alive = useRef(true),
    lock = useRef(false),
    flushing = useRef(false),
    sequence = useRef(0),
    token = useRef(sessionStorage.getItem(STAFF));
  const active = useCallback(
    () => alive.current && token.current === sessionStorage.getItem(STAFF),
    [],
  );
  const keep = useCallback((time: number | undefined) => {
    keptRef.current = time;
    setKeptAt(time);
  }, []);
  const purge = useCallback(() => {
    sequence.current++;
    setDetail(undefined);
    setPlan(undefined);
    setAskFood(false);
    setConfirm(undefined);
    setReason('');
    setLoading(false);
    keep(undefined);
  }, [keep]);
  /** Re-reads the saved changes; returns false (and blocks taps) if they cannot be read. */
  const reread = useCallback(() => {
    try {
      const saved = readQueue(prefix);
      queueRef.current = saved;
      setQueue(saved);
      return true;
    } catch {
      setQueueFailed(true);
      return false;
    }
  }, [prefix]);
  const hubReached = useCallback(() => {
    markHub(true);
    setAway(false);
  }, []);
  /** The privacy limit on a kept run: past it, the run leaves the phone even off the network. */
  const expired = useCallback(() => {
    const time = keptRef.current;
    if (time === undefined || now() - time < KEEP_MS) return false;
    purge();
    wiped.current = true;
    setReadError(
      'Your run was removed from this phone after 4 hours away from the shop. It loads again at the shop.',
    );
    return true;
  }, [now, purge]);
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
      hubReached();
      wiped.current = false;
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
      setDetail(current && forget(current, delivered(current, queueRef.current)));
      setPlan({
        next,
        line: current ? null : value.line,
        ...(current || !value.needs ? {} : { needs: value.needs }),
      });
      keep(current || next ? now() : undefined);
      const saved = startRef.current;
      if (saved && current?.run.id === saved.command.runId) dropStart(saved.key);
      const signed = signature(next);
      if (seen.current !== undefined && signed !== null && signed !== seen.current) {
        buzz();
        setNotice(seen.current === null ? 'New run assigned' : 'Your run changed');
      } else if (signed === null) setNotice('');
      seen.current = signed;
      setReadError('');
    } catch (cause) {
      if (!active()) return;
      if (unreachable(cause)) {
        if (version !== sequence.current) return;
        // Away from the shop: keep the run the hub last sent, within the privacy limit.
        markHub(false);
        setAway(true);
        // A wiped run keeps saying why until the hub answers again.
        if (!expired() && keptRef.current === undefined && !wiped.current)
          setReadError(message(cause));
        return;
      }
      // The hub answered (403, 404, a run that is not this driver's, anything else): the run
      // on screen is no longer trusted, so it leaves the phone.
      if (denied(cause) || version === sequence.current) {
        purge();
        setReadError(message(cause));
      }
    } finally {
      if (active() && version === sequence.current) setLoading(false);
    }
  }, [
    active,
    purge,
    dropStart,
    hubReached,
    expired,
    keep,
    now,
    session.employee.id,
    session.locationId,
  ]);
  /**
   * Sends saved changes oldest first, each with its own key and body, until one is not
   * confirmed. A change is sent only after every change before it was confirmed or refused,
   * so a change whose body is adjusted below has never reached the hub.
   */
  const flush = useCallback(async () => {
    if (flushing.current || !active()) return;
    flushing.current = true;
    setSending(true);
    let settled = false;
    try {
      for (;;) {
        if (!active()) return;
        let saved: SavedChange[];
        try {
          saved = readQueue(prefix);
        } catch {
          setQueueFailed(true);
          return;
        }
        const [first, ...rest] = saved;
        if (!first) break;
        let acknowledged = false;
        try {
          const result = await send({ key: first.key, command: first.command });
          acknowledged = true;
          if (!active()) return;
          hubReached();
          known.current = result;
          // Access to returned-run contacts ends before fallible local bookkeeping.
          if (first.command.type === 'RETURN') {
            purge();
            setRefusals({});
          }
          clearPending(prefix, first.key);
          settled = true;
          reread();
        } catch (cause) {
          if (!active()) return;
          if (acknowledged) {
            setError('Saved change needs local recovery. Retry to confirm it.');
            return;
          }
          if (refused(cause)) {
            hubReached();
            // Remove old customer data before fallible local bookkeeping.
            purge();
            const refusal: Record<string, string> = {
              [slot(first.command)]:
                first.command.type === 'RETURN'
                  ? `The shop did not accept your return: ${reasonOf(cause)}. Ask a manager.`
                  : `The shop did not accept this change: ${reasonOf(cause)}. Ask a manager to check this stop.`,
            };
            try {
              clearPending(prefix, first.key);
              for (const later of rest) {
                if (later.command.runId !== first.command.runId) continue;
                // A return needs every stop done, so it waits on a refused stop change.
                if (later.command.type === 'RETURN' && first.command.type !== 'RETURN') {
                  clearPending(prefix, later.key);
                  refusal[RETURN] =
                    'Return to shop was not sent because a stop change was not accepted. Press Return to shop again when every stop is done.';
                  continue;
                }
                // The refused change did not move the run's version, so the ones after it
                // expect one less. Stop changes do not otherwise depend on each other.
                if (later.command.expectedVersion > first.command.expectedVersion)
                  savePending(prefix, {
                    key: later.key,
                    command: {
                      ...later.command,
                      expectedVersion: later.command.expectedVersion - 1,
                    },
                  });
              }
            } catch {
              reread();
              setError('Could not update saved request. Keep it for recovery and retry.');
              return;
            }
            setRefusals((before) => ({ ...before, ...refusal }));
            settled = true;
            reread();
            continue;
          }
          if (unreachable(cause)) {
            markHub(false);
            setAway(true);
          } else {
            if (denied(cause)) purge();
            else hubReached();
            setError(message(cause));
          }
          return;
        }
      }
      setError('');
    } finally {
      flushing.current = false;
      if (active()) setSending(false);
      // Remove old customer data immediately, including after RETURN.
      if (settled && active()) void load();
    }
  }, [active, prefix, purge, reread, hubReached, load]);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    alive.current = true;
    void load();
    void flushRef.current();
    const updates = feed(
      session.locationId,
      () => {
        void load();
      },
      (state) => {
        if (!active()) return;
        setConnected(state);
        if (state) void flushRef.current();
      },
      session.permissions.includes('CASH_COLLECT') ? ['dispatch', 'money'] : ['dispatch'],
    );
    const visible = () => {
      if (document.visibilityState !== 'visible' || !active()) return;
      expired();
      void load();
      void flushRef.current();
    };
    const online = () => {
      if (!active()) return;
      void load();
      void flushRef.current();
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', online);
    return () => {
      alive.current = false;
      sequence.current++;
      updates.close();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', online);
    };
  }, [load, expired, session.locationId, session.permissions, active]);
  const waiting = queue.length > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      void flushRef.current();
    }, RESEND_MS);
    return () => {
      clearInterval(timer);
    };
  }, [waiting]);
  const kept = keptAt !== undefined;
  useEffect(() => {
    if (!away || !kept) return;
    const timer = setInterval(expired, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, [away, kept, expired]);
  const queuedFor = (key: string) =>
    queue.find((saved) => saved.command.runId === detail?.run.id && slot(saved.command) === key);
  /** The version the run will have once this driver's earlier saved changes are applied. */
  const expected = (runId: string) => {
    let version = detail?.run.id === runId ? detail.run.version : 0;
    if (known.current?.runId === runId) version = Math.max(version, known.current.version);
    for (const { command } of queue)
      if (command.runId === runId) version = Math.max(version, command.expectedVersion + 1);
    return version;
  };
  const open = (orderId: string) =>
    !!detail &&
    !queuedFor(orderId) &&
    detail.run.stops.some(
      (stop) => stop.orderId === orderId && !stop.deliveredAt && !stop.failure && !stop.resolution,
    );
  const returnable =
    !!detail &&
    !queuedFor(RETURN) &&
    detail.run.stops.every(
      (stop) =>
        !!stop.deliveredAt ||
        !!stop.resolution ||
        queuedFor(stop.orderId)?.command.type === 'DELIVER',
    );
  const current = (command: DriverCommand) =>
    !!detail &&
    detail.run.id === command.runId &&
    expected(command.runId) === command.expectedVersion &&
    (command.type === 'RETURN'
      ? returnable
      : open(command.orderId) &&
        detail.orders.some(
          (order) => order.id === command.orderId && order.revision === command.expectedRevision,
        ));
  // Away from the shop the screen shows the kept run, so a read in flight never blocks a tap.
  const blocked = queueFailed || (loading && !away) || !!readError || !detail;
  const commit = () => {
    if (!confirm || blocked || !current(confirm)) return;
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
    const changed = saved.command;
    setRefusals((before) =>
      Object.fromEntries(Object.entries(before).filter(([key]) => key !== slot(changed))),
    );
    if (changed.type === 'DELIVER')
      setDetail((before) => before && forget(before, new Set([changed.orderId])));
    reread();
    setConfirm(undefined);
    void flush();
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
      } else if (cause instanceof HubError && READINESS.has(cause.code)) {
        // Not clocked in, or no cash bank yet: the hub's words say what to do. Nothing left.
        dropStart(saved.key);
        setStartError(message(cause));
        await load();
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
  const savedLine =
    sending && !away ? 'Sending…' : 'Saved on this phone. Sends when you are back at the shop.';
  // Saved changes with no stop on screen (the run was wiped or changed) still show here.
  const offScreen = queue.filter(({ command }) => {
    if (command.runId !== detail?.run.id) return true;
    const key = slot(command);
    return key !== RETURN && !detail.run.stops.some((stop) => stop.orderId === key);
  }).length;
  const strayRefusals = Object.entries(refusals).filter(
    ([key]) =>
      !detail || (key === RETURN ? false : !detail.run.stops.some((stop) => stop.orderId === key)),
  );
  return (
    <main className={next ? 'driver-main driver-main-start' : 'driver-main'}>
      <h1>My run</h1>
      <p className="driver-notice" aria-live="polite">
        {notice}
      </p>
      <div className="driver-actions">
        <Button
          disabled={busy || (loading && !away)}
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
      {away && keptAt !== undefined && (
        <p className="driver-away" role="status">
          Away from the shop. Showing your run as of {clock(keptAt)}.
        </p>
      )}
      {!connected && !away && <p>Reconnect to the shop hub to confirm changes.</p>}
      {readError && <p role="alert">{readError}</p>}
      {error && <p role="alert">{error}</p>}
      {queueFailed && (
        <p role="alert">
          Saved change could not be read. Keep this device and ask a manager before repeating it
          elsewhere.
        </p>
      )}
      {waiting && (
        <section className="driver-pending">
          <p>
            {queue.length === 1
              ? 'One change is saved on this phone.'
              : `${queue.length} changes are saved on this phone.`}{' '}
            Do not repeat them on another phone.
          </p>
          {offScreen > 0 && (
            <p>
              {offScreen === 1
                ? 'One of them is for a stop not shown here. It sends when you are back at the shop.'
                : `${offScreen} of them are for stops not shown here. They send when you are back at the shop.`}
            </p>
          )}
          <Button
            disabled={sending}
            onClick={() => {
              void flush();
            }}
          >
            Send now
          </Button>
        </section>
      )}
      {strayRefusals.map(([key, text]) => (
        <p key={key} role="alert">
          {text}
        </p>
      ))}
      {startRecovery.failed && (
        <p role="alert">A saved start could not be read. Ask a manager before starting this run.</p>
      )}
      {startError && <p role="alert">{startError}</p>}
      {loading && !away && <p>Loading assigned run…</p>}
      {detail === null && plan && (
        <NextRun
          run={plan.next}
          line={plan.line}
          needs={plan.needs}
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
              const queued = queuedFor(order.id);
              const done = !!stop.deliveredAt || queued?.command.type === 'DELIVER';
              const phone = order.customer?.phone?.number;
              return (
                <li key={stop.orderId} className="driver-stop">
                  <h2>
                    Stop {stop.position} · {number(order)}
                  </h2>
                  {!stop.resolution && !done && (
                    <>
                      <p>{order.customer?.name ?? 'Delivery customer'}</p>
                      <p className="driver-amount">{amount(order)}</p>
                      {order.promisedAt && (
                        <p>Promised {new Date(order.promisedAt).toLocaleString()}</p>
                      )}
                      <p>{destination(order)}</p>
                      {order.customer?.address?.instructions && (
                        <p>{order.customer.address.instructions}</p>
                      )}
                      {order.note && <p>{order.note}</p>}
                    </>
                  )}
                  {refusals[order.id] && <p role="alert">{refusals[order.id]}</p>}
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
                  ) : queued ? (
                    <>
                      <strong>
                        {queued.command.type === 'DELIVER'
                          ? 'Marked delivered'
                          : 'Problem reported'}
                      </strong>
                      <p>{savedLine}</p>
                      {queued.command.type !== 'DELIVER' && phone && (
                        <div className="driver-actions">
                          <a className="driver-link" href={`tel:${phoneDialString(phone)}`}>
                            Call {formatPhoneForDisplay(phone)}
                          </a>
                        </div>
                      )}
                    </>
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
                      {phone && (
                        <a className="driver-link" href={`tel:${phoneDialString(phone)}`}>
                          Call {formatPhoneForDisplay(phone)}
                        </a>
                      )}
                      <Button
                        disabled={blocked}
                        onClick={() => {
                          setConfirm({
                            type: 'DELIVER',
                            runId: detail.run.id,
                            expectedVersion: expected(detail.run.id),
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
                            expectedVersion: expected(detail.run.id),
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
          {!returnable && !queuedFor(RETURN) && (
            <p>
              Deliver each stop or report a problem. A manager must resolve failed stops before you
              return.
            </p>
          )}
          {refusals[RETURN] && <p role="alert">{refusals[RETURN]}</p>}
          {queuedFor(RETURN) ? (
            <>
              <strong>Return to shop</strong>
              <p>{savedLine}</p>
            </>
          ) : (
            <Button
              disabled={blocked || !returnable}
              onClick={() => {
                setConfirm({
                  type: 'RETURN',
                  runId: detail.run.id,
                  expectedVersion: expected(detail.run.id),
                });
              }}
            >
              Return to shop
            </Button>
          )}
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
          setConfirm(undefined);
        }}
        actions={
          <div className="driver-actions">
            <Button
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
