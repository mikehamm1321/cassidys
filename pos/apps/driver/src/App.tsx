import { useCallback, useEffect, useRef, useState } from 'react';
import { takePairingCode } from '@cassidys/contracts';
import { Button, PinPad, VersionTag } from '@cassidys/ui';
import { DEVICE, STAFF, SIGNED_OUT, request, type Session } from './api';
import { MyRun } from './MyRun';
import { clearQueue, pendingPrefix } from './pending';
import { hubAway } from './reach';
import { MyCash } from './MyCash';
import './driver.css';

export function App() {
  const [paired, setPaired] = useState(() => !!localStorage.getItem(DEVICE));
  // A one-time code from the launcher, after the # of the address: read once, taken out.
  const [linkCode] = useState(() => takePairingCode(window));
  const linkTried = useRef(false);
  const [checking, setChecking] = useState(() => !!sessionStorage.getItem(STAFF));
  const [session, setSession] = useState<Session>();
  const [cashTab, setCashTab] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const epoch = useRef(0),
    sending = useRef(false);
  const [discarded, setDiscarded] = useState(false);
  const current = useRef<Session | undefined>(undefined);
  current.current = session;
  // The driver whose session ended without pressing Lock (idle, or the hub said the session
  // is over). Their saved changes are sent only if the same driver signs in next.
  const previous = useRef<Session | undefined>(undefined);
  const end = useCallback((remember: boolean) => {
    epoch.current++;
    previous.current = remember ? (current.current ?? previous.current) : undefined;
    setDiscarded(false);
    setSession(undefined);
    setCashTab(false);
    setChecking(false);
    try {
      sessionStorage.removeItem(STAFF);
    } catch {
      setError('Device storage is unavailable. Sign in again before continuing.');
    }
  }, []);
  const lock = useCallback(() => {
    end(true);
  }, [end]);
  /** A new sign-in: a different driver never sends, or sees, the last driver's saved taps. */
  const admit = (principal: Session) => {
    const before = previous.current;
    if (before && before.employee.id !== principal.employee.id) {
      try {
        if (clearQueue(pendingPrefix(before.deviceId, before.employee.id)) > 0) setDiscarded(true);
      } catch {
        // Never hand the phone over with the last driver's taps still waiting to be sent.
        lock();
        setError('Device storage is unavailable. Sign in again before continuing.');
        return;
      }
    }
    previous.current = undefined;
    setSession(principal);
  };
  useEffect(() => {
    let alive = true;
    const version = epoch.current;
    if (paired && sessionStorage.getItem(STAFF)) {
      void request<Session>('GET', '/v1/auth/session')
        .then((value) => {
          if (alive && epoch.current === version) {
            setSession(value);
            setChecking(false);
          }
        })
        .catch(() => {
          if (alive && epoch.current === version) lock();
        });
    } else setChecking(false);
    window.addEventListener(SIGNED_OUT, lock);
    return () => {
      alive = false;
      window.removeEventListener(SIGNED_OUT, lock);
    };
  }, [paired, lock]);
  useEffect(() => {
    if (!session) return;
    const idle = session.idleTimeoutSeconds * 1000;
    let timer: ReturnType<typeof setTimeout>,
      touched = Date.now();
    // Signing in needs the hub, so off the shop's Wi-Fi the idle lock would shut the driver
    // out of the run they are driving. While away it waits; the hub still ends the session
    // itself, and the first request back answers 401 if it has. Back in reach, the next
    // tap after 15 untouched minutes locks as before: waiting never counts as a touch.
    const overdue = () => Date.now() - touched >= idle && !hubAway();
    const wait = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (overdue()) lock();
        else wait(Math.max(1000, touched + idle - Date.now()));
      }, ms);
    };
    const activity = () => {
      if (overdue()) {
        lock();
        return;
      }
      touched = Date.now();
      wait(idle);
    };
    const visible = () => {
      if (document.visibilityState === 'visible' && overdue()) lock();
    };
    const events = ['pointerdown', 'keydown', 'touchstart'] as const;
    wait(idle);
    for (const event of events) window.addEventListener(event, activity, { passive: true });
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, activity);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [session, lock]);
  const submit = async (digits: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const version = epoch.current;
    try {
      if (!paired) {
        const value = await request<{ deviceToken: string }>('POST', '/v1/devices/register', {
          pairingCode: digits,
          name: 'Driver app',
          kind: 'DISPATCH',
        });
        if (epoch.current !== version) return;
        localStorage.setItem(DEVICE, value.deviceToken);
        setPaired(true);
      } else {
        const value = await request<{ token: string }>('POST', '/v1/auth/pin', { pin: digits });
        if (epoch.current !== version) return;
        sessionStorage.setItem(STAFF, value.token);
        const principal = await request<Session>('GET', '/v1/auth/session');
        if (epoch.current === version) admit(principal);
      }
    } catch (cause) {
      if (epoch.current === version) {
        lock();
        setError(cause instanceof Error ? cause.message : 'Sign-in failed. Try again.');
      }
    } finally {
      sending.current = false;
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
    <div className="driver-app ui-app">
      <header className="driver-header">
        <div>
          <strong>Cassidy’s Pizza · Driver</strong>
          {session && <p>{session.employee.displayName}</p>}
        </div>
        {session && (
          <Button
            onClick={() => {
              const logout = request('POST', '/v1/auth/logout');
              // The driver chose to sign out: their saved taps wait for them, as before.
              end(false);
              void logout.catch(() => undefined);
            }}
          >
            Lock
          </Button>
        )}
      </header>
      {checking ? (
        <p className="driver-main">Checking staff session…</p>
      ) : session ? (
        session.permissions.includes('DELIVERY_DISPATCH') ? (
          <div key={session.sessionId}>
            {discarded && (
              <p className="driver-main" role="alert">
                The last driver’s run and saved changes were removed from this phone without being
                sent. Tell a manager so they can check those stops.
              </p>
            )}
            {session.permissions.includes('CASH_COLLECT') && (
              <nav className="driver-tabs" aria-label="Driver workspace">
                <Button
                  aria-pressed={!cashTab}
                  variant={cashTab ? 'secondary' : 'primary'}
                  onClick={() => {
                    setCashTab(false);
                  }}
                >
                  My run
                </Button>
                <Button
                  aria-pressed={cashTab}
                  variant={cashTab ? 'primary' : 'secondary'}
                  onClick={() => {
                    setCashTab(true);
                  }}
                >
                  My cash
                </Button>
              </nav>
            )}
            <div hidden={cashTab}>
              <MyRun session={session} />
            </div>
            {session.permissions.includes('CASH_COLLECT') && (
              <div hidden={!cashTab}>
                <MyCash session={session} />
              </div>
            )}
          </div>
        ) : (
          <p className="driver-main" role="alert">
            Driver access is required. Ask a manager.
          </p>
        )
      ) : (
        <main className="driver-login">
          <h1>{paired ? 'Sign in' : 'Pair driver device'}</h1>
          <p>{paired ? 'Enter your staff PIN.' : 'Enter a pairing code from the shop hub.'}</p>
          <PinPad
            key={paired ? 'pin' : 'pair'}
            autoFocus
            minLength={paired ? 4 : 6}
            maxLength={6}
            error={error}
            disabled={busy}
            label={paired ? 'Staff PIN' : 'Pairing code'}
            submitLabel={paired ? 'Sign in' : 'Pair device'}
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
