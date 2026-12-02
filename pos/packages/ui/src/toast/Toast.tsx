import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Button } from '../button/Button';
import { cx, targetClass } from '../internal/cx';
import './toast.css';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';
export type ToastCorner = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';

export interface ToastAction {
  label: string;
  onPress: () => void;
  /** Dismiss the toast after the action runs (default true). */
  dismissOnPress?: boolean | undefined;
}

export interface ToastOptions {
  kind?: ToastKind | undefined;
  /** What happened: "Kitchen printer offline — ticket queued." */
  title: string;
  /** What to do about it. */
  message?: string | undefined;
  /** Makes the error actionable (BLUEPRINT §13.1): "Reroute", "Retry". */
  action?: ToastAction | undefined;
  /** 0 keeps the toast until dismissed. Defaults per kind, see DEFAULT_TOAST_DURATION_MS. */
  durationMs?: number | undefined;
  /** Showing again with the same id replaces the earlier toast. */
  id?: string | undefined;
}

export interface ToastRecord {
  id: string;
  kind: ToastKind;
  title: string;
  message?: string | undefined;
  action?: ToastAction | undefined;
  durationMs: number;
}

export interface ToastApi {
  /** Returns the toast id. */
  show: (options: ToastOptions) => string;
  dismiss: (id: string) => void;
  dismissAll: () => void;
}

/** Errors stay until someone deals with them; the rest auto-dismiss. */
export const DEFAULT_TOAST_DURATION_MS: Readonly<Record<ToastKind, number>> = {
  info: 4000,
  success: 4000,
  warning: 8000,
  error: 0,
};

const KIND_TEXT: Readonly<Record<ToastKind, string>> = {
  info: 'Info',
  success: 'Done',
  warning: 'Warning',
  error: 'Error',
};
const KIND_GLYPH: Readonly<Record<ToastKind, string>> = {
  info: 'i',
  success: '✓',
  warning: '!',
  error: '✕',
};

const ToastContext = createContext<ToastApi | null>(null);

export interface ToastProviderProps {
  children: ReactNode;
  corner?: ToastCorner | undefined;
  /** Oldest toasts drop off beyond this many (default 4). */
  max?: number | undefined;
  /** Per-kind auto-dismiss overrides, in ms. Pass a stable object. */
  durations?: Partial<Record<ToastKind, number>> | undefined;
}

/** The only global state in the kit: a toast stack in one corner. */
export function ToastProvider({
  children,
  corner = 'top-right',
  max = 4,
  durations,
}: ToastProviderProps) {
  const [toasts, setToasts] = useState<readonly ToastRecord[]>([]);
  const counter = useRef(0);

  const api = useMemo<ToastApi>(() => {
    const dismiss = (id: string) => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    };
    const show = (options: ToastOptions): string => {
      const kind = options.kind ?? 'info';
      counter.current += 1;
      const id = options.id ?? `ui-toast-${counter.current}`;
      const record: ToastRecord = {
        id,
        kind,
        title: options.title,
        message: options.message,
        action: options.action,
        durationMs: options.durationMs ?? durations?.[kind] ?? DEFAULT_TOAST_DURATION_MS[kind],
      };
      setToasts((current) => [...current.filter((toast) => toast.id !== id), record].slice(-max));
      return id;
    };
    const dismissAll = () => {
      setToasts([]);
    };
    return { show, dismiss, dismissAll };
  }, [durations, max]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <section className={`ui-toasts ui-toasts-${corner}`} aria-label="Notifications">
        {toasts.map((toast) => (
          <ToastCard key={toast.id} toast={toast} onDismiss={api.dismiss} />
        ))}
      </section>
    </ToastContext.Provider>
  );
}

/** Access the toast stack. Throws outside a ToastProvider so the mistake is loud. */
export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (api === null) throw new Error('useToast() must be used inside <ToastProvider>');
  return api;
}

export interface ToastCardProps {
  toast: ToastRecord;
  onDismiss: (id: string) => void;
}

/** One toast. Exported so galleries and tests can render a static card. */
export function ToastCard({ toast, onDismiss }: ToastCardProps) {
  const [paused, setPaused] = useState(false);
  const { id, kind, title, message, action, durationMs } = toast;

  useEffect(() => {
    if (paused || durationMs <= 0) return undefined;
    const timer = setTimeout(() => {
      onDismiss(id);
    }, durationMs);
    return () => {
      clearTimeout(timer);
    };
  }, [paused, durationMs, id, onDismiss]);

  const pause = () => {
    setPaused(true);
  };
  const resume = () => {
    setPaused(false);
  };
  const urgent = kind === 'error' || kind === 'warning';

  return (
    <div
      className={cx('ui-toast', `ui-toast-${kind}`, paused && 'ui-toast-paused')}
      role={urgent ? 'alert' : 'status'}
      data-toast-id={id}
      onPointerDown={pause}
      onPointerEnter={pause}
      onPointerLeave={resume}
      onPointerCancel={resume}
      onFocus={pause}
      onBlur={resume}
    >
      <span className="ui-toast-icon" aria-hidden="true">
        {KIND_GLYPH[kind]}
      </span>
      <div className="ui-toast-body">
        <p className="ui-toast-title">
          <span className="ui-sr-only">{KIND_TEXT[kind]}: </span>
          {title}
        </p>
        {message !== undefined && <p className="ui-toast-message">{message}</p>}
        {action !== undefined && (
          <div className="ui-toast-actions">
            <Button
              variant={kind === 'error' ? 'danger' : 'secondary'}
              onClick={() => {
                action.onPress();
                if (action.dismissOnPress !== false) onDismiss(id);
              }}
            >
              {action.label}
            </Button>
          </div>
        )}
      </div>
      <button
        type="button"
        className={cx('ui-toast-close', targetClass())}
        aria-label="Dismiss"
        onClick={() => {
          onDismiss(id);
        }}
      >
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  );
}
