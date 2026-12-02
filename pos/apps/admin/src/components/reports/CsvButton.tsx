import { useState } from 'react';
import { getReportCsv } from '../../api/report-delivery';
import { saveCsv } from '../../api/reports';
import { describeError } from '../../state/useMenuEditor';

/**
 * Wave 16 (w53): "Download CSV" for one table of the trend, operations, service, customer
 * or delivery report. The hub builds the file (`/v1/reports/<report>/<file>.csv`); the
 * screen only saves it, named as the hub names it.
 */
export function CsvButton({
  report,
  file,
  title,
  from,
  to,
}: {
  report: 'trend' | 'operations' | 'service' | 'customers' | 'delivery';
  file: string;
  /** Says which table, for the button's accessible name. */
  title: string;
  from: string;
  to: string;
}) {
  return (
    <HubCsvButton
      title={title}
      fileName={`${report}-${file}-${from}-to-${to}.csv`}
      load={() => getReportCsv(report, file, from, to)}
    />
  );
}

/**
 * RPT-S (2026-12-01): the same button for any hub-built CSV file: `load` asks the hub for it,
 * `fileName` is what it is saved as. `label` is the button's own text when a panel has more
 * than one file ("By size CSV"); its accessible name always says which table.
 */
export function HubCsvButton({
  title,
  fileName,
  load,
  label = 'Download CSV',
}: {
  title: string;
  fileName: string;
  load: () => Promise<string>;
  label?: string;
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
          load()
            .then((text) => {
              saveCsv(text, fileName);
            })
            .catch((cause: unknown) => {
              setError(describeError(cause));
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        {busy ? 'Preparing…' : label}
      </button>
      {error !== undefined && (
        <span className="banner banner-error" role="alert">
          Could not download: {error}
        </span>
      )}
    </>
  );
}
