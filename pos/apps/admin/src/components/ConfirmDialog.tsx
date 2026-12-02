import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from './Modal';

interface ConfirmDialogProps {
  /** The question, e.g. "Delete this shift?". */
  title: string;
  /** What exactly goes, e.g. "Sam, Fri 4:00 PM to 10:00 PM". */
  description: string;
  /** The button that does it, e.g. "Delete shift". */
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * "Are you sure?" before something that is gone at once on the hub. Cancel has the focus,
 * so Enter or Escape keeps it. Drawn over the whole page (a portal on the body); everything
 * else on the page is inert while it is open, and focus goes back to the button pressed.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { title, description, confirmLabel, onConfirm, onCancel } = props;
  const cancel = useRef<HTMLButtonElement>(null);
  const [host] = useState(() => document.createElement('div'));

  // A layout effect: the host must be in the page before the Modal's own effect focuses
  // Cancel inside it.
  useLayoutEffect(() => {
    const pressed = document.activeElement;
    document.body.appendChild(host);
    // Everything else on the page sits behind the question.
    const quieted: HTMLElement[] = [];
    for (const child of [...document.body.children]) {
      if (child === host || !(child instanceof HTMLElement) || child.hasAttribute('inert'))
        continue;
      child.setAttribute('inert', '');
      quieted.push(child);
    }
    return () => {
      for (const el of quieted) el.removeAttribute('inert');
      host.remove();
      // Back to the button that opened it (only now that the page is no longer inert).
      if (pressed instanceof HTMLElement && pressed.isConnected) pressed.focus();
    };
  }, [host]);

  return createPortal(
    <Modal
      role="alertdialog"
      title={title}
      description={description}
      initialFocus={cancel}
      onEscape={onCancel}
    >
      <div className="modal-actions">
        <button ref={cancel} type="button" className="btn btn-primary" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Modal>,
    host,
  );
}
