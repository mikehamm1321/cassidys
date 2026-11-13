import { useCallback, useEffect, useState } from 'react';
import { currentSession, loginWithPin, logout, pairDevice, type StaffPrincipal } from '../api/auth';
import { ApiError } from '../api/menu-admin';
import { takePairingCode } from '@cassidys/contracts';
import { deviceToken, onSignedOut, staffToken } from '../api/session';

export type Gate =
  | { status: 'checking' }
  | { status: 'pair' }
  | { status: 'pin'; notice?: string }
  | { status: 'ready'; principal: StaffPrincipal };

export interface StaffSession {
  gate: Gate;
  busy: boolean;
  error: string | undefined;
  pair(code: string, name: string): Promise<void>;
  login(pin: string, employeeId?: string): Promise<void>;
  signOut(): Promise<void>;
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
 * each session. A 401 from any later request drops back to the PIN screen.
 */
/** What a computer paired from a link is called (the pairing form's own default). */
const LINK_DEVICE_NAME = 'Office PC';

export function useStaffSession(): StaffSession {
  const [gate, setGate] = useState<Gate>({ status: 'checking' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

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
          if (!cancelled) setGate({ status: 'ready', principal });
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
      setGate({ status: 'pin', notice: reason });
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
        setGate({ status: 'ready', principal });
      }),
    [run],
  );

  const signOut = useCallback(
    () =>
      run(async () => {
        await logout().catch(() => undefined);
        setGate({ status: 'pin' });
      }),
    [run],
  );

  return { gate, busy, error, pair, login, signOut };
}
