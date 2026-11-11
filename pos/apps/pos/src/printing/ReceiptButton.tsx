import { useEffect, useRef, useState } from 'react';
import { Button } from '@cassidys/ui';
import { ApiError, describeError, idempotencyKey } from '../api';
import { printReceipt } from '../api/printing';

export interface ReceiptButtonProps {
  orderId: string;
  size?: 'md' | 'lg';
  disabled?: boolean;
}

export const RECEIPT_SENT = 'Receipt sent to the printer.';
export const RECEIPT_HUB_AWAY =
  'The hub did not answer, so the receipt may not be printed. Press Receipt again: it sends the same request and prints once.';

/** The hub answered and printed nothing: a new press may start fresh. */
const answered = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  // Still being worked on: the next press must repeat it, not start another.
  error.code !== 'IDEMPOTENCY_IN_PROGRESS';

/**
 * Prints the customer receipt on this terminal's receipt printer. One press is one request
 * with its own idempotency key; a press while one is on its way does nothing. After a
 * receipt went out from this button, the next press asks for a copy (REPRINT on the paper).
 * When the hub did not answer, the next press repeats the same request, so it prints once.
 * What happens at the printer afterwards is the print manager's to show.
 */
export function ReceiptButton({ orderId, size = 'lg', disabled = false }: ReceiptButtonProps) {
  const [busy, setBusy] = useState(false);
  /** Stays beside the button until the next press or until the sheet closes. */
  const [result, setResult] = useState<{ ok: boolean; title: string; message?: string } | null>(
    null,
  );
  const sending = useRef(false);
  const sent = useRef(false);
  /** A press the hub did not answer: sent again as it was. */
  const unanswered = useRef<{ key: string; copy: boolean } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const press = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setResult(null);
    const attempt = unanswered.current ?? { key: idempotencyKey(), copy: sent.current };
    try {
      const result = await printReceipt(orderId, attempt.copy, attempt.key);
      unanswered.current = null;
      sent.current = true;
      if (mounted.current) {
        setResult({
          ok: true,
          title: attempt.copy ? 'Receipt copy sent to the printer.' : RECEIPT_SENT,
          message: result.printerName,
        });
      }
    } catch (error) {
      if (answered(error)) {
        unanswered.current = null;
        if (mounted.current) {
          setResult({ ok: false, title: 'No receipt printed', message: describeError(error) });
        }
      } else {
        unanswered.current = attempt;
        if (mounted.current) {
          setResult({ ok: false, title: 'Receipt not confirmed', message: RECEIPT_HUB_AWAY });
        }
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <span className="pos-receipt-button">
      <Button
        size={size}
        variant="secondary"
        loading={busy}
        disabled={disabled}
        onClick={() => {
          void press();
        }}
      >
        Receipt
      </Button>
      {result !== null && (
        <span
          className={`pos-receipt-result ${result.ok ? 'is-ok' : 'is-failed'}`}
          role={result.ok ? 'status' : 'alert'}
        >
          <strong>{result.title}</strong>
          {result.message !== undefined && <span> {result.message}</span>}
        </span>
      )}
    </span>
  );
}
