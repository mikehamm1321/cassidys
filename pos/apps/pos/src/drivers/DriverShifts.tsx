import { useCallback, useEffect, useRef, useState } from 'react';
import type { DriverShift, DriverShiftCommand } from '@cassidys/contracts';
import { parseDecimalToCents } from '@cassidys/domain';
import { Button, Sheet } from '@cassidys/ui';
import { ApiError, describeError, staffToken } from '../api';
import {
  getDriverRoster,
  getDriverShift,
  sendDriverCommand,
  type SavedDriverCommand,
} from '../api/driver-shifts';
import { openDispatchFeed } from '../api/realtime';
import { formatCents } from '../builder/format';
import { CashPanel } from './CashPanel';
import { CLOCK_IN_HINT, needsText, rosterNeeds } from '../dispatch/needs';
import {
  driverPendingKey,
  readDriverPending,
  writeDriverPending,
  clearDriverPending,
} from './pending';

type Roster = Awaited<ReturnType<typeof getDriverRoster>>;
interface Selection {
  employeeId: string;
  name: string;
  shiftId?: string | undefined;
}
const denied = (error: unknown) => error instanceof ApiError && [401, 403].includes(error.status);

export function DriverShifts({
  employeeId,
  deviceId,
  locationId,
  canManage,
  cashAccess = 'NONE',
  onBack,
}: {
  employeeId: string;
  deviceId: string;
  locationId: string;
  canManage: boolean;
  cashAccess?: 'NONE' | 'OWN' | 'MANAGE' | undefined;
  onBack?: (() => void) | undefined;
}) {
  const prefix = driverPendingKey(employeeId, deviceId);
  const [recovery] = useState(() => {
    try {
      return { saved: readDriverPending(prefix), failed: false };
    } catch {
      return { saved: undefined, failed: true };
    }
  });
  const [pending, setPending] = useState(recovery.saved);
  const [roster, setRoster] = useState<Roster>();
  const [selected, setSelected] = useState<Selection>();
  const [cashTarget, setCashTarget] = useState<Selection>();
  const selectionRef = useRef<Selection | undefined>(undefined);
  const [detail, setDetail] = useState<DriverShift>();
  const [bank, setBank] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [connected, setConnected] = useState(false);
  const alive = useRef(true),
    lock = useRef(false),
    readVersion = useRef(0);
  const token = useRef(staffToken());
  const active = useCallback(() => alive.current && token.current === staffToken(), []);
  const load = useCallback(async () => {
    const version = ++readVersion.current;
    const selection = selectionRef.current;
    setLoading(true);
    const observe = <T,>(read: Promise<T>): Promise<T> =>
      read.catch((cause: unknown) => {
        if (active() && denied(cause)) {
          readVersion.current++;
          setRoster(undefined);
          setDetail(undefined);
          setReadError(describeError(cause));
          setLoading(false);
        }
        throw cause;
      });
    try {
      const [nextRoster, nextDetail] = await Promise.all([
        observe(getDriverRoster()),
        observe(
          selection?.shiftId ? getDriverShift(selection.shiftId) : Promise.resolve(undefined),
        ),
      ]);
      if (!active() || version !== readVersion.current) return;
      setRoster(nextRoster);
      setDetail(nextDetail);
      setReadError('');
    } catch (cause) {
      if (!active() || version !== readVersion.current) return;
      readVersion.current++;
      setRoster(undefined);
      setDetail(undefined);
      setReadError(describeError(cause));
      setLoading(false);
    } finally {
      if (active() && version === readVersion.current) setLoading(false);
    }
  }, [active]);
  useEffect(() => {
    alive.current = true;
    void load();
    const feed = openDispatchFeed({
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
  const close = () => {
    if (lock.current) return;
    selectionRef.current = undefined;
    setSelected(undefined);
    setDetail(undefined);
    setConfirmClose(false);
    readVersion.current++;
    setLoading(false);
  };
  const choose = (selection: Selection) => {
    selectionRef.current = selection;
    setSelected(selection);
    setDetail(undefined);
    setBank('');
    setConfirmClose(false);
    setError('');
    void load();
  };
  const deliver = async (saved: SavedDriverCommand) => {
    if (lock.current || !active()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    let acknowledged = false;
    try {
      await sendDriverCommand(saved);
      acknowledged = true;
      if (!active()) return;
      clearDriverPending(prefix, saved.key);
      setPending(readDriverPending(prefix));
      selectionRef.current = undefined;
      setSelected(undefined);
      setDetail(undefined);
      setConfirmClose(false);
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
        try {
          clearDriverPending(prefix, saved.key);
          setPending(readDriverPending(prefix));
        } catch {
          setError(
            'Could not update the saved shift request on this terminal. Keep it for recovery and try again when storage is available.',
          );
          return;
        }
        await load();
      }
      if (denied(cause)) {
        readVersion.current++;
        setRoster(undefined);
        setDetail(undefined);
        setReadError(describeError(cause));
        setLoading(false);
      }
      setError(describeError(cause));
    } finally {
      lock.current = false;
      if (active()) setBusy(false);
    }
  };
  const send = (command: DriverShiftCommand) => {
    if (lock.current || busy || pending || recovery.failed || loading || readError || !active())
      return;
    const saved = { key: crypto.randomUUID(), command };
    try {
      writeDriverPending(prefix, saved);
    } catch {
      setError(
        'Could not save the shift request on this terminal. Free local storage before trying again.',
      );
      return;
    }
    setPending(saved);
    void deliver(saved);
  };
  const start = () => {
    if (!selected) return;
    let bankCents: number;
    try {
      bankCents = parseDecimalToCents(bank);
      if (bankCents < 0) throw new Error('Negative');
    } catch {
      setError('Enter a starting bank of zero or more, with no more than two decimal places.');
      return;
    }
    send({
      type: 'OPEN',
      shiftId: crypto.randomUUID(),
      employeeId: selected.employeeId,
      bankCents,
    });
  };
  const blocked = busy || pending !== undefined || recovery.failed || loading || !!readError;
  const eligible =
    roster?.drivers.find((driver) => driver.employeeId === selected?.employeeId)?.eligible === true;
  const selectedRow = roster?.drivers.find((driver) => driver.employeeId === selected?.employeeId);
  const onRun = !!selectedRow?.shift?.activeRunId;
  // Q-82: what this driver still needs before leaving on a run.
  const selectedNeeds = selectedRow?.shift && !onRun ? rosterNeeds(selectedRow) : [];
  if (cashTarget)
    return (
      <section className="pos-screen pos-driver-shifts">
        <Button
          onClick={() => {
            setCashTarget(undefined);
            void load();
          }}
        >
          Back to driver shifts
        </Button>
        <CashPanel
          scope={{ employeeId, deviceId, locationId }}
          shiftId={cashTarget.shiftId}
          driverName={cashTarget.name}
          canManage={cashAccess === 'MANAGE'}
        />
      </section>
    );
  return (
    <section className="pos-screen pos-driver-shifts" aria-labelledby="driver-shifts-title">
      <header className="pos-board-head">
        <h1 className="pos-title" id="driver-shifts-title">
          Driver shifts
        </h1>
        {cashAccess !== 'NONE' && (
          <Button
            disabled={blocked}
            onClick={() => {
              setCashTarget({
                employeeId,
                name: cashAccess === 'MANAGE' ? 'Drawer setup and recovery' : 'My shift',
              });
            }}
          >
            Cash records and recovery
          </Button>
        )}
        {onBack && (
          <Button variant="secondary" onClick={onBack}>
            Back
          </Button>
        )}
      </header>
      <p>
        Record the starting bank and delivery availability. Ending the driver shift does not settle
        cash or record payroll time.
      </p>
      {!connected && (
        <p role="status">Live availability is reconnecting. Refresh before assigning deliveries.</p>
      )}
      {recovery.failed && (
        <p role="alert">
          A saved shift request could not be read. Keep this terminal’s data and ask a manager to
          recover it before making another change.
        </p>
      )}
      {pending && (
        <div className="pos-driver-pending" role="status">
          <p>
            A shift change is awaiting confirmation. Retry the saved request before making another
            change.
          </p>
          <Button
            disabled={busy}
            onClick={() => {
              void deliver(pending);
            }}
          >
            Retry saved shift change
          </Button>
        </div>
      )}
      {error && !selected && <p role="alert">{error}</p>}
      {readError && <p role="alert">{readError}</p>}
      <Button
        variant="secondary"
        disabled={busy || loading}
        onClick={() => {
          void load();
        }}
      >
        Refresh roster
      </Button>
      {loading && <p role="status">Loading current driver shifts…</p>}
      {roster?.truncated && (
        <p role="alert">
          Showing the first 100 drivers. This roster is incomplete; ask a manager to review staff
          records.
        </p>
      )}
      {roster?.drivers.length === 0 && <p>No active drivers are configured.</p>}
      <div className="pos-driver-list">
        {roster?.drivers.map((driver) => (
          <article className="pos-driver-card" key={driver.employeeId}>
            <h2>
              {driver.name}
              {driver.employeeId === employeeId ? ' (you)' : ''}
            </h2>
            <p>
              {driver.shift?.cashSettled
                ? 'Cash settled — end the driver shift'
                : !driver.eligible
                  ? 'Inactive or no longer a driver — unavailable for dispatch'
                  : !driver.shift
                    ? 'No driver shift yet'
                    : driver.shift.activeRunId
                      ? 'On a delivery run'
                      : rosterNeeds(driver).length
                        ? `Cannot leave on a run yet: ${needsText(rosterNeeds(driver)).toLowerCase()}`
                        : driver.shift.availability === 'AVAILABLE'
                          ? 'Available for dispatch'
                          : 'Unavailable for dispatch'}
            </p>
            {(canManage || driver.employeeId === employeeId) && (
              <Button
                disabled={blocked || (!driver.shift && !driver.eligible)}
                variant="secondary"
                onClick={() => {
                  choose({
                    employeeId: driver.employeeId,
                    name: driver.name,
                    shiftId: driver.shift?.id,
                  });
                }}
              >
                {driver.shift ? 'Manage' : 'Start driver shift:'} {driver.name}
              </Button>
            )}
          </article>
        ))}
      </div>
      {selected && (
        <Sheet
          open
          title={`${selected.shiftId ? 'Driver shift' : 'Start driver shift'} — ${selected.name}`}
          onClose={close}
          actions={
            <Button variant="secondary" disabled={busy} onClick={close}>
              Close
            </Button>
          }
        >
          {error && <p role="alert">{error}</p>}
          {readError && <p role="alert">{readError}</p>}
          {loading && <p role="status">Loading current shift…</p>}
          {pending && (
            <p role="status">
              The saved change is awaiting hub confirmation. Close this panel to retry it.
            </p>
          )}
          {!selected.shiftId ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                start();
              }}
            >
              <label className="pos-driver-bank-label">
                Starting bank (USD)
                <input
                  className="ui-input"
                  inputMode="decimal"
                  maxLength={24}
                  value={bank}
                  onChange={(event) => {
                    setBank(event.target.value);
                  }}
                  disabled={blocked}
                />
              </label>
              <p>
                Enter the bank counted for this shift. This records the amount; it does not issue
                cash.
              </p>
              <Button type="submit" disabled={blocked || !eligible}>
                Start driver shift
              </Button>
            </form>
          ) : (
            detail && (
              <>
                <p>Declared starting bank: {formatCents(detail.bankCents)}</p>
                {selectedNeeds.includes('CASH_BANK') && (
                  <p role="status">
                    {`No cash bank issued yet: ${selected.name} cannot leave on a run until it is.`}
                    {cashAccess === 'MANAGE'
                      ? ' Use Issue bank below.'
                      : ' Ask a manager to issue it.'}
                  </p>
                )}
                {selectedNeeds.includes('CLOCK_IN') && (
                  <p role="status">{`${selected.name} is not clocked in. ${CLOCK_IN_HINT}`}</p>
                )}
                {selectedNeeds.includes('CASH_BANK') && cashAccess === 'MANAGE' && (
                  <Button
                    disabled={blocked}
                    onClick={() => {
                      setCashTarget(selected);
                      close();
                    }}
                  >
                    {`Issue bank for ${selected.name}`}
                  </Button>
                )}
                {cashAccess !== 'NONE' &&
                  (cashAccess === 'MANAGE' || selected.employeeId === employeeId) && (
                    <Button
                      disabled={blocked}
                      onClick={() => {
                        setCashTarget(selected);
                        close();
                      }}
                    >
                      Cash collection and settlement
                    </Button>
                  )}
                {onRun && (
                  <p>
                    Return the active delivery run before changing availability or ending the shift.
                  </p>
                )}
                <p>
                  {detail.status === 'CLOSED'
                    ? 'This operational shift is closed. Cash settlement is separate.'
                    : 'Availability comes from the hub.'}
                </p>
                {detail.status === 'OPEN' &&
                  !onRun &&
                  (confirmClose ? (
                    <>
                      <p>
                        End {selected.name}&apos;s driver shift? This closes delivery availability
                        and keeps the bank record for later settlement.
                      </p>
                      <div className="pos-driver-actions">
                        <Button
                          disabled={blocked}
                          onClick={() => {
                            send({
                              type: 'CLOSE',
                              shiftId: detail.id,
                              expectedVersion: detail.version,
                            });
                          }}
                        >
                          Confirm end of shift
                        </Button>
                        <Button
                          disabled={busy}
                          variant="secondary"
                          onClick={() => {
                            setConfirmClose(false);
                          }}
                        >
                          Keep shift open
                        </Button>
                      </div>
                    </>
                  ) : (
                    <div className="pos-driver-actions">
                      <Button
                        disabled={blocked || !eligible}
                        onClick={() => {
                          send({
                            type: 'AVAILABILITY',
                            shiftId: detail.id,
                            expectedVersion: detail.version,
                            availability:
                              detail.availability === 'AVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE',
                          });
                        }}
                      >
                        {detail.availability === 'AVAILABLE'
                          ? 'Mark unavailable'
                          : 'Mark available'}
                      </Button>
                      <Button
                        disabled={blocked}
                        variant="secondary"
                        onClick={() => {
                          setConfirmClose(true);
                        }}
                      >
                        End driver shift
                      </Button>
                    </div>
                  ))}
              </>
            )
          )}
        </Sheet>
      )}
    </section>
  );
}
