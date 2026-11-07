import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { cx, focusableWithin, targetClass } from '../internal/cx';
import './sheet.css';

export type SheetSide = 'bottom' | 'right' | 'left';
export type SheetSize = 'md' | 'lg' | 'full';

export interface SheetProps {
  open: boolean;
  /** Called for the close button, Escape, and backdrop taps. The parent flips `open`. */
  onClose: () => void;
  title: string;
  side?: SheetSide | undefined;
  size?: SheetSize | undefined;
  children: ReactNode;
  /** Action bar at the bottom: Buttons. */
  actions?: ReactNode;
  closeLabel?: string | undefined;
  /** Tap outside closes (default true). Turn off for flows that must finish. */
  dismissOnBackdrop?: boolean | undefined;
  /** Element to focus on open; defaults to the first focusable inside. */
  initialFocusRef?: RefObject<HTMLElement | null> | undefined;
}

/** What we need from <dialog>; `showModal` is missing in jsdom and old WebViews. */
interface DialogLike {
  showModal?: () => void;
  close?: () => void;
}

/**
 * Bottom/side modal sheet on a real <dialog>. Large close button, Escape closes,
 * focus is trapped inside and restored on close, body scrolls, actions stay put.
 */
export function Sheet(props: SheetProps) {
  if (!props.open) return null;
  return <OpenSheet {...props} />;
}

function OpenSheet({
  onClose,
  title,
  side = 'bottom',
  size = 'md',
  children,
  actions,
  closeLabel = 'Close',
  dismissOnBackdrop = true,
  initialFocusRef,
}: SheetProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const previous = document.activeElement;
    const api: DialogLike = dialog;
    if (api.showModal !== undefined) {
      if (!dialog.open) api.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    const target = initialFocusRef?.current ?? focusableWithin(dialog)[0] ?? dialog;
    target.focus();
    return () => {
      if (api.close !== undefined && dialog.open) api.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [initialFocusRef]);

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const focusables = focusableWithin(dialog);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (first === undefined || last === undefined) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const active = document.activeElement;
    const inside = active instanceof Node && dialog.contains(active) && active !== dialog;
    if (event.shiftKey) {
      if (!inside || active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    onClose();
  };

  const onBackdropClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (dismissOnBackdrop && event.target === event.currentTarget) onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className={cx('ui-sheet', `ui-sheet-${side}`, `ui-sheet-${size}`)}
      aria-labelledby={titleId}
      aria-modal="true"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onCancel={onCancel}
      onClick={onBackdropClick}
    >
      <div className="ui-sheet-panel">
        <header className="ui-sheet-head">
          <h2 id={titleId} className="ui-sheet-title">
            {title}
          </h2>
          <button
            type="button"
            className={cx('ui-sheet-close', targetClass())}
            onClick={() => {
              onClose();
            }}
          >
            <span aria-hidden="true">✕</span>
            <span className="ui-sheet-close-label">{closeLabel}</span>
          </button>
        </header>
        <div className="ui-sheet-body">{children}</div>
        {actions !== undefined && <footer className="ui-sheet-actions">{actions}</footer>}
      </div>
    </dialog>
  );
}
