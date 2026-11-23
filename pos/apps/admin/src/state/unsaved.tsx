import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Modal } from '../components/Modal';

/**
 * Where a leave would lose work: `view` is going to another part of the back office (the
 * view's forms unmount), `app` is signing out or closing the page (everything goes), and
 * `{ group }` is a part of a view closing (another panel opened in its place, another
 * recipe chosen): only what was registered with that group is lost.
 */
export type LeaveScope = 'view' | 'app' | { group: string };

export interface UnsavedOptions {
  /** Kept when the view changes (the menu draft lives above the views); lost on sign-out. */
  keepsAcrossViews?: boolean;
  /** The part of the view it lives in, for a `{ group }` leave (see LeaveScope). */
  group?: string;
}

export interface UnsavedChanges {
  /** "I have unsaved changes to <what>" (e.g. "the menu draft"); call the result when saved. */
  register: (what: string, options?: UnsavedOptions) => () => void;
  /** Ask before leaving; true when there is nothing to lose or the person chose to leave. */
  confirmLeave: (scope: LeaveScope) => Promise<boolean>;
  /** Run `go` at once when nothing would be lost, else after "Leave without saving". */
  leave: (scope: LeaveScope, go: () => void) => void;
}

const NOTHING_TO_LOSE: UnsavedChanges = {
  register: () => () => undefined,
  confirmLeave: () => Promise.resolve(true),
  leave: (_scope, go) => {
    go();
  },
};

const Context = createContext<UnsavedChanges>(NOTHING_TO_LOSE);

/** The shared question every way out asks (side menu, Sign out, the timed-out dialog). */
export function useUnsavedChanges(): UnsavedChanges {
  return useContext(Context);
}

/**
 * A form's one line: `useUnsavedWork(dirty ? 'the pay rates' : undefined)`. Registered while
 * `what` is set, gone when it is undefined again (saved or put back) or the form unmounts.
 */
export function useUnsavedWork(what: string | undefined, options: UnsavedOptions = {}): void {
  const { register } = useUnsavedChanges();
  const keeps = options.keepsAcrossViews === true;
  const group = options.group;
  // With the paint, not a moment after it: once the screen says "Saved" a press on another
  // section must not be asked about work that is saved, and a form drawn unsaved must be
  // asked about from its first paint.
  useLayoutEffect(() => {
    if (what === undefined) return;
    return register(what, { keepsAcrossViews: keeps, ...(group === undefined ? {} : { group }) });
  }, [what, keeps, group, register]);
}

/** "a", "a and b", "a, b and c". */
export function listOf(whats: readonly string[]): string {
  const unique = [...new Set(whats)];
  if (unique.length <= 1) return unique[0] ?? '';
  return `${unique.slice(0, -1).join(', ')} and ${unique.at(-1) ?? ''}`;
}

export function leaveText(whats: readonly string[]): string {
  return `Your changes to ${listOf(whats)} will be lost.`;
}

interface Entry {
  what: string;
  keepsAcrossViews: boolean;
  group: string | undefined;
}

interface Asking {
  whats: string[];
  answer: (leave: boolean) => void;
}

/**
 * Holds what is unsaved, asks the one question, and warns when the browser tab is closed or
 * reloaded. While the question is open everything else is inert.
 */
export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const entries = useRef(new Map<number, Entry>());
  const nextId = useRef(1);
  const [size, setSize] = useState(0);
  const [asking, setAsking] = useState<Asking | undefined>(undefined);
  const askingRef = useRef<Asking | undefined>(undefined);

  const register = useCallback((what: string, options: UnsavedOptions = {}) => {
    const id = nextId.current++;
    entries.current.set(id, {
      what,
      keepsAcrossViews: options.keepsAcrossViews === true,
      group: options.group,
    });
    setSize(entries.current.size);
    return () => {
      entries.current.delete(id);
      setSize(entries.current.size);
    };
  }, []);

  const lostOn = useCallback(
    (scope: LeaveScope) =>
      [...entries.current.values()]
        .filter((e) =>
          scope === 'app' ? true : scope === 'view' ? !e.keepsAcrossViews : e.group === scope.group,
        )
        .map((e) => e.what),
    [],
  );

  const confirmLeave = useCallback(
    (scope: LeaveScope) => {
      const whats = lostOn(scope);
      if (whats.length === 0) return Promise.resolve(true);
      // A second question replaces the first, which counts as "Stay".
      askingRef.current?.answer(false);
      return new Promise<boolean>((resolve) => {
        const ask: Asking = {
          whats,
          answer: (leave) => {
            if (askingRef.current === ask) {
              askingRef.current = undefined;
              setAsking(undefined);
            }
            resolve(leave);
          },
        };
        askingRef.current = ask;
        setAsking(ask);
      });
    },
    [lostOn],
  );

  const leave = useCallback(
    (scope: LeaveScope, go: () => void) => {
      // Nothing to lose: no promise, so the view changes in the same click.
      if (lostOn(scope).length === 0) {
        go();
        return;
      }
      void confirmLeave(scope).then((yes) => {
        if (yes) go();
      });
    },
    [lostOn, confirmLeave],
  );

  // Closing or reloading the tab: the browser asks in its own words (it ignores ours).
  useEffect(() => {
    if (size === 0) return;
    // preventDefault is what current browsers (Edge, Chrome on the office PC) ask for.
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [size]);

  const value = useMemo(() => ({ register, confirmLeave, leave }), [register, confirmLeave, leave]);

  return (
    <Context.Provider value={value}>
      <div className="layer" inert={asking !== undefined}>
        {children}
      </div>
      {asking !== undefined && <LeaveDialog asking={asking} />}
    </Context.Provider>
  );
}

function LeaveDialog({ asking }: { asking: Asking }) {
  const stay = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      role="alertdialog"
      title="Leave without saving?"
      description={leaveText(asking.whats)}
      initialFocus={stay}
      onEscape={() => {
        asking.answer(false);
      }}
      className="modal-leave"
    >
      <div className="modal-actions">
        <button
          ref={stay}
          type="button"
          className="btn btn-primary"
          onClick={() => {
            asking.answer(false);
          }}
        >
          Stay
        </button>
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => {
            asking.answer(true);
          }}
        >
          Leave without saving
        </button>
      </div>
    </Modal>
  );
}
