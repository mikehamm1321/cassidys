import { useEffect, useRef, useState } from 'react';
import type {
  DispatchOrder,
  DispatchPlanCommand,
  DispatchPlanResponse,
  DriverNeed,
  PlanDriver,
  PlanWaitingReason,
  PlannedRun,
} from '@cassidys/contracts';
import { formatShopTime } from '../shell/shopTime';
import { Button, Sheet } from '@cassidys/ui';
import { ApiError, describeError } from '../api';
import { CLOCK_IN_HINT, needsText, readinessRefusal } from './needs';
import { getDispatchPlan, sendPlanCommand, type SavedPlanCommand } from '../api/dispatch-plan';
import './assignments.css';

type Plan = Extract<DispatchPlanResponse, { status: 'OK' }>;
type View =
  | { kind: 'none' }
  | { kind: 'denied' }
  | { kind: 'failed' }
  | { kind: 'off' }
  | { kind: 'not-configured' }
  | { kind: 'ok'; plan: Plan };

/** Who an order may be moved to: anyone at the shop except the run it is on. */
interface Chooser {
  orderId: string;
  name: string;
  fromShiftId: string | null;
}

const MAX_STOPS = 3;
const label = (order: DispatchOrder) =>
  order.displayNumber === null ? `Order ${order.id.slice(-6)}` : `#${String(order.displayNumber)}`;
const denied = (error: unknown) => error instanceof ApiError && [401, 403].includes(error.status);
/** The press may have reached the hub: offer the same press again, with the same key. */
const uncertain = (error: unknown) =>
  !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.retryable;
const WAITING_WORDS: Record<PlanWaitingReason, string> = {
  NO_DRIVER: 'Waiting for a driver',
  NOT_READY: 'Still being made',
  HELD: 'Held by a manager',
};
const STATE_ORDER: Record<PlanDriver['state'], number> = { AT_SHOP: 0, OUT: 1, UNAVAILABLE: 2 };
const placeInLine = (driver: PlanDriver) =>
  driver.state === 'OUT'
    ? 'On the road'
    : driver.needs?.length
      ? needsText(driver.needs)
      : driver.state === 'UNAVAILABLE'
        ? 'Unavailable'
        : driver.lineNumber === 1
          ? 'Next up'
          : driver.lineNumber === null
            ? 'At the shop'
            : `Number ${String(driver.lineNumber)} in line`;

function LockMark() {
  return (
    <svg
      className="pos-assign-lock"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="7" width="10" height="8" rx="1.5" fill="currentColor" />
      <path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

/**
 * Automatic delivery assignment on the dispatch board (AUTO_DISPATCH.md): the line of drivers,
 * the run the hub planned for each, and the orders waiting. Every change here is a plan
 * command the hub checks; the board's own pick-and-depart flow stays as it was and always wins.
 * When the feature is off, not set up or unreachable the panel is one quiet line, and a person
 * the hub will not show the plan to gets no panel at all.
 */
export function Assignments({
  loaded,
  refresh,
  hubNow,
  disabled,
  onChanged,
  onIssueBank,
}: {
  /** The board has data on screen; false after a purge, which also clears this panel. */
  loaded: boolean;
  /** Goes up each time the board is read, so the panel reads with it. */
  refresh: number;
  /** The board's estimate of the hub's clock now, for the late marking. */
  hubNow: number | undefined;
  /** The board is busy or blocked: no plan command either. */
  disabled: boolean;
  /** Read the board again (which reads this panel again). */
  onChanged: () => void;
  /** Q-82: open the issue-bank screen for a driver (only for someone who may issue it). */
  onIssueBank?: ((driver: { shiftId: string; name: string }) => void) | undefined;
}) {
  const [view, setView] = useState<View>({ kind: 'none' });
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  // Q-82: a Start refused for a missing clock-in or bank keeps the hub's words and the fix.
  const [refused, setRefused] = useState<{ need: DriverNeed; shiftId: string }>();
  const [retry, setRetry] = useState<SavedPlanCommand>();
  const [chooser, setChooser] = useState<Chooser>();
  const [foodCheck, setFoodCheck] = useState<PlannedRun>();
  const latest = useRef(0),
    lock = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      latest.current++;
    };
  }, []);
  useEffect(() => {
    const version = ++latest.current;
    if (!loaded) {
      // The board dropped its customer details; so does this panel.
      setView({ kind: 'none' });
      setChooser(undefined);
      setFoodCheck(undefined);
      return;
    }
    const controller = new AbortController();
    getDispatchPlan(controller.signal)
      .then((response) => {
        if (version !== latest.current) return;
        setView(
          response.status === 'OK'
            ? { kind: 'ok', plan: response }
            : response.status === 'OFF'
              ? { kind: 'off' }
              : { kind: 'not-configured' },
        );
      })
      .catch((cause: unknown) => {
        if (version !== latest.current) return;
        setView(denied(cause) ? { kind: 'denied' } : { kind: 'failed' });
      });
    return () => {
      controller.abort();
    };
  }, [loaded, refresh]);

  const blocked = disabled || sending || view.kind !== 'ok';
  // Read through a function: the panel may unmount (sign-out) while a command is in flight.
  const mounted = () => alive.current;
  const deliver = async (saved: SavedPlanCommand) => {
    if (lock.current || disabled || !mounted()) return;
    lock.current = true;
    setSending(true);
    setMessage('');
    setRefused(undefined);
    setRetry(undefined);
    setChooser(undefined);
    setFoodCheck(undefined);
    try {
      await sendPlanCommand(saved);
    } catch (cause) {
      if (!mounted()) return;
      const need = readinessRefusal(cause);
      const command = saved.command;
      if (need && 'shiftId' in command) setRefused({ need, shiftId: command.shiftId });
      setMessage(
        cause instanceof ApiError && cause.status === 409 && !need
          ? 'The assigned runs changed while you were looking. The latest is shown: check it and try again.'
          : describeError(cause),
      );
      if (uncertain(cause)) setRetry(saved);
    } finally {
      lock.current = false;
      if (mounted()) {
        setSending(false);
        onChanged();
      }
    }
  };
  const press = (command: DispatchPlanCommand) => {
    if (blocked || lock.current) return;
    void deliver({ key: crypto.randomUUID(), command });
  };

  if (view.kind === 'none' || view.kind === 'denied') return null;
  if (view.kind !== 'ok')
    return (
      <p className="pos-assign-quiet">
        {view.kind === 'off'
          ? 'Automatic assignment is off.'
          : view.kind === 'not-configured'
            ? 'Automatic assignment needs the shop’s position (Back office, Store settings).'
            : 'Automatic assignment is unavailable right now. Use the board below.'}
      </p>
    );

  const { plan } = view;
  const drivers = [...plan.drivers].sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      (a.lineNumber ?? Number.MAX_SAFE_INTEGER) - (b.lineNumber ?? Number.MAX_SAFE_INTEGER),
  );
  const runOf = (shiftId: string) => plan.runs.find((r) => r.shiftId === shiftId);
  // A run whose driver is not in the list still shows, after the drivers.
  const orphans = plan.runs.filter((r) => !plan.drivers.some((d) => d.shiftId === r.shiftId));
  const inLine = drivers.filter((d) => d.state === 'AT_SHOP');
  const late = (order: DispatchOrder) =>
    order.promisedAt !== null && hubNow !== undefined && Date.parse(order.promisedAt) < hubNow;
  const orderLine = (order: DispatchOrder, ready: boolean) => (
    <>
      <strong>{label(order)}</strong>
      {' · '}
      {order.customer?.address?.line1 ?? 'Address not recorded'}
      {order.promisedAt ? ` · Due ${formatShopTime(order.promisedAt)}` : ''}
      {late(order) ? ' · Late' : ''}
      {ready ? '' : ' · Not marked ready'}
    </>
  );
  const runFor = (run: PlannedRun, name: string) => {
    const ids = run.stops.map((s) => s.order.id);
    const reorder = (index: number, direction: number) => {
      const next = [...ids];
      const [moved] = next.splice(index, 1);
      if (moved === undefined) return;
      next.splice(index + direction, 0, moved);
      press({
        type: 'REORDER',
        shiftId: run.shiftId,
        expectedVersion: run.version,
        orderIds: next,
      });
    };
    return (
      <div className="pos-assign-run">
        <ol className="pos-assign-stops">
          {run.stops.map((stop, index) => {
            const number = label(stop.order);
            return (
              <li key={stop.order.id}>
                <p>{orderLine(stop.order, stop.ready)}</p>
                <div className="pos-dispatch-actions">
                  <Button
                    disabled={blocked || index === 0}
                    onClick={() => {
                      reorder(index, -1);
                    }}
                  >
                    {`Move ${number} up`}
                  </Button>
                  <Button
                    disabled={blocked || index === run.stops.length - 1}
                    onClick={() => {
                      reorder(index, 1);
                    }}
                  >
                    {`Move ${number} down`}
                  </Button>
                  <Button
                    disabled={blocked}
                    onClick={() => {
                      setChooser({
                        orderId: stop.order.id,
                        name: number,
                        fromShiftId: run.shiftId,
                      });
                    }}
                  >
                    {`Move ${number} to…`}
                  </Button>
                  <Button
                    disabled={blocked}
                    onClick={() => {
                      press({ type: 'HOLD', orderId: stop.order.id });
                    }}
                  >
                    {`Hold ${number}`}
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
        {/* A locked run says so below, once; the planner's own reason starts a sentence. */}
        {!run.locked && <p>{run.reason.charAt(0).toUpperCase() + run.reason.slice(1)}</p>}
        {run.waitMinutes > 0 && <p>Food up in about {String(run.waitMinutes)} min</p>}
        {run.locked && (
          <p className="pos-assign-locked">
            <LockMark /> Set by a manager
          </p>
        )}
        <div className="pos-dispatch-actions">
          <Button
            variant="primary"
            disabled={blocked}
            onClick={() => {
              if (run.stops.some((s) => !s.ready)) {
                setFoodCheck(run);
                return;
              }
              press({
                type: 'START',
                shiftId: run.shiftId,
                expectedVersion: run.version,
                runId: crypto.randomUUID(),
                foodInHand: false,
              });
            }}
          >
            {`Start run for ${name}`}
          </Button>
          <Button
            disabled={blocked}
            onClick={() => {
              press({
                type: run.locked ? 'UNLOCK' : 'LOCK',
                shiftId: run.shiftId,
                expectedVersion: run.version,
              });
            }}
          >
            {run.locked ? `Let the planner manage ${name}’s run` : `Lock ${name}’s run`}
          </Button>
        </div>
      </div>
    );
  };
  const targets = chooser ? inLine.filter((d) => d.shiftId !== chooser.fromShiftId) : [];
  // Drivers on shift who cannot leave yet: the board says why no run is going to them.
  const stuck = drivers.filter((d) => d.state !== 'OUT' && d.needs?.length);
  const nameOf = (shiftId: string) =>
    plan.drivers.find((d) => d.shiftId === shiftId)?.name ??
    plan.runs.find((r) => r.shiftId === shiftId)?.driverName ??
    'the driver';
  const bankButton = (shiftId: string) =>
    onIssueBank ? (
      <Button
        disabled={disabled || sending}
        onClick={() => {
          onIssueBank({ shiftId, name: nameOf(shiftId) });
        }}
      >
        {`Issue bank for ${nameOf(shiftId)}`}
      </Button>
    ) : (
      <p>Ask a manager to issue the cash bank (Drivers, Issue bank).</p>
    );
  return (
    <section className="pos-assign" aria-labelledby="dispatch-assigned">
      <div className="pos-board-head">
        <h2 id="dispatch-assigned">Assigned runs</h2>
        <Button
          disabled={blocked}
          onClick={() => {
            press({ type: 'REPLAN' });
          }}
        >
          Plan again now
        </Button>
      </div>
      {sending && <p role="status">Sending…</p>}
      {message && (
        <div role="alert" className="pos-assign-alert">
          <p>{message}</p>
          {refused?.need === 'CLOCK_IN' && <p>{CLOCK_IN_HINT}</p>}
          {refused?.need === 'CASH_BANK' && bankButton(refused.shiftId)}
          {retry && (
            <Button
              disabled={disabled || sending}
              onClick={() => {
                void deliver(retry);
              }}
            >
              Try again
            </Button>
          )}
        </div>
      )}
      <h3>Drivers</h3>
      {drivers.length === 0 && orphans.length === 0 && <p>No driver is clocked in.</p>}
      {drivers.map((driver) => {
        const run = runOf(driver.shiftId);
        return (
          <article className="pos-assign-driver" key={driver.shiftId}>
            <h4>{`${driver.name} · ${placeInLine(driver)}`}</h4>
            {run
              ? runFor(run, driver.name)
              : driver.state === 'AT_SHOP' && <p>{`No run for ${driver.name} yet.`}</p>}
            {driver.state !== 'OUT' && driver.needs && (
              <div className="pos-dispatch-actions">
                <p>{`No run is planned for ${driver.name} until this is done.`}</p>
                {driver.needs.includes('CLOCK_IN') && <p>{CLOCK_IN_HINT}</p>}
                {driver.needs.includes('CASH_BANK') && bankButton(driver.shiftId)}
              </div>
            )}
          </article>
        );
      })}
      {orphans.map((run) => (
        <article className="pos-assign-driver" key={run.shiftId}>
          <h4>{run.driverName}</h4>
          {runFor(run, run.driverName)}
        </article>
      ))}
      <h3>Waiting</h3>
      {plan.waiting.length === 0 && <p>No orders waiting.</p>}
      {inLine.length === 0 &&
        stuck.length > 0 &&
        plan.waiting.some((w) => w.reason === 'NO_DRIVER') && (
          <p role="status">
            {`No driver can leave yet: ${stuck.map((d) => `${d.name} (${needsText(d.needs ?? []).toLowerCase()})`).join(', ')}.`}
          </p>
        )}
      <ul className="pos-assign-waiting">
        {plan.waiting.map((item) => {
          const number = label(item.order);
          return (
            <li key={item.order.id}>
              <p>{orderLine(item.order, item.ready)}</p>
              <p>{WAITING_WORDS[item.reason]}</p>
              <div className="pos-dispatch-actions">
                <Button
                  disabled={blocked}
                  onClick={() => {
                    setChooser({ orderId: item.order.id, name: number, fromShiftId: null });
                  }}
                >
                  {`Assign ${number} to…`}
                </Button>
                {item.reason === 'HELD' ? (
                  <Button
                    disabled={blocked}
                    onClick={() => {
                      press({ type: 'RELEASE', orderId: item.order.id });
                    }}
                  >
                    {`Release ${number}`}
                  </Button>
                ) : (
                  <Button
                    disabled={blocked}
                    onClick={() => {
                      press({ type: 'HOLD', orderId: item.order.id });
                    }}
                  >
                    {`Hold ${number}`}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {chooser && (
        <Sheet
          open
          title={`${chooser.fromShiftId ? 'Move' : 'Assign'} ${chooser.name} to…`}
          onClose={() => {
            setChooser(undefined);
          }}
          actions={
            <Button
              onClick={() => {
                setChooser(undefined);
              }}
            >
              Keep it where it is
            </Button>
          }
        >
          {targets.length === 0 && <p>No other driver is at the shop.</p>}
          <div className="pos-assign-choices">
            {targets.map((driver) => {
              const stops = runOf(driver.shiftId)?.stops.length ?? 0;
              return (
                <Button
                  key={driver.shiftId}
                  disabled={blocked || stops >= MAX_STOPS}
                  onClick={() => {
                    press({ type: 'ASSIGN', orderId: chooser.orderId, shiftId: driver.shiftId });
                  }}
                >
                  {`Give ${chooser.name} to ${driver.name}`}
                  {stops >= MAX_STOPS ? ' (run is full)' : ''}
                </Button>
              );
            })}
          </div>
        </Sheet>
      )}
      {foodCheck && (
        <Sheet
          open
          title="Is all the food for this run in the bag?"
          onClose={() => {
            setFoodCheck(undefined);
          }}
          actions={
            <div className="pos-dispatch-actions">
              <Button
                onClick={() => {
                  setFoodCheck(undefined);
                }}
              >
                Not yet
              </Button>
              <Button
                variant="primary"
                disabled={blocked}
                onClick={() => {
                  press({
                    type: 'START',
                    shiftId: foodCheck.shiftId,
                    expectedVersion: foodCheck.version,
                    runId: crypto.randomUUID(),
                    foodInHand: true,
                  });
                }}
              >
                Yes, start the run
              </Button>
            </div>
          }
        >
          <p>
            {`Not marked ready: ${foodCheck.stops
              .filter((s) => !s.ready)
              .map((s) => label(s.order))
              .join(', ')}. Starting the run marks every order ready.`}
          </p>
        </Sheet>
      )}
    </section>
  );
}
