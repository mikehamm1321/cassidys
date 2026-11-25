import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CashCommandSchema,
  CashDrawersSchema,
  CashSavedSchema,
  DriverCashViewSchema,
  type CashCommand,
  type CashSaved,
  type DriverCashView,
} from '@cassidys/contracts';
import { Button } from '../button/Button';
import { Sheet } from '../sheet/Sheet';
import { CashForm, CASH_LABELS, cashText, type CashSelection, type CashAction } from './CashForm';
import {
  cashPendingPrefix,
  readCashPending,
  type CashScope,
  type SavedCashAction,
} from './pending';
import './cash.css';

export interface CashAdapter {
  load: (shiftId?: string) => Promise<DriverCashView | null>;
  drawers: () => Promise<ReturnType<typeof CashDrawersSchema.parse>>;
  send: (saved: SavedCashAction) => Promise<CashSaved>;
  subscribe(refresh: () => void, status: (connected: boolean) => void): { close(): void };
  valid: () => boolean;
  error: (cause: unknown) => { status: number; retryable: boolean; message: string };
}
export interface CashWorkspaceProps {
  scope: CashScope;
  adapter: CashAdapter;
  canManage: boolean;
  shiftId?: string | undefined;
  driverName?: string | undefined;
  storage?: (() => Storage) | undefined;
}
const browserStorage = () => localStorage;
const makeId = () => crypto.randomUUID();
export function CashWorkspace({
  scope,
  adapter,
  canManage,
  shiftId,
  driverName,
  storage = browserStorage,
}: CashWorkspaceProps) {
  const prefix = cashPendingPrefix(scope);
  const [recovery] = useState(() => {
    try {
      return { saved: readCashPending(storage(), prefix), failed: false };
    } catch {
      return { saved: undefined, failed: true };
    }
  });
  const [pending, setPending] = useState(recovery.saved),
    pendingRef = useRef(recovery.saved);
  const [view, setView] = useState<DriverCashView | null>(),
    [drawers, setDrawers] = useState<ReturnType<typeof CashDrawersSchema.parse>>([]);
  const [selection, setSelection] = useState<CashSelection>(),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [connected, setConnected] = useState(false);
  const [error, setError] = useState(''),
    [readError, setReadError] = useState(''),
    [notice, setNotice] = useState('');
  const alive = useRef(true),
    lock = useRef(false),
    sequence = useRef(0);
  const active = useCallback(() => {
    try {
      return alive.current && adapter.valid();
    } catch {
      return false;
    }
  }, [adapter]);
  const purge = useCallback((preserveNotice = false) => {
    sequence.current++;
    setView(undefined);
    setDrawers([]);
    setSelection(undefined);
    if (!preserveNotice) setNotice('');
    setLoading(false);
  }, []);
  const current = useCallback(
    (selected: CashSelection, next: DriverCashView | null) =>
      selected.type === 'CREATE_DRAWER' ||
      (!!next &&
        next.cash.shiftId === selected.shiftId &&
        next.cash.version === selected.version &&
        next.cash.shiftStatus === 'OPEN' &&
        next.cash.status !== 'SETTLED' &&
        (selected.type !== 'CAPTURE_CASH' ||
          next.orders.some(
            (o) =>
              o.orderId === selected.orderId && o.revision === selected.revision && o.collectible,
          ))),
    [],
  );
  const load = useCallback(async () => {
    if (!active()) {
      if (alive.current) purge();
      return;
    }
    const version = ++sequence.current;
    setLoading(true);
    const command = pendingRef.current?.command;
    const target = command && 'shiftId' in command ? command.shiftId : shiftId;
    // A denial from either concurrent read invalidates private state immediately.
    const observe = <T,>(promise: Promise<T>) =>
      promise.catch((cause: unknown) => {
        if (active() && [401, 403, 404].includes(adapter.error(cause).status)) {
          purge();
          setReadError(adapter.error(cause).message);
        }
        throw cause;
      });
    try {
      const [data, funds] = await Promise.all([
        observe(adapter.load(target)),
        canManage ? observe(adapter.drawers()) : Promise.resolve([]),
      ]);
      if (!active()) {
        if (alive.current) purge();
        return;
      }
      if (version !== sequence.current) return;
      const next = DriverCashViewSchema.nullable().parse(data);
      if (next && !canManage && next.cash.driverId !== scope.employeeId)
        throw new Error('Cash access changed. Sign in again.');
      setView(next);
      setDrawers(CashDrawersSchema.parse(funds));
      setReadError('');
      setSelection((selected) => (selected && current(selected, next) ? selected : undefined));
    } catch (cause) {
      if (!active()) {
        if (alive.current) purge();
        return;
      }
      if (version === sequence.current) {
        purge(![401, 403, 404].includes(adapter.error(cause).status));
        setReadError(adapter.error(cause).message);
      }
    } finally {
      if (active() && version === sequence.current) setLoading(false);
    }
  }, [active, adapter, canManage, current, purge, scope.employeeId, shiftId]);
  useEffect(() => {
    alive.current = true;
    void load();
    const feed = adapter.subscribe(
      () => {
        void load();
      },
      (state) => {
        if (active()) setConnected(state);
      },
    );
    const timer = setInterval(() => {
      void load();
    }, 30000);
    const visible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive.current = false;
      sequence.current++;
      feed.close();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [active, adapter, load]);
  const finishRecovery = (key: string) => {
    const local = storage();
    // Finish all fallible reads before deleting the sole durable retry receipt.
    const next = readCashPending(local, prefix, key);
    local.removeItem(`${prefix}${key}`);
    pendingRef.current = next;
    setPending(next);
  };
  const transmit = async (saved: SavedCashAction) => {
    if (lock.current || !active()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    let acknowledged = false;
    try {
      const reply = CashSavedSchema.parse(await adapter.send(saved));
      acknowledged = true;
      if (!active()) {
        if (alive.current) purge();
        return;
      }
      purge();
      finishRecovery(saved.key);
      setNotice(
        saved.command.type === 'CAPTURE_CASH' &&
          reply.changeCents !== undefined &&
          reply.remainingCents !== undefined
          ? `Cash recorded. Give ${cashText(reply.changeCents)} change. ${cashText(reply.remainingCents)} remains due.`
          : saved.command.type === 'CASH_OUT'
            ? 'Cash-out recorded.'
            : 'Cash action recorded by the hub.',
      );
      await load();
    } catch (cause) {
      if (!active()) {
        if (alive.current) purge();
        return;
      }
      const failure = adapter.error(cause);
      if ([401, 403, 404].includes(failure.status)) purge();
      // A reused key may already identify a different committed fact. Keep it for
      // reconciliation rather than inviting another cash movement with a new key.
      if (!acknowledged && [400, 409].includes(failure.status) && !failure.retryable) {
        purge();
        try {
          finishRecovery(saved.key);
        } catch {
          setError('Could not update the saved cash action. Retry it for recovery.');
          return;
        }
        await load();
      }
      setError(
        acknowledged
          ? 'Hub confirmed the action; local recovery is needed. Retry the saved cash action.'
          : failure.message,
      );
    } finally {
      lock.current = false;
      if (active()) setBusy(false);
    }
  };
  const blocked =
    busy || !!pending || recovery.failed || loading || !!readError || view === undefined;
  const commit = (raw: CashCommand, selected: CashSelection | undefined = selection) => {
    if (blocked || lock.current || !selected || !current(selected, view ?? null) || !active())
      return;
    try {
      const previous = readCashPending(storage(), prefix);
      if (previous) {
        pendingRef.current = previous;
        setPending(previous);
        setSelection(undefined);
        return;
      }
      const saved = { key: makeId(), command: CashCommandSchema.parse(raw) };
      storage().setItem(`${prefix}${saved.key}`, JSON.stringify(saved));
      pendingRef.current = saved;
      setPending(saved);
      setSelection(undefined);
      setNotice('');
      void transmit(saved);
    } catch {
      setError(
        'Could not save this cash action. Nothing was sent. Check device storage and try again.',
      );
    }
  };
  const choose = (type: CashAction, order?: DriverCashView['orders'][number]) => {
    if (blocked) return;
    setError('');
    setNotice('');
    setSelection({
      type,
      version: view?.cash.version ?? 0,
      ...(view ? { shiftId: view.cash.shiftId } : {}),
      ...(order ? { orderId: order.orderId, revision: order.revision } : {}),
    });
  };
  const cash = view?.cash,
    editable = cash?.shiftStatus === 'OPEN' && cash.status !== 'SETTLED';
  /**
   * Owner, 2026-11-25 (note 6): a hub that works out the cash-out gets the simple screen (no
   * drawers, no bank to issue, one button). An older hub keeps the screen it had.
   */
  const simple = !!view?.cashOut;
  const canCashOut =
    !!view && !view.activeRun && cash?.projection.cardTipsOwedCents === 0 && editable;
  /** The main press: the driver handed in exactly the cash owed. */
  const recordCashOut = (owedCents: number) => {
    if (!view) return;
    const selected: CashSelection = {
      type: 'CASH_OUT',
      version: view.cash.version,
      shiftId: view.cash.shiftId,
    };
    commit(
      {
        type: 'CASH_OUT',
        shiftId: view.cash.shiftId,
        expectedVersion: view.cash.version,
        expectedOwedCents: owedCents,
        handedInCents: owedCents,
      },
      selected,
    );
  };
  const canSettle =
    !!view &&
    !view.activeRun &&
    !view.orders.some(
      (o) => o.dueCents !== null && o.dueCents > 0 && o.fulfillmentStatus === 'DELIVERED',
    ) &&
    cash?.projection.cardTipsOwedCents === 0;
  return (
    <section className="ui-cash" aria-label="Driver cash">
      <h2>{driverName ? `Cash — ${driverName}` : 'My cash'}</h2>
      <div className="ui-cash-actions">
        <Button
          disabled={busy || loading}
          onClick={() => {
            void load();
          }}
        >
          Refresh cash
        </Button>
        <span role="status">
          {connected
            ? 'Live cash updates connected'
            : 'Cash updates disconnected — reconnect to the hub'}
        </span>
      </div>
      {readError && <p role="alert">{readError}</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {recovery.failed && (
        <p role="alert">
          Saved cash recovery could not be read. Resolve device storage before recording more money.
        </p>
      )}
      {pending && (
        <div className="ui-cash-recovery">
          <p>
            A cash action needs confirmation. Retry confirms the same record. Do not take or pay the
            cash again.
          </p>
          <Button
            disabled={busy}
            onClick={() => {
              void transmit(pending);
            }}
          >
            Retry saved cash action
          </Button>
        </div>
      )}
      {loading && view === undefined && <p>Loading cash from hub…</p>}
      {view === null && <p>No open driver shift. Ask a manager to clock you in.</p>}
      {canManage && view !== undefined && !readError && !simple && (
        <div className="ui-cash-drawers">
          <h3>Cash drawers</h3>
          {drawers.map((d) => (
            <p key={d.id}>
              {d.name}: {cashText(d.balanceCents)}
              {d.active ? '' : ' (inactive)'}
            </p>
          ))}
          <Button
            disabled={blocked}
            onClick={() => {
              choose('CREATE_DRAWER');
            }}
          >
            Add drawer with initial count
          </Button>
        </div>
      )}
      {cash && simple && view.cashOut && cash.status !== 'SETTLED' && (
        // Owner, 2026-11-25 (note 6): total deliveries minus paid by card is the cash owed.
        <div className="ui-cash-balances ui-cash-out" aria-label="Cash-out">
          <p>Total deliveries: {cashText(view.cashOut.deliveriesTotalCents)}</p>
          <p>Paid by card: {cashText(view.cashOut.paidByCardCents)}</p>
          {view.returnedCents > 0 && <p>Given back to customers: {cashText(view.returnedCents)}</p>}
          {view.cashOut.handedInCents > 0 && (
            <p>Already handed in: {cashText(view.cashOut.handedInCents)}</p>
          )}
          <p>
            <strong>Cash owed by driver: {cashText(view.cashOut.cashOwedCents)}</strong>
          </p>
          <p>Bank coming back: {cashText(view.cashOut.bankCents)}</p>
          {cash.projection.cardTipsOwedCents > 0 && (
            <p>Card tips still owed: {cashText(cash.projection.cardTipsOwedCents)}</p>
          )}
          {cash.projection.declaredCashTipsCents > 0 && (
            <p>Cash tips kept by driver: {cashText(cash.projection.declaredCashTipsCents)}</p>
          )}
        </div>
      )}
      {cash && (
        <>
          {!simple && (
            <div className="ui-cash-balances">
              <p>Cash to hand in: {cashText(cash.projection.cashBalanceCents)}</p>
              {view.returnedCents > 0 && (
                // Q-89: the collections below add up to more than is owed by exactly this much.
                <p>
                  Given back to customers out of this cash (already taken off):{' '}
                  {cashText(view.returnedCents)}
                </p>
              )}
              <p>Card tips still owed: {cashText(cash.projection.cardTipsOwedCents)}</p>
              <p>Cash tips declared and kept: {cashText(cash.projection.declaredCashTipsCents)}</p>
              <p>
                Credit card orders (paid on the card terminal, not owed):{' '}
                {cashText(view.creditCents)}
              </p>
            </div>
          )}
          {pending &&
            'shiftId' in pending.command &&
            shiftId &&
            pending.command.shiftId !== shiftId && (
              <p>
                Showing the shift for the saved action. Finish recovery before switching drivers.
              </p>
            )}
          {cash.status === 'SETTLED' && (
            <p role="status">Cash settled — clock out before starting another shift.</p>
          )}
          {view.activeRun && <p>Return the active delivery run before final settlement.</p>}
          {editable && (
            <div className="ui-cash-actions">
              <Button
                disabled={blocked}
                onClick={() => {
                  choose('DECLARE_CASH_TIPS');
                }}
              >
                Declare additional cash tips
              </Button>
              {canManage && simple && view.cashOut && (
                <>
                  {cash.projection.cardTipsOwedCents > 0 && (
                    <Button
                      disabled={blocked || !drawers.some((d) => d.active)}
                      onClick={() => {
                        choose('PAY_CARD_TIPS');
                      }}
                    >
                      Pay card tips
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    disabled={blocked || !canCashOut}
                    onClick={() => {
                      recordCashOut(view.cashOut?.cashOwedCents ?? 0);
                    }}
                  >
                    Record cash-out
                  </Button>
                  <Button
                    disabled={blocked || !canCashOut}
                    onClick={() => {
                      choose('CASH_OUT');
                    }}
                  >
                    Different amount
                  </Button>
                </>
              )}
              {canManage && !simple && (
                <>
                  <Button
                    disabled={blocked || !drawers.some((d) => d.active)}
                    onClick={() => {
                      choose('ISSUE_BANK');
                    }}
                  >
                    Issue starting bank
                  </Button>
                  <Button
                    disabled={blocked || !drawers.some((d) => d.active)}
                    onClick={() => {
                      choose('HAND_IN');
                    }}
                  >
                    Receive cash hand-in
                  </Button>
                  <Button
                    disabled={
                      blocked ||
                      cash.projection.cardTipsOwedCents === 0 ||
                      !drawers.some((d) => d.active)
                    }
                    onClick={() => {
                      choose('PAY_CARD_TIPS');
                    }}
                  >
                    Pay card tips
                  </Button>
                  <Button
                    disabled={blocked || !canSettle}
                    onClick={() => {
                      choose('SETTLE');
                    }}
                  >
                    Review settlement
                  </Button>
                </>
              )}
            </div>
          )}
          <h3>Orders on this shift</h3>
          {view.orders.length === 0 && <p>No collectible orders on this shift.</p>}
          {view.orders.map((order) => (
            <article className="ui-cash-order" key={order.orderId}>
              <strong>
                {order.displayNumber ? `#${order.displayNumber}` : order.orderId.slice(0, 8)}
              </strong>
              <span>
                {order.paymentStatus.replaceAll('_', ' ')}
                {order.creditCents > 0 ? ' by credit card' : ''} · Due{' '}
                {order.dueCents === null ? 'unavailable' : cashText(order.dueCents)}
              </span>
              {editable && order.collectible && (
                <Button
                  disabled={blocked}
                  onClick={() => {
                    choose('CAPTURE_CASH', order);
                  }}
                >
                  Collect cash for{' '}
                  {order.displayNumber ? `#${order.displayNumber}` : order.orderId.slice(0, 8)}
                </Button>
              )}
            </article>
          ))}
          {cash.settlement && (
            <div className="ui-cash-summary">
              <h3>Settlement recorded</h3>
              {/* Note 6: a bank that was never issued is not a line of the settlement. */}
              {(!simple || cash.settlement.bankIssuedCents > 0) && (
                <p>Bank issued: {cashText(cash.settlement.bankIssuedCents)}</p>
              )}
              <p>Cash sales collected: {cashText(cash.settlement.cashCapturedCents)}</p>
              {cash.settlement.cashReturnedCents !== undefined && (
                <p>
                  Given back to customers by the driver:{' '}
                  {cashText(cash.settlement.cashReturnedCents)}
                </p>
              )}
              <p>Cash handed in: {cashText(cash.settlement.cashHandedInCents)}</p>
              <p>
                Card tips earned / paid: {cashText(cash.settlement.cardTipsEarnedCents)} /{' '}
                {cashText(cash.settlement.cardTipsPaidCents)}
              </p>
              <p>Cash difference: {cashText(cash.settlement.varianceCents)}</p>
              {cash.settlement.varianceReason && <p>{cash.settlement.varianceReason}</p>}
              <p>Receipts received. Cash handoff confirmed.</p>
            </div>
          )}
        </>
      )}
      {selection && (
        <Sheet
          open
          title={CASH_LABELS[selection.type]}
          onClose={() => {
            if (!busy) setSelection(undefined);
          }}
          dismissOnBackdrop={false}
        >
          <CashForm
            selection={selection}
            view={view ?? null}
            drawers={drawers}
            blocked={blocked}
            onConfirm={commit}
            makeId={makeId}
            driverName={driverName}
          />
        </Sheet>
      )}
    </section>
  );
}
