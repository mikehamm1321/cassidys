import { useCallback, useEffect, useState } from 'react';
import type { PrintManagerSnapshot } from '@cassidys/contracts';
import { PRINTER_HEALTH_LABELS } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { ApiError, describeError, idempotencyKey } from '../api';
import { getPrintManager, printAction, type PrintAction } from '../api/printing';
import { getRegister, setRegisterDrawer, type RegisterState } from '../api/register';

const labels = {
  test: 'test print',
  retry: 'retry',
  reprint: 'reprint',
  reroute: 'backup routing',
  printed: 'it printed',
  'not-needed': 'not needed',
};
const CHECKED: Record<'PRINTED' | 'NOT_NEEDED' | 'REPRINTED', string> = {
  PRINTED: 'Checked: it printed',
  NOT_NEEDED: 'Checked: not needed',
  REPRINTED: 'Checked: reprinted',
};
interface Draft extends PrintAction {
  attempted: boolean;
}
function restore(key: string): Draft | null {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof raw !== 'object' || raw === null) return null;
    const value = raw as Partial<PrintAction>;
    if (
      !['test', 'retry', 'reprint', 'reroute', 'printed', 'not-needed'].includes(
        value.action ?? '',
      ) ||
      typeof value.targetId !== 'string' ||
      typeof value.key !== 'string' ||
      typeof value.reason !== 'string'
    )
      return null;
    return { ...value, attempted: true } as Draft;
  } catch {
    return null;
  }
}

/** Requests remain explicit, durable at the hub and recoverable on a terminal reload. */
export function PrintManager({ employeeId, onBack }: { employeeId: string; onBack: () => void }) {
  const storageKey = `cassidys.pos.printAction.${employeeId}`;
  const [data, setData] = useState<PrintManagerSnapshot | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(() => restore(storageKey));
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  // M6-T11: which printer this terminal's cash drawer hangs on (unknown until the hub says).
  const [register, setRegister] = useState<RegisterState | null>(null);
  const [drawerError, setDrawerError] = useState('');
  useEffect(() => {
    let cancelled = false;
    getRegister()
      .then((state) => {
        if (!cancelled) setRegister(state);
      })
      .catch(() => {
        // Without an answer the drawer buttons stay hidden; printing is not affected.
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const setDrawer = async (printerId: string | null, name: string) => {
    setBusy(true);
    setDrawerError('');
    try {
      const next = await setRegisterDrawer(printerId);
      setRegister(next);
      setNotice(
        printerId === null
          ? 'This terminal no longer opens a cash drawer.'
          : next.drawer?.usable === false
            ? // No sale is hidden while the hub says this printer cannot open a drawer.
              `Set: this terminal's cash drawer opens through ${name}. That printer cannot open it right now (it is turned off, or it cannot open a drawer), so No sale stays hidden until it can.`
            : `Set: this terminal's cash drawer opens through ${name}. Press No sale on the start screen to try it.`,
      );
    } catch (cause) {
      setNotice('');
      setDrawerError(`The cash drawer setting was not changed. ${describeError(cause)}`);
    } finally {
      setBusy(false);
    }
  };
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setData(await getPrintManager());
      setError('');
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 10000);
    return () => {
      clearInterval(timer);
    };
  }, [refresh]);
  const open = (action: PrintAction['action'], targetId: string) => {
    setActionError('');
    setNotice('');
    setDraft(
      restore(storageKey) ?? {
        action,
        targetId,
        reason: '',
        key: idempotencyKey(),
        attempted: false,
      },
    );
  };
  const submit = async () => {
    if (!draft || busy || !draft.reason.trim()) return;
    const pending = { ...draft, reason: draft.reason.trim(), attempted: true };
    // Save before transmission. If storage fails, do not send an unrecoverable action.
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(pending));
    } catch {
      setActionError('Cannot save the request on this terminal. Free storage before printing.');
      return;
    }
    setDraft(pending);
    setBusy(true);
    setActionError('');
    try {
      await printAction({
        action: pending.action,
        targetId: pending.targetId,
        reason: pending.reason,
        key: pending.key,
      });
      sessionStorage.removeItem(storageKey);
      setDraft(null);
      setNotice('Request recorded. Check the job status and paper output.');
      await refresh();
    } catch (cause) {
      // A lost/5xx/in-progress response may follow a committed job. Never issue a new key.
      const uncertain =
        !(cause instanceof ApiError) ||
        cause.status === 0 ||
        cause.status === 401 ||
        cause.status === 403 ||
        cause.status >= 500 ||
        cause.code === 'IDEMPOTENCY_IN_PROGRESS';
      if (uncertain)
        setActionError(
          `Request outcome is unknown. Check the same request to recover its result. ${describeError(cause)}`,
        );
      else {
        sessionStorage.removeItem(storageKey);
        setDraft(null);
        setNotice('');
        setError(describeError(cause));
      }
    } finally {
      setBusy(false);
    }
  };
  const disabled = loading || !!error || busy;
  return (
    <section className="pos-print-manager" aria-labelledby="print-title">
      <div className="pos-print-actions">
        <h1 id="print-title" className="pos-title">
          Print manager
        </h1>
        <Button
          variant="secondary"
          onClick={() => {
            void refresh();
          }}
          disabled={loading || busy}
        >
          Refresh
        </Button>
        <Button variant="secondary" onClick={onBack} disabled={busy}>
          Back to orders
        </Button>
      </div>
      {error && (
        <p role="alert" className="pos-banner pos-banner-error">
          {error}
        </p>
      )}
      {drawerError && (
        <p role="alert" className="pos-banner pos-banner-error">
          {drawerError}
        </p>
      )}
      {notice && (
        <p role="status" className="pos-banner pos-banner-info">
          {notice}
        </p>
      )}
      {loading && !data && <p role="status">Loading printers…</p>}
      <h2>Printers</h2>
      {data?.printers.length === 0 && (
        <p>No printers configured. Hardware setup is waiting for the printer inventory.</p>
      )}
      <div className="pos-print-printers">
        {data?.printers.map((printer) => (
          <article className="pos-print-card" key={printer.id}>
            <h3>{printer.name}</h3>
            <p>
              {printer.enabled ? 'Enabled' : 'Disabled'} · {printer.transport} · {printer.profile}
            </p>
            <p>
              {printer.health === 'UNOBSERVED'
                ? 'Physical status has not been observed.'
                : PRINTER_HEALTH_LABELS[printer.health]}
            </p>
            {printer.checkedAt && (
              <p className="pos-muted">
                Last checked: {new Date(printer.checkedAt).toLocaleString()}
              </p>
            )}
            <Button
              disabled={disabled || !printer.enabled}
              onClick={() => {
                open('test', printer.id);
              }}
            >
              Test print
            </Button>
            {register !== null &&
              (register.drawer?.printerId === printer.id ? (
                <>
                  <p className="pos-print-drawer">
                    This terminal&apos;s cash drawer opens through this printer.
                  </p>
                  <Button
                    variant="secondary"
                    disabled={disabled}
                    onClick={() => {
                      void setDrawer(null, printer.name);
                    }}
                  >
                    Remove this terminal&apos;s cash drawer
                  </Button>
                </>
              ) : (
                <Button
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => {
                    void setDrawer(printer.id, printer.name);
                  }}
                >
                  Set as this terminal&apos;s cash drawer
                </Button>
              ))}
          </article>
        ))}
      </div>
      <h2>Print jobs</h2>
      <p className="pos-muted">
        Up to 200 jobs, with uncertain and failed jobs first. Sent does not confirm paper output.
      </p>
      {data?.jobs.length === 0 && <p>No print jobs yet.</p>}
      <div className="pos-print-jobs">
        {data?.jobs.map((job) => {
          const printer = data.printers.find((p) => p.id === job.printerId);
          const name = printer?.name ?? 'Unknown printer';
          return (
            <article
              className={`pos-print-card pos-print-${job.status.toLowerCase()}`}
              aria-label={`Print job ${job.id}`}
              key={job.id}
            >
              <div className="pos-print-actions">
                <strong>
                  {name} · {job.status}
                </strong>
                <span>
                  {new Date(job.createdAt).toLocaleString()} · {job.attempts} attempts
                </span>
              </div>
              <p className="pos-muted pos-mono">
                Job {job.id}
                {job.reprintOf ? ` · Copy of ${job.reprintOf}` : ''}
              </p>
              {job.lastError && <p>{job.lastError}</p>}
              {job.checked !== null ? (
                <p>
                  {CHECKED[job.checked.outcome]} · {new Date(job.checked.at).toLocaleString()}
                </p>
              ) : (
                job.status === 'UNKNOWN' && (
                  <p>
                    Check the paper before requesting another copy. Delivery may have succeeded.
                  </p>
                )
              )}
              <div className="pos-print-actions">
                {/* The paper check (M10-T09): clears the alert, keeps the record. */}
                {job.status === 'UNKNOWN' && job.checked === null && (
                  <Button
                    disabled={disabled}
                    onClick={() => {
                      open('printed', job.id);
                    }}
                  >
                    It printed
                  </Button>
                )}
                {(job.status === 'UNKNOWN' || job.status === 'FAILED') && job.checked === null && (
                  <Button
                    variant="secondary"
                    disabled={disabled}
                    onClick={() => {
                      open('not-needed', job.id);
                    }}
                  >
                    Not needed
                  </Button>
                )}
                {(job.status === 'FAILED' || job.status === 'QUEUED') && (
                  <Button
                    disabled={disabled || !printer?.enabled}
                    onClick={() => {
                      open('retry', job.id);
                    }}
                  >
                    Retry job
                  </Button>
                )}
                {job.status === 'QUEUED' &&
                  job.backupPrinterId &&
                  job.backupPrinterId !== job.printerId && (
                    <Button
                      variant="secondary"
                      disabled={disabled}
                      onClick={() => {
                        open('reroute', job.id);
                      }}
                    >
                      Use backup
                    </Button>
                  )}
                {(job.status === 'SENT' || job.status === 'UNKNOWN') && (
                  <Button
                    variant="secondary"
                    disabled={disabled || !printer?.enabled}
                    onClick={() => {
                      open('reprint', job.id);
                    }}
                  >
                    Reprint with reason
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      <Sheet
        open={draft !== null}
        title={draft ? `Confirm ${labels[draft.action]}` : 'Print action'}
        onClose={() => {
          if (!busy) setDraft(null);
        }}
        dismissOnBackdrop={!busy}
        actions={
          <Button
            disabled={busy || !draft?.reason.trim()}
            onClick={() => {
              void submit();
            }}
          >
            {busy
              ? 'Recording…'
              : draft?.attempted
                ? 'Check same request'
                : `Confirm ${draft ? labels[draft.action] : 'action'}`}
          </Button>
        }
      >
        {draft && (
          <p className="pos-mono">
            Request for{' '}
            {data?.printers.find((p) => p.id === draft.targetId)?.name ?? `job ${draft.targetId}`}
          </p>
        )}
        {draft?.action === 'reprint' && (
          <p>This makes an additional copy marked REPRINT. Check existing paper first.</p>
        )}
        {draft?.action === 'printed' && (
          <p>The ticket is on the rail: nothing prints, and the printer alert stops counting it.</p>
        )}
        {draft?.action === 'not-needed' && (
          <p>
            Nothing prints (the order was cancelled, served, or written by hand), and the printer
            alert stops counting it.
          </p>
        )}
        {draft?.attempted && (
          <p>
            A saved request is waiting for its result. Checking it will not request another copy.
          </p>
        )}
        {actionError && (
          <p role="alert" className="pos-banner pos-banner-error">
            {actionError}
          </p>
        )}
        <label className="pos-field">
          <span>Reason</span>
          <input
            className="pos-input"
            maxLength={200}
            value={draft?.reason ?? ''}
            disabled={busy || draft?.attempted}
            onChange={(event) => {
              if (draft) setDraft({ ...draft, reason: event.target.value });
            }}
          />
        </label>
      </Sheet>
    </section>
  );
}
