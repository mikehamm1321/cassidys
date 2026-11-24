import { useEffect, useId, useState } from 'react';
import type { CustomerCreditEntry, CustomerCredits as Credits } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { getCustomerCredits } from '../api/customer-credits';
import { money } from '../order/menuView';
import { formatShopDateTime } from '../shell/shopTime';
import { CreditChangeSheet, type CreditChangeMode } from './CreditChangeSheet';

export interface CustomerCreditsProps {
  customerId: string;
  customerName: string;
  /** May edit customers (CUSTOMER_EDIT): Add credit and Remove credit show. The PIN is a manager's. */
  canEdit: boolean;
  /** Credit was given or taken off: whatever shows this customer's credit elsewhere reads it again. */
  onChanged?: (() => void) | undefined;
}

/** How many entries show before "Show all". */
export const CREDIT_HISTORY_SHOWN = 5;

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ok'; credits: Credits };

/** "Credit given", "Used on order #1042", "Returned from order #1042", "Credit removed". */
export function creditEntryWords(entry: CustomerCreditEntry): string {
  const order = entry.orderNumber === null ? undefined : `order #${String(entry.orderNumber)}`;
  switch (entry.kind) {
    case 'GRANT':
      return order === undefined ? 'Credit given' : `Credit given for ${order}`;
    case 'REMOVE':
      return 'Credit removed';
    case 'USE':
      return order === undefined ? 'Used on an order' : `Used on ${order}`;
    case 'RETURN':
      return order === undefined ? 'Returned from an order' : `Returned from ${order}`;
  }
}

/** "+$12.00" or "-$5.00": the entry's own signed cents. */
export const signedMoney = (cents: number): string =>
  cents > 0 ? `+${money(cents)}` : money(cents);

/**
 * The Credit section of a customer's file (ADR-0019): what is on file now, Add credit and
 * Remove credit (each with a manager's PIN), and the history, newest first. Loaded on its
 * own: a hub that does not answer leaves the rest of the sheet as it is.
 */
export function CustomerCredits({
  customerId,
  customerName,
  canEdit,
  onChanged,
}: CustomerCreditsProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [change, setChange] = useState<CreditChangeMode | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const headingId = useId();

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setLoad((was) => (was.state === 'ok' ? was : { state: 'loading' }));
    getCustomerCredits(customerId, controller.signal).then(
      (credits) => {
        if (!cancelled) setLoad({ state: 'ok', credits });
      },
      () => {
        if (!cancelled) setLoad({ state: 'error' });
      },
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [customerId, attempt]);

  const credits = load.state === 'ok' ? load.credits : undefined;
  const entries = credits?.entries ?? [];
  const shown = showAll ? entries : entries.slice(0, CREDIT_HISTORY_SHOWN);

  return (
    <section className="pos-customer-card pos-credit" aria-labelledby={headingId}>
      <h4 id={headingId} className="pos-credit-title">
        Credit
      </h4>
      {load.state === 'loading' && <p role="status">Loading credit…</p>}
      {load.state === 'error' && (
        <div className="pos-credit-row">
          <p className="pos-credit-error">Could not load credit</p>
          <Button
            variant="secondary"
            onClick={() => {
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {credits !== undefined && (
        <>
          <p className="pos-credit-balance">
            Credit on file: <strong>{money(credits.balanceCents)}</strong>
          </p>
          {done !== null && (
            <p role="status" className="pos-muted">
              {done}
            </p>
          )}
          {canEdit && (
            <div className="pos-customer-options">
              <Button
                variant="secondary"
                onClick={() => {
                  setDone(null);
                  setChange('add');
                }}
              >
                Add credit
              </Button>
              <Button
                variant="secondary"
                disabled={credits.balanceCents === 0}
                onClick={() => {
                  setDone(null);
                  setChange('remove');
                }}
              >
                Remove credit
              </Button>
            </div>
          )}
          {entries.length === 0 ? (
            <p className="pos-muted">No credit given yet.</p>
          ) : (
            <ul className="pos-credit-history" aria-label="Credit history">
              {shown.map((entry) => (
                <li key={entry.id}>
                  <span className="pos-credit-entry">
                    <span>
                      {formatShopDateTime(entry.createdAt)} · {creditEntryWords(entry)}
                    </span>
                    <strong>{signedMoney(entry.cents)}</strong>
                  </span>
                  {(entry.reason !== null || entry.approvedBy !== null) && (
                    <small className="pos-credit-why">
                      {[
                        entry.reason,
                        entry.approvedBy === null
                          ? null
                          : `approved by ${entry.approvedBy.displayName}`,
                      ]
                        .filter((part): part is string => part !== null && part !== '')
                        .join(' · ')}
                    </small>
                  )}
                </li>
              ))}
            </ul>
          )}
          {entries.length > CREDIT_HISTORY_SHOWN && (
            <Button
              variant="ghost"
              aria-expanded={showAll}
              onClick={() => {
                setShowAll((v) => !v);
              }}
            >
              {showAll ? 'Show fewer' : `Show all (${String(entries.length)})`}
            </Button>
          )}
          {change !== null && (
            <CreditChangeSheet
              mode={change}
              customerId={customerId}
              customerName={customerName}
              balanceCents={credits.balanceCents}
              maxGrantCents={credits.maxGrantCents}
              onClose={() => {
                setChange(null);
              }}
              onDone={(result) => {
                const what =
                  change === 'add'
                    ? `Credit given. Now on file: ${money(result.balanceCents)}.`
                    : `Credit taken off. Now on file: ${money(result.balanceCents)}.`;
                setChange(null);
                setDone(what);
                // The answer's balance at once; the history with the new entry from the hub.
                setLoad({
                  state: 'ok',
                  credits: { ...credits, balanceCents: result.balanceCents },
                });
                setAttempt((n) => n + 1);
                onChanged?.();
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
