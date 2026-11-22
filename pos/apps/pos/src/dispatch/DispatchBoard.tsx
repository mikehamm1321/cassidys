import { useCallback, useEffect, useRef, useState } from 'react';
import type { DispatchBoard as Board, DispatchCommand, DispatchOrder } from '@cassidys/contracts';
import { formatShopTime } from '../shell/shopTime';
import { Button, Sheet } from '@cassidys/ui';
import { formatPhoneForDisplay } from '@cassidys/domain';
import { ApiError, describeError, staffToken } from '../api';
import { getDispatchBoard, sendDispatchCommand, type SavedDispatchCommand } from '../api/dispatch';
import { getDriverRoster } from '../api/driver-shifts';
import { openDispatchBoardFeed } from '../api/realtime';
import { formatCents } from '../builder/format';
import {
  dispatchPendingKey,
  readDispatchPending,
  writeDispatchPending,
  clearDispatchPending,
} from './pending';
import { RouteSuggestions } from './RouteSuggestions';
import { Assignments } from './Assignments';
import { CashPanel } from '../drivers/CashPanel';
import { CLOCK_IN_HINT, needsText, readinessRefusal, rosterNeeds } from './needs';
import type { DriverNeed } from '@cassidys/contracts';
import { useMapConfig, usePublishedDeliveryArea } from '../api/maps';
import { MapPanel } from '../maps/MapPanel';
import type { DeliveryZone, MapLoader, MapPin, NoDeliveryArea } from '../maps/types';

type Roster = Awaited<ReturnType<typeof getDriverRoster>>;
interface Selection {
  orderId: string;
  expectedRevision: number;
}
interface Driver {
  shiftId: string;
  version: number;
  employeeId: string;
  name: string;
}
const denied = (error: unknown) => error instanceof ApiError && [401, 403].includes(error.status);
const label = (order: DispatchOrder) =>
  order.displayNumber === null ? `Order ${order.id.slice(-6)}` : `#${order.displayNumber}`;
const STATE_WORDS: Partial<Record<DispatchOrder['fulfillmentStatus'], string>> = {
  READY: 'Ready',
  OUT_FOR_DELIVERY: 'On the road',
  DELIVERED: 'Delivered',
};
const pinOf = (order: DispatchOrder): MapPin => {
  const address = order.customer?.address;
  return {
    id: order.id,
    label: label(order),
    kind: order.fulfillmentStatus.toLowerCase(),
    state: STATE_WORDS[order.fulfillmentStatus] ?? order.fulfillmentStatus.toLowerCase(),
    address: address
      ? [address.line1, address.line2, address.city].filter(Boolean).join(', ')
      : 'Address not recorded',
    position: order.location?.status === 'MATCH' ? order.location.coordinates : null,
  };
};
export function DispatchBoard({
  employeeId,
  deviceId,
  locationId,
  onBack,
  zones,
  noDeliveryAreas,
  mapLoader,
  cashAccess = 'NONE',
}: {
  employeeId: string;
  deviceId: string;
  locationId: string;
  onBack: () => void;
  /**
   * Q-82: with MANAGE, a driver who needs a cash bank gets an Issue bank button here that opens
   * the drivers' cash screen for them (the same one as Drivers, name, Issue bank).
   */
  cashAccess?: 'NONE' | 'OWN' | 'MANAGE' | undefined;
  /** Wave 12: the published menu's delivery zones, to draw; asked of the hub when not given. */
  zones?: readonly DeliveryZone[] | undefined;
  /** ADR-0017: the published menu's no-delivery shapes, to draw; the hub's when not given. */
  noDeliveryAreas?: readonly NoDeliveryArea[] | undefined;
  /** Mapbox GL JS by default; tests pass a fake. */
  mapLoader?: MapLoader | undefined;
}) {
  const prefix = dispatchPendingKey(employeeId, deviceId);
  const [recovery] = useState(() => {
    try {
      return { saved: readDispatchPending(prefix), failed: false };
    } catch {
      return { saved: undefined, failed: true };
    }
  });
  const [pending, setPending] = useState(recovery.saved);
  const [board, setBoard] = useState<Board>();
  const [roster, setRoster] = useState<Roster>();
  const [selected, setSelected] = useState<Selection[]>([]);
  const [driver, setDriver] = useState<Driver>();
  const [confirm, setConfirm] = useState<DispatchCommand>();
  const [reason, setReason] = useState(''),
    [foodReady, setFoodReady] = useState(false);
  const [zone, setZone] = useState('all');
  /** Whose stops the map joins with a line: the next run being built, or a run's id. */
  const [routeOf, setRouteOf] = useState('next');
  const [displayClock, setDisplayClock] = useState(() => performance.now());
  /** Each successful read of the board; the Assigned runs panel reads the plan with it. */
  const [reads, setReads] = useState(0);
  const receivedAt = useRef(performance.now());
  const [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [connected, setConnected] = useState(false);
  const [error, setError] = useState(''),
    [readError, setReadError] = useState('');
  // Q-82: the hub refused a departure for a missing clock-in or bank: show the fix with it.
  const [refusal, setRefusal] = useState<{ need: DriverNeed; shiftId: string; name: string }>();
  const [bankFor, setBankFor] = useState<{ shiftId: string; name: string }>();
  const alive = useRef(true),
    lock = useRef(false),
    readVersion = useRef(0),
    token = useRef(staffToken());
  const active = useCallback(() => alive.current && token.current === staffToken(), []);
  const purge = useCallback(() => {
    readVersion.current++;
    setBoard(undefined);
    setRoster(undefined);
    setSelected([]);
    setDriver(undefined);
    setConfirm(undefined);
    setReason('');
    setFoodReady(false);
    setLoading(false);
  }, []);
  const load = useCallback(async () => {
    const version = ++readVersion.current;
    setLoading(true);
    const observe = <T,>(read: Promise<T>): Promise<T> =>
      read.catch((cause: unknown) => {
        // Each request must observe denials, even after Promise.all rejected its sibling.
        if (active() && denied(cause)) {
          purge();
          setReadError(describeError(cause));
        }
        throw cause;
      });
    try {
      const [next, nextRoster] = await Promise.all([
        observe(getDispatchBoard()),
        observe(getDriverRoster()),
      ]);
      if (!active() || version !== readVersion.current) return;
      setBoard(next);
      receivedAt.current = performance.now();
      setDisplayClock(receivedAt.current);
      setRoster(nextRoster);
      setReads((n) => n + 1);
      setReadError('');
    } catch (cause) {
      if (!active() || version !== readVersion.current) return;
      purge();
      setReadError(describeError(cause));
    } finally {
      if (active() && version === readVersion.current) setLoading(false);
    }
  }, [active, purge]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setDisplayClock(performance.now());
    }, 15_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    alive.current = true;
    void load();
    const feed = openDispatchBoardFeed({
      locationId,
      onRefresh: () => {
        void load();
      },
      onStatus: (status) => {
        if (active()) setConnected(status === 'open');
      },
    });
    return () => {
      alive.current = false;
      readVersion.current++;
      feed.close();
    };
  }, [active, load, locationId]);
  const blocked =
    busy || !!pending || recovery.failed || loading || !!readError || !board || !roster;
  const isAvailable = (employee: string) => {
    const candidate = roster?.drivers.find((d) => d.employeeId === employee);
    return (
      !!candidate?.eligible &&
      candidate.shift?.availability === 'AVAILABLE' &&
      !candidate.shift.activeRunId &&
      // Q-82: not before they are clocked in and have their bank.
      rosterNeeds(candidate).length === 0 &&
      !board?.runs.some((r) => r.run.employeeId === employee)
    );
  };
  const selectionChanged =
    selected.some(
      (s) =>
        !board?.readyOrders.some((o) => o.id === s.orderId && o.revision === s.expectedRevision),
    ) ||
    (!!driver &&
      (!isAvailable(driver.employeeId) ||
        roster?.drivers.find((d) => d.employeeId === driver.employeeId)?.shift?.version !==
          driver.version));
  const currentCommand = (command: DispatchCommand) => {
    if (!board || !roster) return false;
    if (command.type === 'DEPART')
      return (
        command.stops.every((s) =>
          board.readyOrders.some((o) => o.id === s.orderId && o.revision === s.expectedRevision),
        ) &&
        roster.drivers.some(
          (d) =>
            d.shift?.id === command.shiftId &&
            d.shift.version === command.expectedShiftVersion &&
            isAvailable(d.employeeId),
        )
      );
    const detail = board.runs.find((r) => r.run.id === command.runId);
    if (detail?.run.version !== command.expectedVersion) return false;
    if (command.type === 'RETURN')
      return detail.run.stops.every((s) => !!s.deliveredAt || !!s.resolution);
    const stop = detail.run.stops.find((s) => s.orderId === command.orderId);
    const resolving = command.type === 'RESOLVE_RETRY' || command.type === 'RESOLVE_CANCEL';
    return (
      detail.orders.some(
        (o) => o.id === command.orderId && o.revision === command.expectedRevision,
      ) &&
      !!stop &&
      !stop.deliveredAt &&
      !stop.resolution &&
      (resolving ? !!stop.failure : !stop.failure)
    );
  };
  const deliver = async (saved: SavedDispatchCommand) => {
    if (lock.current || !active()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setRefusal(undefined);
    let acknowledged = false;
    try {
      await sendDispatchCommand(saved);
      acknowledged = true;
      if (!active()) return;
      purge();
      clearDispatchPending(prefix, saved.key);
      setPending(readDispatchPending(prefix));
      setSelected([]);
      setDriver(undefined);
      setConfirm(undefined);
      await load();
    } catch (cause) {
      if (!active()) return;
      if (
        !acknowledged &&
        cause instanceof ApiError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable &&
        !denied(cause)
      ) {
        purge();
        try {
          clearDispatchPending(prefix, saved.key);
          setPending(readDispatchPending(prefix));
        } catch {
          setError(
            'Could not update the saved dispatch request. Keep it for recovery and retry when local storage is available.',
          );
          return;
        }
        setConfirm(undefined);
        setSelected([]);
        setDriver(undefined);
        await load();
      }
      if (denied(cause)) {
        purge();
        setReadError(describeError(cause));
      }
      setError(describeError(cause));
      const need = readinessRefusal(cause);
      if (need && saved.command.type === 'DEPART') {
        const shiftId = saved.command.shiftId;
        setRefusal({
          need,
          shiftId,
          name:
            roster?.drivers.find((d) => d.shift?.id === shiftId)?.name ??
            driver?.name ??
            'the driver',
        });
      }
    } finally {
      lock.current = false;
      if (active()) setBusy(false);
    }
  };
  const send = () => {
    if (blocked || lock.current || !confirm || !currentCommand(confirm) || !active()) return;
    if ('reason' in confirm && !reason.trim()) return;
    if (confirm.type === 'RESOLVE_RETRY' && !foodReady) return;
    const saved = {
      key: crypto.randomUUID(),
      command: 'reason' in confirm ? { ...confirm, reason: reason.trim() } : confirm,
    };
    try {
      writeDispatchPending(prefix, saved);
    } catch {
      setError(
        'Could not save the dispatch request on this terminal. Free local storage before trying again.',
      );
      return;
    }
    setPending(saved);
    setConfirm(undefined);
    void deliver(saved);
  };
  const closeBank = () => {
    setBankFor(undefined);
    // The bank may now be issued: the refusal's words would be stale. Read again.
    if (refusal) {
      setRefusal(undefined);
      setError('');
    }
    void load();
  };
  const move = (index: number, direction: number) => {
    setSelected((old) => {
      const next = [...old],
        target = index + direction;
      if (target < 0 || target >= old.length) return old;
      const item = next.splice(index, 1)[0];
      if (item) next.splice(target, 0, item);
      return next;
    });
  };
  const driverName = (id: string) =>
    roster?.drivers.find((d) => d.employeeId === id)?.name ?? 'Driver';
  const orderDetails = (order: DispatchOrder) => {
    const address = order.customer?.address;
    const late =
      order.promisedAt &&
      board &&
      Date.parse(order.promisedAt) <
        Date.parse(board.asOf) + Math.max(0, displayClock - receivedAt.current);
    return (
      <>
        <p>
          {order.customer?.name ?? 'Customer not recorded'} · {formatCents(order.totalCents)} ·{' '}
          {order.paymentStatus.toLowerCase().replaceAll('_', ' ')}
        </p>
        <p>
          {order.zone?.name ?? 'Zone not recorded'}
          {late ? ' · Late' : ''}
          {order.promisedAt ? ` · Due ${formatShopTime(order.promisedAt)}` : ''}
        </p>
        {address && (
          <p>
            {address.line1}
            {address.line2 ? `, ${address.line2}` : ''}, {address.city} {address.postalCode}
            {address.instructions ? ` · ${address.instructions}` : ''}
          </p>
        )}
        {order.customer?.phone && <p>{formatPhoneForDisplay(order.customer.phone.number)}</p>}
        {order.note && <p>{order.note}</p>}
      </>
    );
  };
  const confirmationLabel =
    confirm?.type === 'DEPART'
      ? 'departure'
      : confirm?.type === 'DELIVER'
        ? 'delivery'
        : confirm?.type === 'REPORT_FAILURE'
          ? 'failure report'
          : confirm?.type === 'RESOLVE_RETRY'
            ? 'retry'
            : confirm?.type === 'RESOLVE_CANCEL'
              ? 'cancellation'
              : 'return';
  const confirmationRun = board?.runs.find((detail) => detail.run.id === confirm?.runId);
  // Wave 12: the map is a picture of this board. Its pins and rows are the same orders, and
  // picking one does what the order's Add button does; the map has no commands of its own.
  const canAdd = (order: DispatchOrder) =>
    !blocked && selected.length < 3 && !selected.some((s) => s.orderId === order.id);
  const addOrder = (order: DispatchOrder) => {
    setSelected((old) =>
      old.length >= 3 || old.some((s) => s.orderId === order.id)
        ? old
        : [...old, { orderId: order.id, expectedRevision: order.revision }],
    );
  };
  const mapOrders = new Map<string, DispatchOrder>();
  for (const order of board?.readyOrders ?? []) mapOrders.set(order.id, order);
  for (const detail of board?.runs ?? [])
    for (const order of detail.orders) {
      const stop = detail.run.stops.find((s) => s.orderId === order.id);
      // A stop the manager resolved has left the run; its details are no longer shown.
      if (!stop?.resolution && !mapOrders.has(order.id)) mapOrders.set(order.id, order);
    }
  const routeRun = board?.runs.find((detail) => detail.run.id === routeOf);
  const route =
    routeOf === 'next' || !routeRun
      ? selected.map((s) => s.orderId)
      : [...routeRun.run.stops]
          .filter((s) => !s.resolution)
          .sort((a, b) => a.position - b.position)
          .map((s) => s.orderId);
  const mapConfig = useMapConfig();
  const mapToken = mapConfig === undefined ? undefined : (mapConfig.map?.publicToken ?? null);
  const published = usePublishedDeliveryArea(typeof mapToken === 'string' && zones === undefined);
  return (
    <section className="pos-screen pos-dispatch" aria-labelledby="dispatch-title">
      <header className="pos-board-head">
        <h1 className="pos-title" id="dispatch-title">
          Dispatch
        </h1>
        <Button variant="secondary" onClick={onBack}>
          Back
        </Button>
      </header>
      <div className="pos-dispatch-actions">
        <Button
          variant="secondary"
          disabled={loading || busy}
          onClick={() => {
            void load();
          }}
        >
          Refresh dispatch
        </Button>
        <span>
          {connected
            ? 'Live updates connected'
            : 'Live updates reconnecting — refresh before departure'}
        </span>
      </div>
      {loading && <p role="status">Loading dispatch…</p>}
      {readError && <p role="alert">{readError}</p>}
      {error && <p role="alert">{error}</p>}
      {refusal && (
        <div className="pos-dispatch-actions" role="group" aria-label="Fix and try again">
          {refusal.need === 'CLOCK_IN' ? (
            <p>{CLOCK_IN_HINT}</p>
          ) : cashAccess === 'MANAGE' ? (
            <Button
              onClick={() => {
                setBankFor({ shiftId: refusal.shiftId, name: refusal.name });
              }}
            >
              {`Issue bank for ${refusal.name}`}
            </Button>
          ) : (
            <p>Ask a manager to issue the cash bank, then try again.</p>
          )}
        </div>
      )}
      {recovery.failed && (
        <p role="alert">
          Saved dispatch data could not be read. Keep this terminal’s storage intact and ask a
          manager for help.
        </p>
      )}
      {pending && (
        <div role="status">
          <p>
            A saved dispatch change needs confirmation from the hub. Do not repeat it on another
            terminal.
          </p>
          <Button
            disabled={busy || loading}
            onClick={() => {
              void deliver(pending);
            }}
          >
            Retry saved dispatch change
          </Button>
        </div>
      )}
      {(board?.truncated.orders === true ||
        board?.truncated.runs === true ||
        roster?.truncated === true) && (
        <p role="alert">
          More records exist than this board can display. Review open orders and refresh as runs
          leave; do not assume this list is complete.
        </p>
      )}
      <Assignments
        loaded={!!board && !!roster}
        refresh={reads}
        hubNow={
          board
            ? Date.parse(board.asOf) + Math.max(0, displayClock - receivedAt.current)
            : undefined
        }
        disabled={blocked}
        onChanged={() => {
          void load();
        }}
        onIssueBank={
          cashAccess === 'MANAGE'
            ? (who) => {
                setBankFor(who);
              }
            : undefined
        }
      />
      <RouteSuggestions board={board} disabled={blocked} onUse={setSelected} />
      <section aria-labelledby="dispatch-map">
        <h2 id="dispatch-map">Map</h2>
        {board && board.runs.length > 0 && (
          <div className="pos-dispatch-actions" role="group" aria-label="Route on the map">
            <Button
              variant={routeOf === 'next' || !routeRun ? 'primary' : 'secondary'}
              aria-pressed={routeOf === 'next' || !routeRun}
              onClick={() => {
                setRouteOf('next');
              }}
            >
              Show next run
            </Button>
            {board.runs.map((detail) => (
              <Button
                key={detail.run.id}
                variant={routeOf === detail.run.id ? 'primary' : 'secondary'}
                aria-pressed={routeOf === detail.run.id}
                onClick={() => {
                  setRouteOf(detail.run.id);
                }}
              >
                Show {driverName(detail.run.employeeId)}’s stops
              </Button>
            ))}
          </div>
        )}
        <MapPanel
          label="Dispatch map"
          token={mapToken}
          shop={mapConfig?.shop ?? null}
          zones={zones ?? published.zones}
          noDeliveryAreas={noDeliveryAreas ?? published.noDeliveryAreas}
          pins={[...mapOrders.values()].map(pinOf)}
          route={route}
          loader={mapLoader}
          onSelectPin={(id) => {
            const order = board?.readyOrders.find((o) => o.id === id);
            if (order && canAdd(order)) addOrder(order);
          }}
        />
      </section>
      <div className="pos-dispatch-columns">
        <section aria-labelledby="dispatch-ready">
          <h2 id="dispatch-ready">Ready deliveries</h2>
          <label className="pos-dispatch-filter">
            Zone view{' '}
            <select
              value={zone}
              onChange={(e) => {
                setZone(e.target.value);
              }}
            >
              <option value="all">All zones</option>
              <option value="unknown">Zone not recorded</option>
              {[
                ...new Map(
                  board?.readyOrders.flatMap((o) =>
                    o.zone ? [[o.zone.id, o.zone.name] as const] : [],
                  ) ?? [],
                ).entries(),
              ].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {board?.readyOrders.length === 0 && <p>No ready deliveries.</p>}
          {board?.readyOrders
            .filter((o) => zone === 'all' || (o.zone?.id ?? 'unknown') === zone)
            .map((order) => (
              <article className="pos-dispatch-card" key={order.id}>
                <h3>{label(order)}</h3>
                {orderDetails(order)}
                <Button
                  variant="secondary"
                  disabled={
                    blocked || selected.length >= 3 || selected.some((s) => s.orderId === order.id)
                  }
                  onClick={() => {
                    setSelected((old) => [
                      ...old,
                      { orderId: order.id, expectedRevision: order.revision },
                    ]);
                  }}
                >
                  Add {label(order)}
                </Button>
              </article>
            ))}
        </section>
        <section aria-labelledby="dispatch-group">
          <h2 id="dispatch-group">Next run · {selected.length}/3 stops</h2>
          {selected.length === 0 && <p>Select ready orders in delivery order.</p>}
          <ol className="pos-dispatch-selection">
            {selected.map((s, index) => {
              const order = board?.readyOrders.find((o) => o.id === s.orderId),
                name = order ? label(order) : 'Changed order';
              return (
                <li key={s.orderId}>
                  <strong>{name}</strong>
                  <div className="pos-dispatch-actions">
                    <Button
                      variant="secondary"
                      disabled={blocked || index === 0}
                      aria-label={`Move ${name} earlier`}
                      onClick={() => {
                        move(index, -1);
                      }}
                    >
                      ↑
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={blocked || index === selected.length - 1}
                      aria-label={`Move ${name} later`}
                      onClick={() => {
                        move(index, 1);
                      }}
                    >
                      ↓
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={blocked}
                      onClick={() => {
                        setSelected((old) => old.filter((o) => o.orderId !== s.orderId));
                      }}
                    >
                      Remove {name}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
          <h3>Choose a driver</h3>
          {roster?.drivers.map((d) => {
            const needs = d.shift ? rosterNeeds(d) : [];
            const onRun =
              d.shift?.activeRunId != null ||
              !!board?.runs.some((r) => r.run.employeeId === d.employeeId);
            const shiftId = d.shift?.id;
            return (
              <div className="pos-dispatch-driver" key={d.employeeId}>
                <Button
                  variant={driver?.employeeId === d.employeeId ? 'primary' : 'secondary'}
                  disabled={blocked || !isAvailable(d.employeeId)}
                  onClick={() => {
                    if (d.shift)
                      setDriver({
                        shiftId: d.shift.id,
                        version: d.shift.version,
                        employeeId: d.employeeId,
                        name: d.name,
                      });
                  }}
                >
                  Choose {d.name}
                </Button>
                <span>
                  {onRun
                    ? 'On a delivery run'
                    : !d.shift
                      ? 'Not clocked in'
                      : needs.length
                        ? needsText(needs)
                        : !isAvailable(d.employeeId)
                          ? 'Unavailable'
                          : driver?.employeeId === d.employeeId
                            ? 'Selected'
                            : 'Available'}
                </span>
                {!onRun && shiftId && needs.includes('CASH_BANK') && cashAccess === 'MANAGE' && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setBankFor({ shiftId, name: d.name });
                    }}
                  >
                    {`Issue bank for ${d.name}`}
                  </Button>
                )}
              </div>
            );
          })}
          {selectionChanged && (
            <p role="alert">
              Your selection changed on the hub. Remove and reselect the changed orders or driver
              before departure.
            </p>
          )}
          <Button
            disabled={blocked || !selected.length || !driver || selectionChanged}
            onClick={() => {
              if (driver)
                setConfirm({
                  type: 'DEPART',
                  runId: crypto.randomUUID(),
                  shiftId: driver.shiftId,
                  expectedShiftVersion: driver.version,
                  stops: [...selected],
                });
            }}
          >
            Review departure
          </Button>
        </section>
      </div>
      <section aria-labelledby="dispatch-runs">
        <h2 id="dispatch-runs">Drivers on the road</h2>
        {board?.runs.length === 0 && <p>No active delivery runs.</p>}
        {board?.runs.map((detail) => (
          <article className="pos-dispatch-run" key={detail.run.id}>
            <h3>{driverName(detail.run.employeeId)}</h3>
            <ol>
              {detail.orders.map((order) => {
                const stop = detail.run.stops.find((s) => s.orderId === order.id);
                const delivered = stop?.deliveredAt;
                const review = (type: 'REPORT_FAILURE' | 'RESOLVE_RETRY' | 'RESOLVE_CANCEL') => {
                  setReason('');
                  setFoodReady(false);
                  const base = {
                    runId: detail.run.id,
                    expectedVersion: detail.run.version,
                    orderId: order.id,
                    expectedRevision: order.revision,
                    reason: '',
                  };
                  setConfirm(
                    type === 'RESOLVE_RETRY'
                      ? { ...base, type, foodReady: true }
                      : { ...base, type },
                  );
                };
                return (
                  <li key={order.id}>
                    <h4>
                      {label(order)}
                      {delivered ? ' · Delivered' : ''}
                    </h4>
                    {stop?.resolution ? (
                      <>
                        <strong>
                          {stop.resolution.outcome === 'RETRY'
                            ? 'Retry authorized by manager'
                            : 'Cancelled by manager'}
                        </strong>
                        <p>{stop.resolution.reason}</p>
                      </>
                    ) : (
                      orderDetails(order)
                    )}
                    {stop?.failure && !stop.resolution && (
                      <>
                        <strong>Delivery failed — manager resolution needed</strong>
                        <p>{stop.failure.reason}</p>
                        <div className="pos-dispatch-actions">
                          <Button
                            disabled={blocked}
                            onClick={() => {
                              review('RESOLVE_RETRY');
                            }}
                          >
                            Retry delivery {label(order)}
                          </Button>
                          <Button
                            variant="secondary"
                            disabled={blocked}
                            onClick={() => {
                              review('RESOLVE_CANCEL');
                            }}
                          >
                            Cancel delivery {label(order)}
                          </Button>
                        </div>
                      </>
                    )}
                    {!delivered && !stop?.failure && !stop?.resolution && (
                      <div className="pos-dispatch-actions">
                        <Button
                          variant="secondary"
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
                          Mark {label(order)} delivered
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={blocked}
                          onClick={() => {
                            review('REPORT_FAILURE');
                          }}
                        >
                          Report problem with {label(order)}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            {detail.run.stops.some((s) => !s.deliveredAt && !s.resolution) && (
              <p>Undelivered stops need confirmation or manager attention before return.</p>
            )}
            <Button
              disabled={blocked || detail.run.stops.some((s) => !s.deliveredAt && !s.resolution)}
              onClick={() => {
                setConfirm({
                  type: 'RETURN',
                  runId: detail.run.id,
                  expectedVersion: detail.run.version,
                });
              }}
            >
              Return {driverName(detail.run.employeeId)}
            </Button>
          </article>
        ))}
      </section>
      {bankFor && (
        <Sheet
          open
          title={`Cash bank — ${bankFor.name}`}
          onClose={closeBank}
          actions={
            <Button variant="secondary" onClick={closeBank}>
              Done
            </Button>
          }
        >
          {/* The drivers' own cash screen: Issue starting bank is there, nothing new built. */}
          <CashPanel
            scope={{ employeeId, deviceId, locationId }}
            shiftId={bankFor.shiftId}
            driverName={bankFor.name}
            canManage
          />
        </Sheet>
      )}
      {confirm && (
        <Sheet
          open
          title={`Confirm ${confirmationLabel}`}
          onClose={() => {
            if (!busy) setConfirm(undefined);
          }}
          actions={
            <div className="pos-dispatch-actions">
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setConfirm(undefined);
                }}
              >
                Keep reviewing
              </Button>
              <Button
                disabled={
                  blocked ||
                  !currentCommand(confirm) ||
                  ('reason' in confirm && !reason.trim()) ||
                  (confirm.type === 'RESOLVE_RETRY' && !foodReady)
                }
                onClick={send}
              >
                Confirm {confirmationLabel}
              </Button>
            </div>
          }
        >
          {confirm.type === 'DEPART' ? (
            <>
              <p>
                {driver?.name} · {confirm.stops.length} stops, in this order:
              </p>
              <ol>
                {confirm.stops.map((s) => {
                  const order = board?.readyOrders.find((o) => o.id === s.orderId);
                  return (
                    <li key={s.orderId}>
                      {order
                        ? `${label(order)} · ${order.customer?.name ?? 'Customer'} · ${order.customer?.address?.line1 ?? 'Address not recorded'}`
                        : 'Order changed'}
                    </li>
                  );
                })}
              </ol>
              <p>Confirm the driver has these orders and is leaving now.</p>
            </>
          ) : (
            <div>
              <p>
                {confirmationRun ? driverName(confirmationRun.run.employeeId) : 'Driver'}
                {confirm.type !== 'RETURN'
                  ? ` · ${confirmationRun?.orders
                      .filter((o) => o.id === confirm.orderId)
                      .map((o) => `${label(o)} · ${o.customer?.name ?? 'Customer'}`)
                      .join('')}`
                  : ''}
              </p>
              <p>
                {confirm.type === 'DELIVER'
                  ? 'Confirm this order reached the customer. This does not record payment.'
                  : confirm.type === 'REPORT_FAILURE'
                    ? 'Record why this delivery could not be completed. A manager must resolve it before return.'
                    : confirm.type === 'RESOLVE_RETRY'
                      ? 'Return this order to ready deliveries. Confirm the food is ready; this will not send another kitchen ticket.'
                      : confirm.type === 'RESOLVE_CANCEL'
                        ? 'Cancel this delivery and notify the kitchen. Payment stays unchanged; any refund must be handled separately.'
                        : 'Confirm the driver has returned. This does not settle cash or close the shift.'}
              </p>
              {'reason' in confirm && (
                <label className="pos-dispatch-filter">
                  Reason
                  <textarea
                    className="pos-input"
                    value={reason}
                    maxLength={200}
                    onChange={(e) => {
                      setReason(e.target.value);
                    }}
                  />
                </label>
              )}
              {confirm.type === 'RESOLVE_RETRY' && (
                <label className="pos-dispatch-readiness">
                  <input
                    type="checkbox"
                    checked={foodReady}
                    onChange={(e) => {
                      setFoodReady(e.target.checked);
                    }}
                  />
                  I confirmed the food is ready for another delivery
                </label>
              )}
            </div>
          )}
          {!currentCommand(confirm) && (
            <p role="alert">
              Your selection changed on the hub. Close this review and check the latest information.
            </p>
          )}
        </Sheet>
      )}
    </section>
  );
}
