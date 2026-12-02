import { useState } from 'react';

/**
 * The hub's printer message, cut to the first thing it says: its first sentence. What the
 * hub adds after it (". Also: ...", what to check) is behind Details.
 */
export function printerAlertLine(message: string): string {
  const end = message.indexOf('. ');
  return end === -1 ? message : message.slice(0, end + 1);
}

export interface PrinterAlertProps {
  /** What the hub says about the printers (`PrintingHealth.message`). */
  message: string;
  /** Staff who may open the print manager: Details takes them there. */
  onOpenPrinting?: (() => void) | undefined;
}

/**
 * The printer warning under the header, on every screen while a printer needs someone
 * (D-1, interface review 2026-11; owner 2026-11-23). One line, where it was up to three:
 * the first thing the hub says. Details opens the print manager for staff who may use it;
 * for anyone else it shows the rest in place. The whole message stays in the alert for a
 * screen reader.
 */
export function PrinterAlert({ message, onOpenPrinting }: PrinterAlertProps) {
  const [open, setOpen] = useState(false);
  const line = printerAlertLine(message);
  const more = line !== message;
  const details = more || onOpenPrinting !== undefined;
  return (
    <div className="pos-printer-alert" role="alert">
      <div className="pos-printer-alert-row">
        <span className="pos-printer-alert-line">{line}</span>
        {more && !open && <span className="ui-sr-only"> {message.slice(line.length)}</span>}
        {details && (
          <button
            type="button"
            className="pos-printer-alert-details"
            {...(onOpenPrinting === undefined ? { 'aria-expanded': open } : {})}
            onClick={() => {
              if (onOpenPrinting !== undefined) onOpenPrinting();
              else setOpen((now) => !now);
            }}
          >
            Details
          </button>
        )}
      </div>
      {open && <p className="pos-printer-alert-all">{message}</p>}
    </div>
  );
}
