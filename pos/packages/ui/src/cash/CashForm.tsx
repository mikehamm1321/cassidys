import { useState } from 'react';
import {
  CashCommandSchema,
  type CashCommand,
  type CashDrawersSchema,
  type DriverCashView,
} from '@cassidys/contracts';
import {
  cents,
  centsToDecimalString,
  formatCents,
  parseDecimalToCents,
  subtract,
  type Cents,
} from '@cassidys/domain';
import { Button } from '../button/Button';

export type CashAction = CashCommand['type'];
export interface CashSelection {
  type: CashAction;
  version: number;
  shiftId?: string;
  orderId?: string;
  revision?: number;
}
export const cashText = (value: number) => formatCents(cents(value));
const decimal = (value: number) => centsToDecimalString(cents(value));
export const CASH_LABELS: Record<CashAction, string> = {
  CREATE_DRAWER: 'Confirm initial drawer count',
  ISSUE_BANK: 'Confirm bank issued',
  HAND_IN: 'Confirm cash received',
  DECLARE_CASH_TIPS: 'Confirm additional cash tips',
  CAPTURE_CASH: 'Confirm cash collected',
  PAY_CARD_TIPS: 'Confirm card tips paid',
  SETTLE: 'Confirm settlement',
  CASH_OUT: 'Record cash-out',
};
export function CashForm({
  selection,
  view,
  drawers,
  blocked,
  onConfirm,
  makeId,
  driverName,
}: {
  selection: CashSelection;
  view: DriverCashView | null;
  drawers: ReturnType<typeof CashDrawersSchema.parse>;
  blocked: boolean;
  onConfirm: (command: CashCommand) => void;
  makeId: () => string;
  /** Named in the $0 bank question. */
  driverName?: string | undefined;
}) {
  const type = selection.type,
    cash = view?.cash;
  const order = view?.orders.find((o) => o.orderId === selection.orderId);
  const [amount, setAmount] = useState(
    type === 'ISSUE_BANK'
      ? '20.00'
      : type === 'CAPTURE_CASH'
        ? decimal(order?.dueCents ?? 0)
        : type === 'CASH_OUT'
          ? decimal(view?.cashOut?.cashOwedCents ?? 0)
          : type === 'PAY_CARD_TIPS'
            ? decimal(cash?.projection.cardTipsOwedCents ?? 0)
            : '',
  );
  const [tender, setTender] = useState(''),
    [name, setName] = useState(''),
    [reason, setReason] = useState('');
  const [drawerId, setDrawerId] = useState(drawers.find((d) => d.active)?.id ?? '');
  const [receipts, setReceipts] = useState(false),
    [allCash, setAllCash] = useState(false),
    [error, setError] = useState('');
  // Q-82: a $0 bank is a real answer (a driver sent out with no cash), asked once in words.
  const [noCash, setNoCash] = useState<CashCommand>();
  const needsDrawer = ['ISSUE_BANK', 'HAND_IN', 'PAY_CARD_TIPS'].includes(type);
  const moneyLabel =
    type === 'CREATE_DRAWER'
      ? 'Initial counted drawer cash'
      : type === 'ISSUE_BANK'
        ? 'Bank cash handed to driver'
        : type === 'HAND_IN'
          ? 'Cash counted and received by manager'
          : type === 'PAY_CARD_TIPS'
            ? 'Card tips paid in cash'
            : type === 'DECLARE_CASH_TIPS'
              ? 'Additional cash tips kept by driver'
              : type === 'CASH_OUT'
                ? 'Cash handed in (not the bank)'
                : 'Amount applied to order';
  const owed = view?.cashOut?.cashOwedCents ?? 0;
  /** Different amount: a reason is asked only when the amount differs from what is owed. */
  const differs = (() => {
    if (type !== 'CASH_OUT') return false;
    try {
      return parseDecimalToCents(amount) !== owed;
    } catch {
      return false;
    }
  })();
  /** A typed amount in cents, or a sentence a cashier can act on: never the parser's own. */
  const typed = (text: string, label: string): Cents => {
    let amountCents: Cents;
    try {
      amountCents = parseDecimalToCents(text);
    } catch {
      throw new Error(
        text.trim() === ''
          ? `Enter an amount in "${label}".`
          : `"${text.trim()}" in "${label}" is not an amount. Use dollars and cents, like 20.00.`,
      );
    }
    if (amountCents < 0) throw new Error(`"${label}" cannot be less than zero.`);
    return amountCents;
  };
  const submit = () => {
    try {
      const common = { shiftId: selection.shiftId, expectedVersion: selection.version };
      let raw: unknown;
      if (type === 'SETTLE')
        raw = {
          type,
          ...common,
          expectedBalanceCents: cash?.projection.cashBalanceCents,
          receiptsReceived: receipts,
          allCashReceived: allCash,
          ...(reason.trim() ? { varianceReason: reason } : {}),
        };
      else {
        const amountCents = typed(amount, moneyLabel);
        if (type === 'CREATE_DRAWER')
          raw = { type, drawerId: makeId(), name, openingCents: amountCents };
        else if (type === 'CAPTURE_CASH') {
          if (!order?.collectible || order.dueCents === null || amountCents > order.dueCents)
            throw new Error('Amount exceeds the hub balance. Refresh the order.');
          raw = {
            type,
            ...common,
            orderId: selection.orderId,
            expectedRevision: selection.revision,
            amountCents,
            tenderedCents: typed(tender, 'Cash received from customer'),
          };
        } else if (type === 'PAY_CARD_TIPS') {
          let remaining = amountCents;
          const allocations: { tipEntryId: string; amountCents: number }[] = [];
          for (const tip of cash?.projection.unpaidCardTips ?? []) {
            if (remaining <= 0 || allocations.length === 100) break;
            const allocated = cents(Math.min(remaining, tip.remainingCents));
            allocations.push({ tipEntryId: tip.tipEntryId, amountCents: allocated });
            remaining = subtract(remaining, allocated);
          }
          if (remaining !== 0)
            throw new Error(
              'Choose an amount within the unpaid tips shown; large payouts may need smaller batches.',
            );
          raw = { type, ...common, drawerId, allocations };
        } else if (type === 'DECLARE_CASH_TIPS') raw = { type, ...common, amountCents };
        else if (type === 'CASH_OUT') {
          if (amountCents !== owed && !reason.trim())
            throw new Error('Say why the cash handed in is different.');
          raw = {
            type,
            ...common,
            expectedOwedCents: owed,
            handedInCents: amountCents,
            ...(amountCents !== owed ? { reason } : {}),
          };
        } else raw = { type, ...common, drawerId, amountCents, reason };
      }
      const result = CashCommandSchema.safeParse(raw);
      if (!result.success)
        throw new Error(
          'Check the amounts, drawer and required confirmations. Use dollars and cents, with no more than two decimal places.',
        );
      setError('');
      if (result.data.type === 'ISSUE_BANK' && result.data.amountCents === 0) {
        setNoCash(result.data);
        return;
      }
      onConfirm(result.data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Check this cash action.');
    }
  };
  return (
    <form
      className="ui-cash-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) submit();
      }}
    >
      {type === 'CREATE_DRAWER' && (
        <>
          <p>
            Count the cash in this physical drawer once when adding it. Do not add it again at the
            start of each day.
          </p>
          <label>
            Drawer name
            <input
              autoFocus
              value={name}
              maxLength={80}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </label>
        </>
      )}
      {needsDrawer && (
        <label>
          Cash drawer
          <select
            value={drawerId}
            onChange={(e) => {
              setDrawerId(e.target.value);
            }}
          >
            <option value="">Choose drawer</option>
            {drawers
              .filter((d) => d.active)
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} — {cashText(d.balanceCents)}
                </option>
              ))}
          </select>
        </label>
      )}
      {type !== 'SETTLE' && (
        <label>
          {moneyLabel}
          <input
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setNoCash(undefined);
            }}
          />
        </label>
      )}
      {type === 'CAPTURE_CASH' && (
        <>
          <p>Order balance from hub: {cashText(order?.dueCents ?? 0)}. Keep cash tips separate.</p>
          <label>
            Cash received from customer
            <input
              inputMode="decimal"
              autoComplete="off"
              value={tender}
              onChange={(e) => {
                setTender(e.target.value);
              }}
            />
          </label>
          <p>
            Confirm after receiving and counting the customer's cash. The hub will confirm change.
          </p>
        </>
      )}
      {type === 'DECLARE_CASH_TIPS' && (
        <p>
          This adds to previously declared cash tips. Enter only additional tips, not the shift
          total. The driver keeps them.
        </p>
      )}
      {type === 'PAY_CARD_TIPS' && (
        <p>
          Pay these tips from the selected drawer. This is separate from cash handed in; do not
          reduce tips for a shortage.
        </p>
      )}
      {type === 'CASH_OUT' && (
        <>
          <p>Cash owed by driver: {cashText(owed)}. Enter the cash the driver handed in.</p>
          {differs && (
            <>
              <label>
                Reason for the difference
                <input
                  value={reason}
                  maxLength={200}
                  onChange={(e) => {
                    setReason(e.target.value);
                  }}
                />
              </label>
              <p>The difference is kept for review. It does not come out of wages or tips.</p>
            </>
          )}
        </>
      )}
      {(type === 'ISSUE_BANK' || type === 'HAND_IN') && (
        <label>
          Reason
          <input
            value={reason}
            maxLength={200}
            onChange={(e) => {
              setReason(e.target.value);
            }}
          />
        </label>
      )}
      {type === 'SETTLE' && (
        <>
          <p>
            Remaining cash balance: {cashText(cash?.projection.cashBalanceCents ?? 0)}. Record
            actual hand-ins and tip payouts before settling.
          </p>
          <label className="ui-cash-check">
            <input
              type="checkbox"
              checked={allCash}
              onChange={(e) => {
                setAllCash(e.target.checked);
              }}
            />
            All counted cash has been received and recorded
          </label>
          <label className="ui-cash-check">
            <input
              type="checkbox"
              checked={receipts}
              onChange={(e) => {
                setReceipts(e.target.checked);
              }}
            />
            Receipts have been received
          </label>
          {cash?.projection.cashBalanceCents !== 0 && (
            <>
              <label>
                Reason for cash difference
                <textarea
                  value={reason}
                  maxLength={200}
                  onChange={(e) => {
                    setReason(e.target.value);
                  }}
                />
              </label>
              <p>This accepts the difference for review. It does not deduct wages or tips.</p>
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {noCash && (
        <div role="alertdialog" aria-label="No cash bank">
          <p>{`Send ${driverName ?? 'this driver'} out with no cash bank?`}</p>
          <Button
            variant="primary"
            disabled={blocked}
            onClick={() => {
              setNoCash(undefined);
              onConfirm(noCash);
            }}
          >
            Yes, no cash bank
          </Button>
          <Button
            disabled={blocked}
            onClick={() => {
              setNoCash(undefined);
            }}
          >
            Change the amount
          </Button>
        </div>
      )}
      <Button
        type="submit"
        variant="primary"
        disabled={
          blocked ||
          (needsDrawer && !drawerId) ||
          (differs && !reason.trim()) ||
          (type === 'SETTLE' &&
            (!receipts || !allCash || (cash?.projection.cashBalanceCents !== 0 && !reason.trim())))
        }
      >
        {CASH_LABELS[type]}
      </Button>
    </form>
  );
}
