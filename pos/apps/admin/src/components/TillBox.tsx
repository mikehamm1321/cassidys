import { useEffect, useRef, useState } from 'react';
import type { SaveTillRequest, Till, TillView } from '@cassidys/contracts';
import { TILL_MAX_CENTS } from '@cassidys/contracts';
import { saveTill } from '../api/daily-close';
import { ApiError } from '../api/menu-admin';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedWork } from '../state/unsaved';
import { dollars } from '../model/money';
import { formatBusinessDate, formatBusinessWeekday, formatShopDateTime } from '../model/shop-time';
import { MoneyField, MoneyFieldScope, useInvalidAmounts, useMoneyFieldGroup } from './fields';

/**
 * RPT-S4 (owner, 2026-12-01): SelbySoft's "Opening Till / Closing Till / Difference" on the
 * daily close. A manager types the cash the register started the day with and the cash left in
 * it for the next day; the hub works out the difference (closing minus opening). Either may be
 * saved alone and changed until the day is closed. The till never blocks the close.
 */

export const TILL_CHANGED_NOTICE = 'Someone else saved the till first; check it and save again.';
const AMOUNT_NOT_VALID =
  'An amount is not filled in correctly. Fix the highlighted field, then save.';
const NOTHING_TYPED = 'Type the opening till, the closing till or both.';

/** "+$15.00", "-$15.00", "$0.00". */
export function signedDollars(amount: number): string {
  return amount > 0 ? `+${dollars(amount)}` : dollars(amount);
}

/** What the difference means, in words. */
export function differenceInWords(amount: number): string {
  if (amount > 0) return `${dollars(amount)} more left in the register than it started with`;
  if (amount < 0) return `${dollars(-amount)} less left in the register than it started with`;
  return 'Same as it started';
}

/** "Mon Nov 9". */
const dayName = (date: string) => `${formatBusinessWeekday(date)} ${formatBusinessDate(date)}`;

export function TillBox({
  till,
  businessDate,
  timeZone,
  editable,
  closed,
  notice,
  onSaved,
  onReload,
  onDenied,
  onDirty,
}: {
  till: TillView;
  businessDate: string;
  timeZone: string;
  /** The person may record the till (DAY_CLOSE and REPORTS_VIEW) and the day is open. */
  editable: boolean;
  /** The day is closed: its till can no longer change. */
  closed: boolean;
  /** Said after a refused save that reloaded the day (someone else saved first). */
  notice: string | undefined;
  onSaved: (saved: Till) => void;
  /** Reload the day's review and say why. */
  onReload: (notice: string) => void;
  onDenied: (message: string) => void;
  /** Whether something typed here is not saved yet. */
  onDirty?: (dirty: boolean) => void;
}) {
  const saved = till.saved;
  return (
    <section className="reports-section" aria-labelledby="close-till">
      <h3 id="close-till">Till</h3>
      {saved === null ? (
        <p>{closed ? 'No till was recorded for this day.' : 'No till saved for this day yet.'}</p>
      ) : (
        <>
          <dl className="reports-totals" aria-label="Till saved">
            <Figure
              label="Opening till"
              value={saved.openingCents === null ? 'Not counted' : dollars(saved.openingCents)}
            />
            <Figure
              label="Closing till"
              value={saved.closingCents === null ? 'Not counted' : dollars(saved.closingCents)}
            />
            <Figure
              label="Difference"
              value={
                saved.differenceCents === null ? 'Not yet' : signedDollars(saved.differenceCents)
              }
            />
          </dl>
          <p aria-label="Till difference">
            {saved.differenceCents === null
              ? 'The difference shows once both the opening and the closing till are saved.'
              : `${differenceInWords(saved.differenceCents)}.`}
          </p>
          <p className="muted">
            Saved by {saved.updatedByName} · {formatShopDateTime(saved.updatedAt, timeZone)}.
          </p>
        </>
      )}
      {closed && saved !== null && (
        <p className="muted">The day is closed, so its till can no longer change.</p>
      )}
      {notice !== undefined && (
        <p role="alert" className="banner banner-error">
          {notice}
        </p>
      )}
      {editable && !closed && (
        <TillForm
          // A new saved version (this save, or someone else's after a reload) starts afresh.
          key={`${businessDate}:${String(saved?.version ?? 0)}`}
          till={till}
          businessDate={businessDate}
          onSaved={onSaved}
          onReload={onReload}
          onDenied={onDenied}
          {...(onDirty === undefined ? {} : { onDirty })}
        />
      )}
    </section>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="reports-figure">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function TillForm({
  till,
  businessDate,
  onSaved,
  onReload,
  onDenied,
  onDirty,
}: {
  till: TillView;
  businessDate: string;
  onSaved: (saved: Till) => void;
  onReload: (notice: string) => void;
  onDenied: (message: string) => void;
  onDirty?: (dirty: boolean) => void;
}) {
  const saved = till.saved;
  // Nothing saved yet: the opening is suggested from the last earlier closing till.
  const suggested = saved === null ? till.suggestedOpeningCents : null;
  const initialOpening = saved?.openingCents ?? suggested ?? undefined;
  const initialClosing = saved?.closingCents ?? undefined;
  const [opening, setOpening] = useState<number | undefined>(initialOpening);
  const [closing, setClosing] = useState<number | undefined>(initialClosing);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // One key per save: a retry after a lost answer reuses it, an edit starts a new one.
  const key = useRef<string>(undefined);
  const amounts = useMoneyFieldGroup();
  const badAmount = useInvalidAmounts(amounts);
  const changed = opening !== initialOpening || closing !== initialClosing;
  const dirty = changed || badAmount;
  useUnsavedWork(dirty ? `the till for ${formatBusinessDate(businessDate)}` : undefined);
  const report = useRef(onDirty);
  report.current = onDirty;
  useEffect(() => {
    report.current?.(dirty);
  }, [dirty]);
  useEffect(
    () => () => {
      report.current?.(false);
    },
    [],
  );

  async function save() {
    if (busy) return;
    // What is typed, not the last amount that parsed: "50OO" or "-5" is never sent.
    if (!amounts.check()) {
      setError(AMOUNT_NOT_VALID);
      return;
    }
    if (opening === undefined && closing === undefined) {
      setError(NOTHING_TYPED);
      return;
    }
    const body: SaveTillRequest = {
      businessDate,
      openingCents: opening ?? null,
      closingCents: closing ?? null,
      expectedVersion: saved?.version ?? 0,
    };
    key.current ??= crypto.randomUUID();
    setBusy(true);
    setError(undefined);
    try {
      const result = await saveTill(body, key.current);
      key.current = undefined;
      onSaved(result);
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        onDenied(cause.message);
        return;
      }
      if (cause instanceof ApiError && cause.code === 'TILL_CHANGED') {
        onReload(TILL_CHANGED_NOTICE);
        return;
      }
      if (cause instanceof ApiError && cause.code === 'TILL_ALREADY_CLOSED') {
        onReload(`${cause.message}.`);
        return;
      }
      const known =
        cause instanceof ApiError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable &&
        cause.code !== 'IDEMPOTENCY_IN_PROGRESS';
      if (known) key.current = undefined;
      setError(
        known
          ? `${describeError(cause)}.`
          : `${describeError(cause)}. The till may not be saved. Press Save till again to send the same save.`,
      );
    } finally {
      setBusy(false);
    }
  }

  const edited = () => {
    key.current = undefined;
    setError(undefined);
  };
  return (
    <form
      aria-label="Record the till"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="muted">
        Opening till: the cash the register started the day with. Closing till: the cash left in the
        register for tomorrow, after the takings are taken out. Either can be saved alone.
      </p>
      {/* Controls only: print.css hides .reports-range, the saved figures above print. */}
      <div className="reports-range">
        <MoneyFieldScope group={amounts}>
          <MoneyField
            label="Opening till"
            cents={opening}
            allowBlank
            max={TILL_MAX_CENTS}
            {...(suggested !== null && till.suggestedFrom !== null && opening === suggested
              ? { hint: `From the closing till of ${dayName(till.suggestedFrom)}` }
              : {})}
            onTextChange={edited}
            onChange={setOpening}
          />
          <MoneyField
            label="Closing till"
            cents={closing}
            allowBlank
            max={TILL_MAX_CENTS}
            onTextChange={edited}
            onChange={setClosing}
          />
        </MoneyFieldScope>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save till'}
        </button>
      </div>
      {error !== undefined && (
        <p role="alert" className="banner banner-error">
          {error}
        </p>
      )}
    </form>
  );
}
