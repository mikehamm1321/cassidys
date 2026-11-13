import { useCallback, useEffect, useRef, useState } from 'react';
import { takePairingCode } from '@cassidys/contracts';
import { Button, PinPad } from '@cassidys/ui';
import { DEVICE, STAFF, SIGNED_OUT, request, type Session } from './api';
import { MyRun } from './MyRun';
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
  const lock = useCallback(() => {
    epoch.current++;
    setSession(undefined);
    setCashTab(false);
    setChecking(false);
    try {
      sessionStorage.removeItem(STAFF);
    } catch {
      setError('Device storage is unavailable. Sign in again before continuing.');
    }
  }, []);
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
    let timer: ReturnType<typeof setTimeout>,
      deadline = 0;
    const arm = () => {
      clearTimeout(timer);
      deadline = Date.now() + session.idleTimeoutSeconds * 1000;
      timer = setTimeout(lock, session.idleTimeoutSeconds * 1000);
    };
    const activity = () => {
      if (Date.now() >= deadline) lock();
      else arm();
    };
    const visible = () => {
      if (document.visibilityState === 'visible' && Date.now() >= deadline) lock();
    };
    const events = ['pointerdown', 'keydown', 'touchstart'] as const;
    arm();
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
        if (epoch.current === version) setSession(principal);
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
              const end = request('POST', '/v1/auth/logout');
              lock();
              void end.catch(() => undefined);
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
        </main>
      )}
    </div>
  );
}
