import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PayRates } from '@cassidys/contracts';
import { addPayRate, getPayRates } from '../api/labor';
import { dollars, overMaxMessage } from '../model/money';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedWork } from '../state/unsaved';
import { MoneyField, MoneyFieldScope, useMoneyFieldGroup } from './fields';

/** The hub takes at most $1,000.00 an hour (PayRateAdd in @cassidys/contracts). */
export const MAX_HOURLY_CENTS = 100_000;
const MISSING = 'Enter the hourly rate in dollars (like 18.50), the start date and a reason';

type Person = PayRates['employees'][number];

/**
 * M9-T09: hourly pay rates, for the labor % report. The owner only (PAY_RATES_MANAGE). A
 * change is a new entry from a date, so earlier days keep their rate; a mistake is fixed by
 * entering the right rate for the same date (the newest entry wins).
 */
export function PayRatesTab() {
  const rates = useQuery({ queryKey: ['pay-rates'], queryFn: getPayRates, retry: false });
  return (
    <section className="reports" aria-labelledby="payrates-title">
      <div className="reports-head">
        <h2 id="payrates-title">Pay rates</h2>
        <p className="muted">
          Hourly rates for the labor % report. Only you can see them, and only you see labor dollars
          in Reports. A new rate starts on the date you choose; earlier days keep the rate they had.
          To fix a mistake, enter the right rate for the same date: the newest entry wins. Enter 0
          for someone who is not paid by the hour.
        </p>
      </div>
      {rates.isPending && <p className="loading">Loading pay rates…</p>}
      {rates.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load pay rates: {describeError(rates.error)}
        </div>
      )}
      {rates.data !== undefined && (
        <div className="timeclock-people">
          {rates.data.employees.map((p) => (
            <PersonRates key={p.employee.id} person={p} today={rates.data.today} />
          ))}
        </div>
      )}
    </section>
  );
}

function PersonRates({ person, today }: { person: Person; today: string }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState<number | undefined>(undefined);
  // What is typed in the rate box, valid or not (`amount` keeps only a valid one).
  const [amountText, setAmountText] = useState('');
  const [from, setFrom] = useState(today);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const amounts = useMoneyFieldGroup();
  const name = person.employee.displayName;
  // The new rate starts empty: anything typed (and not put back) is unsaved.
  const dirty = open && (amountText.trim() !== '' || from !== today || reason.trim() !== '');
  useUnsavedWork(dirty ? `the new pay rate for ${name}` : undefined);
  const clear = () => {
    setAmount(undefined);
    setAmountText('');
    setFrom(today);
    setReason('');
    setError(undefined);
  };

  const save = () => {
    if (!amounts.check()) {
      setError(
        amounts.firstReason() === overMaxMessage(MAX_HOURLY_CENTS)
          ? `An hourly rate can be at most ${dollars(MAX_HOURLY_CENTS)}`
          : MISSING,
      );
      return;
    }
    const cents = amount;
    if (cents === undefined || from === '' || reason.trim() === '') {
      setError(MISSING);
      return;
    }
    setBusy(true);
    setError(undefined);
    addPayRate(person.employee.id, {
      hourlyCents: cents,
      effectiveFrom: from,
      reason: reason.trim(),
    })
      .then(async () => {
        await client.invalidateQueries({ queryKey: ['pay-rates'] });
        setOpen(false);
        clear();
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <section className="reports-section" aria-label={name}>
      <div className="reports-section-head">
        <h3>
          {name}
          {!person.employee.active && <span className="muted"> (inactive)</span>}
        </h3>
        <span className="payrates-current">
          {person.currentCents === null ? 'No rate yet' : `${dollars(person.currentCents)}/h`}
        </span>
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={open}
          onClick={() => {
            // Cancel puts the new rate away: nothing typed is kept for next time.
            if (open) clear();
            setOpen(!open);
            setError(undefined);
          }}
        >
          {open ? 'Cancel' : 'New rate'}
        </button>
      </div>
      {open && (
        <form
          className="timeclock-editor"
          aria-label={`New rate for ${name}`}
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="timeclock-editor-row">
            <MoneyFieldScope group={amounts}>
              <MoneyField
                label="Hourly rate"
                cents={amount}
                max={MAX_HOURLY_CENTS}
                onChange={setAmount}
                onTextChange={setAmountText}
              />
            </MoneyFieldScope>
            <label className="reports-date">
              Starting
              <input
                type="date"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                }}
              />
            </label>
          </div>
          <label className="reports-date">
            Reason (kept with the rate)
            <input
              type="text"
              maxLength={200}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
              }}
            />
          </label>
          {error !== undefined && (
            <div className="banner banner-error" role="alert">
              {error}
            </div>
          )}
          <div className="timeclock-editor-row">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save rate'}
            </button>
          </div>
        </form>
      )}
      {person.history.length > 0 && (
        <ul className="timeclock-shifts" aria-label={`Rate history for ${name}`}>
          {person.history.map((h) => (
            <li key={h.id}>
              <span>
                {dollars(h.hourlyCents)}/h from {h.effectiveFrom}
                <span className="muted">
                  {' '}
                  · {h.reason} · set by {h.setBy}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
