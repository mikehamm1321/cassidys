import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { UsageReport, UsageVarianceRow } from '@cassidys/contracts';
import {
  deleteUsageActuals,
  getUsageCsv,
  getUsageReport,
  newUsageSaveKey,
  parseUsageCsv,
  readTypedRows,
  saveUsageActuals,
  USAGE_CSV_COLUMNS,
  type TypedUsageRow,
  type UsageImport,
} from '../../api/report-usage';
import { ApiError } from '../../api/menu-admin';
import { saveCsv } from '../../api/reports';
import { describeError } from '../../state/useMenuEditor';
import { Panel, RankBars, Stat, dollarsText } from './charts';
import './UsageSection.css';

/** 12345 → "12,345". */
const grouped = (n: number) => n.toLocaleString('en-US');
/** A whole number of hundredths as "1,234.56" (no floating point), with a sign when asked. */
function hundredthsText(h: number, signed = false): string {
  const abs = Math.abs(h);
  const text = `${grouped(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, '0')}`;
  return h < 0 ? `−${text}` : signed && h > 0 ? `+${text}` : text;
}
/** a ÷ b rounded half away from zero, in integers (b > 0). */
function divide(a: number, b: number): number {
  const abs = Math.abs(a);
  const q = Math.floor(abs / b);
  const r = (abs - q * b) * 2 >= b ? q + 1 : q;
  return a < 0 ? -r : r;
}
/** Thousandths of an ounce as ounces with two decimals. */
const oz = (milli: number, signed = false) => hundredthsText(divide(milli, 10), signed);
/** Thousandths of an ounce as pounds with two decimals (16,000 to the pound). */
const lb = (milli: number) => hundredthsText(divide(milli, 160));
const pct = (bps: number | null) => (bps === null ? '—' : `${hundredthsText(bps, true)}%`);
const money = (cents: number | null) =>
  cents === null ? '—' : cents > 0 ? `+${dollarsText(cents)}` : dollarsText(cents);

function dateText(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

/**
 * ADR-0020 (Q-127): what each ingredient should have used on these dates, from the recipe
 * weights, beside what ProfitPlus says was used. Every figure is the hub's
 * (GET /v1/reports/usage); the screen only formats them and reads a ProfitPlus file into
 * rows to save. Shows nothing for someone the hub does not let see it.
 */
export function UsageSection({ from, to }: { from: string; to: string }) {
  const usage = useQuery({
    queryKey: ['usage-report', from, to],
    queryFn: () => getUsageReport(from, to),
    retry: false,
  });
  if (usage.isPending) return <p className="loading">Loading ingredient usage…</p>;
  if (usage.error !== null) {
    if (usage.error instanceof ApiError && usage.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load ingredient usage: {describeError(usage.error)}
      </div>
    );
  }
  return <UsageView r={usage.data} />;
}

function CsvDownload({
  file,
  r,
  title,
}: {
  file: 'usage' | 'variance';
  r: UsageReport;
  title: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <>
      <button
        type="button"
        className="btn btn-small btn-csv"
        disabled={busy}
        aria-label={`Download ${title} as CSV`}
        onClick={() => {
          setBusy(true);
          setError(undefined);
          getUsageCsv(file, r.from, r.to)
            .then((text) => {
              saveCsv(text, `usage-${file}-${r.from}-to-${r.to}.csv`);
            })
            .catch((cause: unknown) => {
              setError(describeError(cause));
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        {busy ? 'Preparing…' : 'Download CSV'}
      </button>
      {error !== undefined && (
        <span className="banner banner-error" role="alert">
          Could not download: {error}
        </span>
      )}
    </>
  );
}

function UsageView({ r }: { r: UsageReport }) {
  const v = r.variance;
  const weights =
    r.weights.lastSavedAt === null
      ? 'Worked out from the recipe weights as they are today. No change to the weights is on record (a full load from the recipe file is not recorded).'
      : `Worked out from the recipe weights as they are today, last changed ${dateText(r.weights.lastSavedAt, r.timeZone)}.`;
  const rows: UsageVarianceRow[] =
    v?.rows ??
    r.usage.map((u) => ({
      ingredientKey: u.ingredientKey,
      name: u.name,
      theoreticalMilliOunces: u.theoreticalMilliOunces,
      actualMilliOunces: null,
      varianceMilliOunces: null,
      varianceBps: null,
      costCentsPerLb: null,
      varianceCents: null,
    }));
  const over = (v?.rows ?? [])
    .filter((x) => (x.varianceCents ?? 0) > 0)
    .slice(0, 10)
    .map((x) => ({
      key: x.ingredientKey,
      label: x.name,
      value: x.varianceCents ?? 0,
      text: dollarsText(x.varianceCents ?? 0),
      detail: `${oz(x.varianceMilliOunces ?? 0, true)} oz`,
    }));
  return (
    <>
      <Panel
        id="reports-usage"
        title="Ingredient usage"
        note={`What the recipes call for on every order sent to the kitchen on these dates (not drafts or cancelled orders), next to what ProfitPlus says was used. ${weights} Changing a weight changes past dates too.`}
        actions={
          <span className="usage-actions">
            <CsvDownload file="usage" r={r} title="ingredient usage" />
            {v !== null && (
              <CsvDownload file="variance" r={r} title="the difference from ProfitPlus" />
            )}
          </span>
        }
      >
        {v !== null && (
          <>
            <dl className="reports-totals" aria-label="Difference from ProfitPlus">
              <Stat
                label="Used more than the recipes"
                value={dollarsText(v.totals.unfavourableCents)}
              />
              <Stat
                label="Used less than the recipes"
                value={dollarsText(-v.totals.favourableCents)}
              />
              <Stat
                label="Difference in dollars"
                value={money(v.totals.varianceCents)}
                foot={`${String(v.totals.costed)} with a cost, ${String(v.totals.notCosted)} without`}
              />
            </dl>
            <p className="muted">
              ProfitPlus usage brought in {dateText(v.importedAt, r.timeZone)}
              {v.importedBy.name === null ? '' : ` by ${v.importedBy.name}`}
              {v.source === 'CSV' ? ' from a file' : ', typed in'}. A plus means more was used than
              the recipes call for.
              {v.totals.notImported > 0 &&
                ` ${String(v.totals.notImported)} ingredient${v.totals.notImported === 1 ? ' is' : 's are'} not in what was brought in: no difference is shown for ${v.totals.notImported === 1 ? 'it' : 'them'}.`}
            </p>
          </>
        )}
        {rows.length === 0 ? (
          <p className="reports-empty">No ingredients used on these dates.</p>
        ) : (
          <div className="table-scroll">
            <table className="grid-table reports-table" aria-label="Ingredients">
              <thead>
                <tr>
                  <th scope="col">Ingredient</th>
                  <th scope="col" className="num">
                    Recipes call for (oz)
                  </th>
                  <th scope="col" className="num">
                    (lb)
                  </th>
                  <th scope="col" className="num">
                    ProfitPlus used (oz)
                  </th>
                  <th scope="col" className="num">
                    Difference (oz)
                  </th>
                  <th scope="col" className="num">
                    Difference %
                  </th>
                  <th scope="col" className="num">
                    Difference $
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((x) => (
                  <tr key={x.ingredientKey}>
                    <td>{x.name}</td>
                    <td className="num">{oz(x.theoreticalMilliOunces)}</td>
                    <td className="num">{lb(x.theoreticalMilliOunces)}</td>
                    <td className="num">
                      {x.actualMilliOunces === null ? '—' : oz(x.actualMilliOunces)}
                    </td>
                    <td className="num">
                      {x.varianceMilliOunces === null ? '—' : oz(x.varianceMilliOunces, true)}
                    </td>
                    <td className="num">{pct(x.varianceBps)}</td>
                    <td className="num">{money(x.varianceCents)}</td>
                  </tr>
                ))}
              </tbody>
              {v !== null && (
                <tfoot>
                  <tr>
                    <th scope="row">Brought in from ProfitPlus</th>
                    <td className="num">{oz(v.totals.theoreticalMilliOunces)}</td>
                    <td className="num">{lb(v.totals.theoreticalMilliOunces)}</td>
                    <td className="num">{oz(v.totals.actualMilliOunces)}</td>
                    <td className="num">{oz(v.totals.varianceMilliOunces, true)}</td>
                    <td className="num" />
                    <td className="num">{money(v.totals.varianceCents)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        <Coverage r={r} />
      </Panel>
      {over.length > 0 && (
        <Panel
          id="reports-usage-over"
          title="Most over used, in dollars"
          note="The ten ingredients that cost the most beyond what the recipes call for."
        >
          <RankBars rows={over} label="Most over used, in dollars" />
        </Panel>
      )}
      <ImportUsage r={r} />
    </>
  );
}

/** What the ounces leave out, so the figures are read for what they are. */
function Coverage({ r }: { r: UsageReport }) {
  const c = r.coverage;
  if (c.noWeight.length === 0 && c.missingWeights.length === 0) return null;
  return (
    <div className="usage-coverage" aria-label="Not counted in ounces">
      <h4>Not counted in ounces</h4>
      <p className="muted">
        {grouped(c.weighedQuantity)} item{c.weighedQuantity === 1 ? '' : 's'} sold had recipe
        weights. These had none, so their ingredients are not in the figures above. Add weights
        under Editor → Recipes.
      </p>
      <ul>
        {c.noWeight.map((x) => (
          <li key={`${x.itemId}|${x.sizeKey}`}>
            {x.itemName} ({x.sizeName}): {grouped(x.quantity)} sold, no recipe weights
          </li>
        ))}
        {c.missingWeights.map((x) => (
          <li key={`${x.ingredientKey}|${x.itemId}|${x.sizeKey}`}>
            {x.name} on {x.itemName} ({x.sizeName}): no weight, {grouped(x.quantity)} sold
          </li>
        ))}
      </ul>
    </div>
  );
}

const emptyRow = (): TypedUsageRow => ({ ingredient: '', quantity: '', unit: 'oz', cost: '' });

/**
 * Bringing ProfitPlus's usage in for these dates: a file (picked or pasted) or rows typed in,
 * a preview of what matched and what did not, then one save that replaces what was there.
 */
function ImportUsage({ r }: { r: UsageReport }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'file' | 'typed'>('file');
  const [text, setText] = useState('');
  const [typed, setTyped] = useState<TypedUsageRow[]>([emptyRow()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [done, setDone] = useState<string | undefined>(undefined);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const preview: UsageImport | undefined =
    mode === 'file'
      ? text.trim() === ''
        ? undefined
        : parseUsageCsv(text, r.known)
      : readTypedRows(typed, r.known);
  const dates = r.from === r.to ? r.from : `${r.from} to ${r.to}`;
  const refresh = () => client.invalidateQueries({ queryKey: ['usage-report', r.from, r.to] });

  const save = async () => {
    if (preview === undefined || preview.matched.length === 0) return;
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      await saveUsageActuals(
        r.from,
        r.to,
        {
          source: mode === 'file' ? 'CSV' : 'TYPED',
          rows: preview.matched.map(({ line: _line, text: _text, ...row }) => row),
        },
        newUsageSaveKey(),
      );
      setDone(
        `Saved ${String(preview.matched.length)} ingredient${preview.matched.length === 1 ? '' : 's'} for ${dates}.`,
      );
      setOpen(false);
      setText('');
      setTyped([emptyRow()]);
      await refresh();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      await deleteUsageActuals(r.from, r.to);
      setConfirmRemove(false);
      setDone(`ProfitPlus usage for ${dates} removed.`);
      await refresh();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="reports-section usage-import" aria-labelledby="reports-usage-import">
      <div className="reports-section-head">
        <h3 id="reports-usage-import">ProfitPlus usage for {dates}</h3>
        {!open && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setOpen(true);
              setDone(undefined);
            }}
          >
            Import ProfitPlus usage
          </button>
        )}
      </div>
      {done !== undefined && (
        <p className="banner banner-ok" role="status">
          {done}
        </p>
      )}
      {error !== undefined && (
        <p className="banner banner-error" role="alert">
          Could not save: {error}
        </p>
      )}
      {r.variance !== null && !open && (
        <p>
          {confirmRemove ? (
            <>
              <span>
                Remove the ProfitPlus usage for {dates}? The difference will no longer show.{' '}
              </span>
              <button
                type="button"
                className="btn btn-small"
                disabled={busy}
                onClick={() => void remove()}
              >
                Yes, remove it
              </button>{' '}
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  setConfirmRemove(false);
                }}
              >
                Keep it
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                setConfirmRemove(true);
              }}
            >
              Remove ProfitPlus usage for these dates
            </button>
          )}
        </p>
      )}
      {open && (
        <div className="usage-import-body">
          <p className="muted">
            For exactly {dates}. The first row of the file names the columns:{' '}
            <code>{USAGE_CSV_COLUMNS.join(',')}</code>. Unit is oz or lb; cost is dollars per that
            unit and may be left blank. Names must match an ingredient in the recipes (capitals do
            not matter); anything else is listed below and not saved.
            {r.variance !== null &&
              ' Saving replaces the ProfitPlus usage already saved for these dates.'}
          </p>
          <div className="usage-mode" role="group" aria-label="How to bring it in">
            <button
              type="button"
              className={mode === 'file' ? 'btn btn-small btn-primary' : 'btn btn-small'}
              aria-pressed={mode === 'file'}
              onClick={() => {
                setMode('file');
              }}
            >
              From a file
            </button>
            <button
              type="button"
              className={mode === 'typed' ? 'btn btn-small btn-primary' : 'btn btn-small'}
              aria-pressed={mode === 'typed'}
              onClick={() => {
                setMode('typed');
              }}
            >
              Type it in
            </button>
          </div>
          {mode === 'file' ? (
            <>
              <label className="field">
                <span className="field-label">ProfitPlus file</span>
                <input
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  aria-label="ProfitPlus file"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file === undefined) return;
                    void file.text().then(setText);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-label">File contents</span>
                <textarea
                  className="input mono"
                  rows={6}
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                  }}
                />
              </label>
            </>
          ) : (
            <TypedRows r={r} rows={typed} onChange={setTyped} />
          )}
          {preview !== undefined && <Preview preview={preview} />}
          <p className="usage-buttons">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || preview === undefined || preview.matched.length === 0}
              onClick={() => void save()}
            >
              {busy
                ? 'Saving…'
                : `Save ${String(preview?.matched.length ?? 0)} ingredient${preview?.matched.length === 1 ? '' : 's'} for ${dates}`}
            </button>{' '}
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </button>
          </p>
        </div>
      )}
    </section>
  );
}

function TypedRows({
  r,
  rows,
  onChange,
}: {
  r: UsageReport;
  rows: TypedUsageRow[];
  onChange: (rows: TypedUsageRow[]) => void;
}) {
  const set = (index: number, patch: Partial<TypedUsageRow>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  return (
    <div className="table-scroll">
      <table className="grid-table usage-typed" aria-label="Typed usage">
        <thead>
          <tr>
            <th scope="col">Ingredient</th>
            <th scope="col">Used</th>
            <th scope="col">Unit</th>
            <th scope="col">Cost per unit ($)</th>
            <td />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => {
            const n = String(i + 1);
            return (
              <tr key={n}>
                <td>
                  <select
                    className="input"
                    aria-label={`Row ${n} ingredient`}
                    value={row.ingredient}
                    onChange={(e) => {
                      set(i, { ingredient: e.target.value });
                    }}
                  >
                    <option value="">Pick an ingredient</option>
                    {r.known.map((k) => (
                      <option key={k.ingredientKey} value={k.ingredientKey}>
                        {k.name}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input
                    className="input"
                    inputMode="decimal"
                    aria-label={`Row ${n} used`}
                    value={row.quantity}
                    onChange={(e) => {
                      set(i, { quantity: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <select
                    className="input"
                    aria-label={`Row ${n} unit`}
                    value={row.unit}
                    onChange={(e) => {
                      set(i, { unit: e.target.value === 'lb' ? 'lb' : 'oz' });
                    }}
                  >
                    <option value="oz">oz</option>
                    <option value="lb">lb</option>
                  </select>
                </td>
                <td>
                  <input
                    className="input"
                    inputMode="decimal"
                    aria-label={`Row ${n} cost per unit`}
                    value={row.cost}
                    onChange={(e) => {
                      set(i, { cost: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="btn btn-small"
                    aria-label={`Take row ${n} out`}
                    onClick={() => {
                      onChange(rows.length === 1 ? [emptyRow()] : rows.filter((_, j) => j !== i));
                    }}
                  >
                    Take out
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          onChange([...rows, emptyRow()]);
        }}
      >
        Add a row
      </button>
    </div>
  );
}

function Preview({ preview }: { preview: UsageImport }) {
  return (
    <div className="usage-preview">
      <h4>Will be saved</h4>
      {preview.matched.length === 0 ? (
        <p className="reports-empty">Nothing matched yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="grid-table reports-table" aria-label="Will be saved">
            <thead>
              <tr>
                <th scope="col">Line</th>
                <th scope="col">As written</th>
                <th scope="col">Ingredient</th>
                <th scope="col" className="num">
                  Used (oz)
                </th>
                <th scope="col" className="num">
                  Cost per lb
                </th>
              </tr>
            </thead>
            <tbody>
              {preview.matched.map((m) => (
                <tr key={m.line}>
                  <td>{m.line}</td>
                  <td>{m.text}</td>
                  <td>{m.ingredientKey}</td>
                  <td className="num">{hundredthsText(divide(m.actualMilliOunces, 10))}</td>
                  <td className="num">
                    {m.costCentsPerLb === null ? '—' : dollarsText(m.costCentsPerLb)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {preview.problems.length > 0 && (
        <>
          <h4>Not matched, will not be saved</h4>
          <ul className="usage-problems" aria-label="Not matched">
            {preview.problems.map((p) => (
              <li key={p.line}>
                Line {p.line}: {p.text === '' ? '(blank)' : p.text}: {p.reason}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
