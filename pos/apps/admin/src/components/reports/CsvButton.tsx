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
          getReportCsv(report, file, from, to)
            .then((text) => {
              saveCsv(text, `${report}-${file}-${from}-to-${to}.csv`);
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
