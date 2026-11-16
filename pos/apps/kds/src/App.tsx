import { useCallback, useEffect, useRef, useState } from 'react';
import { takePairingCode } from '@cassidys/contracts';
import { Button, PinPad, StatusHeader, VersionTag } from '@cassidys/ui';
import { DEVICE, STAFF, request, type Session } from './api';
import { KitchenBoard } from './KitchenBoard';
import './kds.css';

/** Shown on the sign-in screen after the screen locked itself for lack of a touch. */
export const IDLE_LOCK_MESSAGE =
  'This screen signed out after no touch. Tickets are hidden until someone signs in.';

export function App() {
  const [paired, setPaired] = useState(() => !!localStorage.getItem(DEVICE));
  // A one-time code from the launcher, after the # of the address: read once, taken out.
  const [linkCode] = useState(() => takePairingCode(window));
  const linkTried = useRef(false);
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(() => !!sessionStorage.getItem(STAFF));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const lock = useCallback(() => {
    sessionStorage.removeItem(STAFF);
    setSession(null);
    setChecking(false);
  }, []);
  useEffect(() => {
    let active = true;
    if (paired && sessionStorage.getItem(STAFF)) {
      void request<Omit<Session, 'idleTimeoutSeconds'> & { idleTimeoutSeconds?: number }>(
        'GET',
        '/v1/auth/session',
      )
        .then((value) => {
          if (active) setSession({ ...value, idleTimeoutSeconds: value.idleTimeoutSeconds ?? 120 });
        })
        .catch((e: unknown) => {
          if (active) {
            lock();
            setError(e instanceof Error ? e.message : String(e));
          }
        })
        .finally(() => {
          if (active) setChecking(false);
        });
    } else setChecking(false);
    window.addEventListener('kds-signed-out', lock);
    return () => {
      active = false;
      window.removeEventListener('kds-signed-out', lock);
    };
  }, [paired, lock]);
  useEffect(() => {
    if (!session) return;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        lock();
        // Say why the tickets went away: a blank PIN pad on the wall reads as "no orders".
        setError(IDLE_LOCK_MESSAGE);
      }, session.idleTimeoutSeconds * 1000);
    };
    const events = ['pointerdown', 'pointermove', 'keydown', 'touchstart'] as const;
    for (const event of events) window.addEventListener(event, arm, { passive: true });
    arm();
    return () => {
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, arm);
    };
  }, [session, lock]);
  const submit = async (digits: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!paired) {
        const value = await request<{ deviceToken: string }>('POST', '/v1/devices/register', {
          pairingCode: digits,
          name: 'Kitchen display',
          kind: 'KDS',
        });
        localStorage.setItem(DEVICE, value.deviceToken);
        setPaired(true);
      } else {
        const value = await request<{ token: string; session: Session }>('POST', '/v1/auth/pin', {
          pin: digits,
        });
        sessionStorage.setItem(STAFF, value.token);
        setSession(value.session);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // The launcher's code is tried once; a refusal leaves the usual pairing screen.
  useEffect(() => {
    if (paired || linkCode === undefined || linkTried.current) return;
    linkTried.current = true;
    void submit(linkCode);
    // Once, with the code the screen was opened with.
  }, []);
  return (
    <div className="kds-app ui-app" data-theme="dark">
      <StatusHeader
        locationName="Cassidy's Pizza"
        employeeName={session?.employee.displayName}
        title="Kitchen"
        lights={[]}
      >
        {session && (
          <Button
            onClick={() => {
              const logout = request('POST', '/v1/auth/logout');
              lock();
              void logout.catch(() => undefined);
            }}
          >
            Lock
          </Button>
        )}
      </StatusHeader>
      {checking ? (
        <p>Checking staff session…</p>
      ) : session ? (
        <KitchenBoard key={session.employee.id} session={session} />
      ) : (
        <main className="kds-login">
          <h1>{paired ? 'Sign in' : 'Pair kitchen display'}</h1>
          <p>
            {paired
              ? 'Enter your staff PIN. Sign in as a cook to keep this screen on for the shift.'
              : 'Enter a pairing code from the hub.'}
          </p>
          <PinPad
            key={paired ? 'pin' : 'pair'}
            autoFocus
            minLength={paired ? 4 : 6}
            maxLength={6}
            error={error}
            disabled={busy}
            label={paired ? 'Staff PIN' : 'Pairing code'}
            submitLabel={paired ? 'Sign in' : 'Pair display'}
            onSubmit={(digits) => {
              void submit(digits);
            }}
          />
          <VersionTag />
        </main>
      )}
    </div>
  );
}
