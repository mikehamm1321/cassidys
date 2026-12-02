import { useCallback, useEffect, useRef, useState } from 'react';
import { currentSession, loginWithPin, logout, pairDevice, type StaffPrincipal } from '../api/auth';
import { ApiError } from '../api/menu-admin';
import { takePairingCode } from '@cassidys/contracts';
import { deviceToken, onSignedOut, signalSignedOut, staffToken } from '../api/session';
import { DEFAULT_IDLE_SECONDS } from './idle';

export type Gate =
  | { status: 'checking' }
  | { status: 'pair' }
  | { status: 'pin'; notice?: string }
  | { status: 'ready'; principal: StaffPrincipal }
  /**
   * The sign-in ran out while someone was working: the back office stays as it was behind
   * the timed-out dialog until a PIN brings it back or the person signs out.
   */
  | { status: 'timed-out'; principal: StaffPrincipal };

export interface StaffSession {
  gate: Gate;
  busy: boolean;
  error: string | undefined;
  /** Bumped when a different person takes over after a time-out: the back office starts clean. */
  generation: number;
  /** The hub's idle limit for this session, in seconds. */
  idleSeconds: number;
  pair(code: string, name: string): Promise<void>;
  login(pin: string, employeeId?: string): Promise<void>;
  /**
   * The timed-out dialog's PIN. The same employee carries on with everything as it was; a
   * different one first gets `confirmLeave` (the unsaved-changes question): leave starts the
   * back office clean for them, stay signs them out again and keeps the dialog.
   */
  resume: (pin: string, confirmLeave: () => Promise<boolean>) => Promise<void>;
  /** Nobody touched the page for the idle time: time out here, before the hub does. */
  timeOut: () => void;
  /** One request the hub counts as activity (GET /v1/auth/session). */
  keepAlive: () => Promise<void>;
  signOut(): Promise<void>;
}

/** The session check carries the idle limit (the hub's StaffPrincipal); older hubs may not. */
function idleOf(principal: unknown): number | undefined {
  const value = (principal as { idleTimeoutSeconds?: unknown } | null)?.idleTimeoutSeconds;
  return typeof value === 'number' && value > 0 ? value : undefined;
}

function describe(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'DEVICE_LOCKED' || error.code === 'EMPLOYEE_LOCKED') {
      const details = error.details as { retryAfterSeconds?: number } | undefined;
      const seconds = details?.retryAfterSeconds;
      return seconds === undefined
        ? 'Too many wrong PINs. Wait a few minutes and try again.'
        : `Too many wrong PINs. Try again in ${String(seconds)} seconds.`;
    }
    if (error.code === 'PIN_INVALID') return 'Wrong PIN.';
    if (error.code === 'PAIRING_CODE_INVALID')
      return 'That pairing code is wrong, used or expired.';
    return error.message;
  }
  return 'Something went wrong. Try again.';
}

/**
 * The sign-in gate (M3-T02): pair this machine once, then sign in with a PIN
 * each session. A 401 from any later request, while someone was signed in, shows the
 * timed-out dialog over the back office (nothing typed is lost); before that, the PIN screen.
 */
/** What a computer paired from a link is called (the pairing form's own default). */
const LINK_DEVICE_NAME = 'Office PC';

export function useStaffSession(): StaffSession {
  const [gate, setGate] = useState<Gate>({ status: 'checking' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [generation, setGeneration] = useState(0);
  const [idleSeconds, setIdleSeconds] = useState(DEFAULT_IDLE_SECONDS);
  const gateRef = useRef(gate);
  gateRef.current = gate;

  useEffect(() => {
    let cancelled = false;
    // A one-time code from the POS's Back office button or the launcher, after the # of
    // the address: read once and taken out, used only by a computer that is not paired.
    const linkCode = takePairingCode(window);
    // A sign-in already in this tab (a reload, or the POS's Back office button left the
    // POS's own, so one PIN serves both): the hub says whether it still stands.
    const enter = () => {
      if (staffToken() === undefined) {
        setGate({ status: 'pin' });
        return;
      }
      currentSession().then(
        (principal) => {
          if (cancelled) return;
          setIdleSeconds(idleOf(principal) ?? DEFAULT_IDLE_SECONDS);
          setGate({ status: 'ready', principal });
        },
        () => {
          if (!cancelled) setGate({ status: 'pin', notice: 'Your session ended. Sign in again.' });
        },
      );
    };
    if (deviceToken() === undefined) {
      setGate({ status: 'pair' });
      if (linkCode !== undefined) {
        setBusy(true);
        pairDevice(linkCode, LINK_DEVICE_NAME)
          .then(
            () => {
              if (!cancelled) enter();
            },
            (e: unknown) => {
              // The pairing form is showing: the person can type a code instead.
              setError(describe(e));
            },
          )
          .finally(() => {
            setBusy(false);
          });
      }
    } else enter();
    const off = onSignedOut((reason) => {
      setError(undefined);
      // Someone was working: keep their screen (behind the dialog) instead of dropping it.
      setGate((current) =>
        current.status === 'ready'
          ? { status: 'timed-out', principal: current.principal }
          : current.status === 'timed-out'
            ? current
            : { status: 'pin', notice: reason },
      );
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const pair = useCallback(
    (code: string, name: string) =>
      run(async () => {
        await pairDevice(code, name);
        setGate({ status: 'pin' });
      }),
    [run],
  );

  const login = useCallback(
    (pin: string, employeeId?: string) =>
      run(async () => {
        const principal = await loginWithPin(pin, employeeId);
        setIdleSeconds(DEFAULT_IDLE_SECONDS);
        setGate({ status: 'ready', principal });
      }),
    [run],
  );

  const resume = useCallback(
    (pin: string, confirmLeave: () => Promise<boolean>) =>
      run(async () => {
        const before = gateRef.current;
        if (before.status !== 'timed-out') return;
        const principal = await loginWithPin(pin);
        setIdleSeconds(DEFAULT_IDLE_SECONDS);
        if (principal.employee.id === before.principal.employee.id) {
          setGate({ status: 'ready', principal });
          return;
        }
        if (await confirmLeave()) {
          // Another person: what was on the screen is not theirs; start clean, as a sign-out would.
          setGeneration((g) => g + 1);
          setGate({ status: 'ready', principal });
          return;
        }
        // "Stay": the work belongs to whoever timed out. End the new sign-in and keep waiting.
        await logout().catch(() => undefined);
      }),
    [run],
  );

  const timeOut = useCallback(() => {
    if (gateRef.current.status !== 'ready') return;
    // Drops this tab's token and tells the listeners (above): the hub ends the session by
    // itself once its own idle time is up; nothing here keeps it alive.
    signalSignedOut('Your sign-in timed out.');
  }, []);

  const keepAlive = useCallback(async () => {
    if (staffToken() === undefined) return;
    const principal = await currentSession();
    const idle = idleOf(principal);
    if (idle !== undefined) setIdleSeconds(idle);
  }, []);

  const signOut = useCallback(
    () =>
      run(async () => {
        await logout().catch(() => undefined);
        setGate({ status: 'pin' });
      }),
    [run],
  );

  return {
    gate,
    busy,
    error,
    generation,
    idleSeconds,
    pair,
    login,
    resume,
    timeOut,
    keepAlive,
    signOut,
  };
}
