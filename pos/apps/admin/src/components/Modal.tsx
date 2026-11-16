import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
}

interface ModalProps {
  title: string;
  /** Read out with the title when the dialog opens. */
  description?: ReactNode;
  role?: 'dialog' | 'alertdialog';
  /** Focus on open; else the first control inside. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Escape; leave out when the dialog must be answered (the timed-out sign-in). */
  onEscape?: () => void;
  /** Extra class on the screen behind the card (how dark it is). */
  className?: string;
  children: ReactNode;
}

/**
 * A modal card over a scrim. The caller makes everything behind it `inert`; this traps Tab
 * inside, focuses the first control (or `initialFocus`) and gives focus back on close, so a
 * button that was pressed before can be pressed again.
 */
export function Modal(props: ModalProps) {
  const {
    title,
    description,
    role = 'dialog',
    initialFocus,
    onEscape,
    className,
    children,
  } = props;
  const card = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const previous = document.activeElement;
    const root = card.current;
    if (root !== null) (initialFocus?.current ?? focusables(root)[0] ?? root).focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
    // Once per opening.
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && onEscape !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
      return;
    }
    if (event.key !== 'Tab' || card.current === null) return;
    const list = focusables(card.current);
    const first = list[0];
    const last = list.at(-1);
    if (first === undefined || last === undefined) {
      event.preventDefault();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !card.current.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !card.current.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className={`modal-scrim${className === undefined ? '' : ` ${className}`}`}>
      <div
        ref={card}
        className="modal-card"
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description === undefined ? undefined : descriptionId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className="modal-title">
          {title}
        </h2>
        {description !== undefined && (
          <p id={descriptionId} className="modal-text">
            {description}
          </p>
        )}
        {children}
      </div>
    </div>
  );
}
