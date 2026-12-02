import { useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  EnterSettlementRequest,
  SettlementBatch,
  SettlementDay,
  SettlementDifference,
  SettlementStatus,
} from '@cassidys/contracts';
import {
  enterSettlement,
  getSettlementDay,
  getSettlementRange,
  importSettlement,
} from '../api/settlements';
import { ApiError } from '../api/menu-admin';
import { dollars } from '../model/money';
import { describeError } from '../state/useMenuEditor';
import { formatBusinessDate, formatShopDateTime } from '../model/shop-time';
import { useShopTime } from '../api/reports';
import { useUnsavedWork } from '../state/unsaved';
import {
  MoneyField,
  MoneyFieldScope,
  NumberField,
  TextField,
  useInvalidAmounts,
  useMoneyFieldGroup,
} from './fields';

export const AMOUNT_NOT_VALID =
  'An amount is not filled in correctly. Fix the highlighted field, then save.';

/**
 * M6-T13: compare the card terminals' batch reports (and the bank deposit) with what the POS
 * recorded as Credit. The hub does every comparison; this screen shows it. Totals only: no
 * card numbers anywhere.
 */
const STATUS: Record<SettlementStatus, string> = {
  MATCHED: 'Matched',
  DIFFERENCES: 'Differences',
  NO_BATCH: 'No batch entered',
  NO_ACTIVITY: 'No card activity',
};
const signed = (cents: number) => (cents > 0 ? `+${dollars(cents)}` : dollars(cents));
const signedCount = (n: number) => (n > 0 ? `+${String(n)}` : String(n));

export function describeDifference(d: SettlementDifference): string {
  switch (d.kind) {
    case 'SALES_COUNT':
      return `Sales count: POS ${String(d.pos)}, processor ${String(d.batch)} (${signedCount(d.difference)})`;
    case 'SALES_CENTS':
      return `Sales total: POS ${dollars(d.pos)}, processor ${dollars(d.batch)} (${signed(d.difference)})`;
    case 'REFUNDS_COUNT':
      return `Refunds count: POS ${String(d.pos)}, processor ${String(d.batch)} (${signedCount(d.difference)})`;
    case 'REFUNDS_CENTS':
      return `Refunds total: POS ${dollars(d.pos)}, processor ${dollars(d.batch)} (${signed(d.difference)})`;
    case 'BATCH_WITHOUT_POS':
      return 'The processor shows card activity, but the POS recorded no Credit this day';
    case 'POS_WITHOUT_BATCH':
      return 'The POS recorded Credit, but no batch was entered for this day';
    case 'DEPOSIT_DIFFERS':
      return `Deposit ${d.reference}: ${dollars(d.depositCents)} received, batches less fees come to ${dollars(d.expectedCents)} (${signed(d.difference)})`;
    case 'DEPOSIT_CONFLICT':
      return `Deposit ${d.reference} was entered with different dates or amounts`;
  }
}

interface Draft {
  terminal: string;
  batchRef: string;
  salesCount: number | null;
  salesCents: number | undefined;
  refundsCount: number | null;
  refundsCents: number | undefined;
  feesCents: number | undefined;
  depositDate: string;
  depositCents: number | undefined;
  depositRef: string;
}
const emptyDraft = (n: number): Draft => ({
  terminal: `Terminal ${String(n)}`,
  batchRef: '',
  salesCount: 0,
  salesCents: 0,
  refundsCount: 0,
  refundsCents: 0,
  feesCents: undefined,
  depositDate: '',
  depositCents: undefined,
  depositRef: '',
});
const draftOf = (b: SettlementBatch): Draft => ({
  terminal: b.terminal,
  batchRef: b.batchRef ?? '',
  salesCount: b.salesCount,
  salesCents: b.salesCents,
  refundsCount: b.refundsCount,
  refundsCents: b.refundsCents,
  feesCents: b.feesCents ?? undefined,
  depositDate: b.deposit?.date ?? '',
  depositCents: b.deposit?.amountCents,
  depositRef: b.deposit?.reference ?? '',
});
/** Builds the request as typed; the hub checks every rule and says what is wrong. */
function batchOf(d: Draft): SettlementBatch {
  const hasDeposit = d.depositDate !== '' || d.depositCents !== undefined || d.depositRef !== '';
  return {
    terminal: d.terminal.trim(),
    batchRef: d.batchRef.trim() === '' ? null : d.batchRef.trim(),
    salesCount: d.salesCount ?? 0,
    salesCents: d.salesCents ?? 0,
    refundsCount: d.refundsCount ?? 0,
    refundsCents: d.refundsCents ?? 0,
    feesCents: d.feesCents ?? null,
    deposit: hasDeposit
      ? { date: d.depositDate, amountCents: d.depositCents ?? 0, reference: d.depositRef.trim() }
      : null,
  };
}

export function SettlementTab({ canEnter = false }: { canEnter?: boolean }) {
  const [from, setFrom] = useState<string>();
  const [to, setTo] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['settlements', from ?? 'auto', to ?? 'auto'],
    queryFn: () => getSettlementRange(from, to),
    retry: false,
  });
  const denied =
    list.error instanceof ApiError && [401, 403].includes(list.error.status)
      ? list.error.message
      : undefined;
  if (denied !== undefined)
    return <p role="alert">{denied}. Sign in again to check report access.</p>;
  return (
    <section className="reports settlement" aria-labelledby="settlement-title">
      <div className="reports-head">
        <h2 id="settlement-title">Card settlement</h2>
        <p className="muted">
          Compare the card terminals&rsquo; batch reports and bank deposits with Credit recorded on
          the POS. Totals only: never type a card number.
        </p>
      </div>
      <div className="reports-range" role="group" aria-label="Dates">
        <label className="reports-date">
          From
          <input
            type="date"
            value={from ?? list.data?.from ?? ''}
            onChange={(e) => {
              setFrom(e.target.value || undefined);
            }}
          />
        </label>
        <label className="reports-date">
          To
          <input
            type="date"
            value={to ?? list.data?.to ?? ''}
            onChange={(e) => {
              setTo(e.target.value || undefined);
            }}
          />
        </label>
        <button
          type="button"
          className="btn"
          disabled={list.isFetching}
          onClick={() => {
            void list.refetch();
          }}
        >
          Refresh
        </button>
      </div>
      {list.isPending && <p className="loading">Loading card settlement days…</p>}
      {list.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load card settlement: {describeError(list.error)}
        </div>
      )}
      {list.data !== undefined && list.error === null && (
        <div className="table-scroll">
          <table className="grid-table reports-table" aria-label="Settlement days">
            <thead>
              <tr>
                <th scope="col">Business date</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  POS Credit
                </th>
                <th scope="col" className="num">
                  Batches
                </th>
                <th scope="col" className="num">
                  Differences
                </th>
                <th scope="col">Day</th>
              </tr>
            </thead>
            <tbody>
              {[...list.data.days].reverse().map((d) => (
                <tr key={d.businessDate}>
                  <th scope="row">
                    {d.businessDate}
                    {d.closed ? ' (closed)' : ''}
                  </th>
                  <td>{STATUS[d.status]}</td>
                  <td className="num">{dollars(d.posSalesCents)}</td>
                  <td className="num">
                    {d.batchSalesCents === null ? 'Not entered' : dollars(d.batchSalesCents)}
                  </td>
                  <td className="num">{String(d.differences)}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => {
                        setSelected(d.businessDate);
                      }}
                    >
                      Open {d.businessDate}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selected !== undefined && (
        <DayDetail
          key={selected}
          date={selected}
          canEnter={canEnter}
          onSaved={() => {
            void client.invalidateQueries({ queryKey: ['settlements'] });
          }}
        />
      )}
    </section>
  );
}

function DayDetail({
  date,
  canEnter,
  onSaved,
}: {
  date: string;
  canEnter: boolean;
  onSaved: () => void;
}) {
  const client = useQueryClient();
  const day = useQuery({
    queryKey: ['settlement-day', date],
    queryFn: () => getSettlementDay(date),
    retry: false,
  });
  const install = (saved: SettlementDay) => {
    client.setQueryData(['settlement-day', date], saved);
    onSaved();
  };
  return (
    <section className="reports-section" aria-label={`Settlement for ${date}`}>
      <h3>Business day {date}</h3>
      {day.isPending && <p className="loading">Loading the day…</p>}
      {day.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load this day: {describeError(day.error)}
        </div>
      )}
      {day.data !== undefined && day.error === null && (
        <>
          <DayView day={day.data} />
          {canEnter && (
            <EntryForm key={day.data.entry?.id ?? 'new'} day={day.data} onSaved={install} />
          )}
          {canEnter && (
            <ImportForm
              key={`import-${String(day.data.entry?.revision ?? 0)}`}
              day={day.data}
              onSaved={install}
            />
          )}
        </>
      )}
    </section>
  );
}

function DayView({ day }: { day: SettlementDay }) {
  const shop = useShopTime();
  const r = day.reconciliation,
    t = r.batchTotals;
  const rows: { label: string; pos: string; batch: string }[] = [
    {
      label: 'Sales count',
      pos: String(day.pos.salesCount),
      batch: t === null ? 'Not entered' : String(t.salesCount),
    },
    {
      label: 'Sales total',
      pos: dollars(day.pos.salesCents),
      batch: t === null ? 'Not entered' : dollars(t.salesCents),
    },
    {
      label: 'Refunds count',
      pos: String(day.pos.refundsCount),
      batch: t === null ? 'Not entered' : String(t.refundsCount),
    },
    {
      label: 'Refunds total',
      pos: dollars(day.pos.refundsCents),
      batch: t === null ? 'Not entered' : dollars(t.refundsCents),
    },
  ];
  return (
    <>
      <p
        className={`banner ${r.status === 'MATCHED' ? 'banner-ok' : r.status === 'NO_ACTIVITY' ? 'banner-info' : 'banner-error'}`}
        role="status"
      >
        {STATUS[r.status]}
        {day.closed
          ? '. The daily close for this day is saved; entering a batch does not change it.'
          : '.'}
      </p>
      <div className="table-scroll">
        <table className="grid-table reports-table" aria-label="Credit compared">
          <thead>
            <tr>
              <th scope="col">Figure</th>
              <th scope="col" className="num">
                POS Credit
              </th>
              <th scope="col" className="num">
                Processor batches
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                <td className="num">{row.pos}</td>
                <td className="num">{row.batch}</td>
              </tr>
            ))}
            <tr>
              <th scope="row">Online card payments</th>
              <td className="num">{dollars(day.online.receivedCents)}</td>
              <td className="num">Not available yet</td>
            </tr>
          </tbody>
        </table>
      </div>
      {r.differences.length > 0 && (
        <ul aria-label="Differences">
          {r.differences.map((d, i) => (
            <li key={`${d.kind}-${String(i)}`}>{describeDifference(d)}</li>
          ))}
        </ul>
      )}
      {r.fees !== null && (
        <p>
          Fees:{' '}
          {r.fees.status === 'NOT_ENTERED'
            ? 'not entered'
            : r.fees.status === 'PARTLY_ENTERED'
              ? `${dollars(r.fees.enteredCents)} entered for some batches; the rest not entered`
              : dollars(r.fees.enteredCents)}
        </p>
      )}
      {r.deposits.length > 0 && (
        <ul aria-label="Deposits">
          {r.deposits.map((d) => (
            <li key={d.reference}>
              Deposit {d.reference}
              {d.date === null ? '' : ` on ${d.date}`}
              {d.amountCents === null ? '' : `, ${dollars(d.amountCents)}`}, for{' '}
              {d.businessDates.join(' and ')}:{' '}
              {d.status === 'MATCHED'
                ? 'matches the batches less fees'
                : d.status === 'DIFFERS'
                  ? `differs by ${signed(d.differenceCents ?? 0)}`
                  : d.status === 'FEES_NOT_ENTERED'
                    ? 'not checked, fees not entered'
                    : 'entered with different dates or amounts'}
            </li>
          ))}
        </ul>
      )}
      {r.batchesWithoutDeposit > 0 && (
        <p className="muted">
          Deposit not entered for {String(r.batchesWithoutDeposit)} batch(es).
        </p>
      )}
      {day.entry !== null && (
        <p className="muted">
          Entered by {day.entry.employeeName} at{' '}
          {formatShopDateTime(day.entry.enteredAt, shop.timeZone)} (revision{' '}
          {String(day.entry.revision)}, {day.entry.source === 'MANUAL' ? 'typed' : 'imported file'})
          {day.entry.reason === null ? '' : `: ${day.entry.reason}`}
        </p>
      )}
      {day.history.length > 0 && (
        <details>
          <summary>Earlier entries ({String(day.history.length)})</summary>
          <ul aria-label="Earlier entries">
            {day.history.map((h) => (
              <li key={h.id}>
                Revision {String(h.revision)} by {h.employeeName} at{' '}
                {formatShopDateTime(h.enteredAt, shop.timeZone)}: {String(h.batches.length)}{' '}
                batch(es), {dollars(h.batches.reduce((s, b) => s + b.salesCents, 0))} sales
                {h.reason === null ? '' : `. ${h.reason}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function useKey() {
  // One key per save attempt: a retry after a lost answer reuses it, an edit starts a new one.
  const key = useRef<string>(undefined);
  return {
    current: () => (key.current ??= crypto.randomUUID()),
    reset: () => {
      key.current = undefined;
    },
  };
}

function EntryForm({ day, onSaved }: { day: SettlementDay; onSaved: (d: SettlementDay) => void }) {
  const revision = day.entry?.revision ?? 0;
  // What the hub has for the day (the saved entry once a save is in).
  const loaded = useMemo<Draft[]>(
    () => (day.entry === null ? [emptyDraft(1)] : day.entry.batches.map(draftOf)),
    [day],
  );
  const [drafts, setDrafts] = useState<Draft[]>(loaded);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const key = useKey();
  const amounts = useMoneyFieldGroup();
  // Unsaved: the batches differ from what was loaded (typed and put back is not a change),
  // a reason is written, or an amount box holds text that is not an amount yet. After a
  // save the form shows what was saved, so it is clean again.
  const badAmount = useInvalidAmounts(amounts);
  const dirty =
    badAmount || reason.trim() !== '' || JSON.stringify(drafts) !== JSON.stringify(loaded);
  useUnsavedWork(
    dirty ? `the card settlement for ${formatBusinessDate(day.businessDate)}` : undefined,
  );
  const edit = (i: number, change: Partial<Draft>) => {
    key.reset();
    setDrafts((list) => list.map((d, j) => (j === i ? { ...d, ...change } : d)));
  };
  const save = async () => {
    // What is typed, not the last amount that parsed: a cleared total is not a $0 total.
    if (!amounts.check()) {
      setError(AMOUNT_NOT_VALID);
      return;
    }
    setBusy(true);
    setError(undefined);
    const body: EnterSettlementRequest = {
      expectedRevision: revision,
      batches: drafts.map(batchOf),
      ...(revision > 0 ? { reason: reason.trim() } : {}),
    };
    try {
      const saved = await enterSettlement(day.businessDate, body, key.current());
      key.reset();
      if (saved.entry !== null) setDrafts(saved.entry.batches.map(draftOf));
      setReason('');
      onSaved(saved);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="reports-section"
      aria-label="Enter batches"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h4>{revision === 0 ? 'Enter the batch report' : 'Correct the batch report'}</h4>
      <p className="muted">
        Type the totals from each terminal&rsquo;s batch report. Leave fees blank if you do not know
        them; they are never guessed.
      </p>
      <MoneyFieldScope group={amounts}>
        {drafts.map((d, i) => {
          const n = `Batch ${String(i + 1)}`;
          return (
            <fieldset key={i} aria-label={n}>
              <legend>{n}</legend>
              <TextField
                label={`${n} terminal`}
                value={d.terminal}
                onChange={(v) => {
                  edit(i, { terminal: v });
                }}
              />
              <TextField
                label={`${n} batch number`}
                value={d.batchRef}
                onChange={(v) => {
                  edit(i, { batchRef: v });
                }}
              />
              <NumberField
                label={`${n} sales count`}
                value={d.salesCount}
                min={0}
                onChange={(v) => {
                  edit(i, { salesCount: v });
                }}
              />
              <MoneyField
                label={`${n} sales total`}
                cents={d.salesCents}
                onChange={(v) => {
                  edit(i, { salesCents: v });
                }}
              />
              <NumberField
                label={`${n} refunds count`}
                value={d.refundsCount}
                min={0}
                onChange={(v) => {
                  edit(i, { refundsCount: v });
                }}
              />
              <MoneyField
                label={`${n} refunds total`}
                cents={d.refundsCents}
                onChange={(v) => {
                  edit(i, { refundsCents: v });
                }}
              />
              <MoneyField
                label={`${n} fees`}
                cents={d.feesCents}
                allowBlank
                hint="Blank: not entered"
                onChange={(v) => {
                  edit(i, { feesCents: v });
                }}
              />
              <label className="field">
                <span className="field-label">{n} deposit date</span>
                <input
                  className="input"
                  type="date"
                  aria-label={`${n} deposit date`}
                  value={d.depositDate}
                  onChange={(e) => {
                    edit(i, { depositDate: e.target.value });
                  }}
                />
              </label>
              <MoneyField
                label={`${n} deposit amount`}
                cents={d.depositCents}
                allowBlank
                onChange={(v) => {
                  edit(i, { depositCents: v });
                }}
              />
              <TextField
                label={`${n} deposit reference`}
                value={d.depositRef}
                hint="The same reference on two days means one deposit for both"
                onChange={(v) => {
                  edit(i, { depositRef: v });
                }}
              />
              {drafts.length > 1 && (
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    key.reset();
                    setDrafts((list) => list.filter((_, j) => j !== i));
                  }}
                >
                  Remove {n}
                </button>
              )}
            </fieldset>
          );
        })}
      </MoneyFieldScope>
      <button
        type="button"
        className="btn"
        disabled={drafts.length >= 20}
        onClick={() => {
          key.reset();
          setDrafts((list) => [...list, emptyDraft(list.length + 1)]);
        }}
      >
        Add a terminal batch
      </button>
      {revision > 0 && (
        <TextField
          label="Reason for the correction"
          value={reason}
          onChange={(v) => {
            key.reset();
            setReason(v);
          }}
        />
      )}
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <button
        type="submit"
        className="btn btn-primary"
        disabled={busy || (revision > 0 && reason.trim() === '')}
      >
        {busy ? 'Saving…' : revision === 0 ? 'Save batches' : 'Save correction'}
      </button>
    </form>
  );
}

function ImportForm({ day, onSaved }: { day: SettlementDay; onSaved: (d: SettlementDay) => void }) {
  const revision = day.entry?.revision ?? 0;
  const [csv, setCsv] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const key = useKey();
  // An import that went through remounts this form (its key is the entry's revision).
  useUnsavedWork(
    csv.trim() !== '' || reason.trim() !== ''
      ? `the batch file for ${formatBusinessDate(day.businessDate)}`
      : undefined,
  );
  const send = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onSaved(
        await importSettlement(
          day.businessDate,
          {
            expectedRevision: revision,
            format: 'synthetic-batch-v1',
            csv,
            ...(revision > 0 ? { reason: reason.trim() } : {}),
          },
          key.current(),
        ),
      );
      key.reset();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="reports-section"
      aria-label="Import a batch file"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <h4>Import a batch file</h4>
      <p className="muted">
        Test format synthetic-batch-v1 only (the Echelon file format is not known yet). The whole
        file is refused if any line is wrong.
      </p>
      <label className="field">
        <span className="field-label">Batch file</span>
        <input
          type="file"
          accept=".csv,text/csv,text/plain"
          aria-label="Batch file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file === undefined) return;
            void file.text().then((text) => {
              key.reset();
              setCsv(text);
            });
          }}
        />
      </label>
      <TextField
        label="File contents"
        multiline
        mono
        value={csv}
        onChange={(v) => {
          key.reset();
          setCsv(v);
        }}
      />
      {revision > 0 && (
        <TextField
          label="Reason for the import"
          value={reason}
          onChange={(v) => {
            key.reset();
            setReason(v);
          }}
        />
      )}
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <button
        type="submit"
        className="btn"
        disabled={busy || csv.trim() === '' || (revision > 0 && reason.trim() === '')}
      >
        {busy ? 'Importing…' : 'Import file'}
      </button>
    </form>
  );
}
