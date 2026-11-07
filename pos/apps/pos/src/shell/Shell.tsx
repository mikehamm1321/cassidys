import { useCallback, useEffect, useState } from 'react';
import { Button, StatusHeader, type StatusLightProps } from '@cassidys/ui';
import {
  deviceToken,
  fetchLocationName,
  logout,
  onSignedOut,
  restoreSession,
  setStaffToken,
  staffToken,
  type DraftOrder,
  type StaffSession,
} from '../api';
import { LoginScreen } from '../login/LoginScreen';
import { PairingScreen } from '../login/PairingScreen';
import { OrderTypeScreen } from '../orderType/OrderTypeScreen';
import { OrderScreen } from './OrderScreen';
import { screenTitle, type Screen } from './screens';
import { useHubStatus } from './useHubStatus';
import { useIdleTimeout } from './useIdleTimeout';

/** Shown in the header until the published menu names the location. */
const DEFAULT_LOCATION_NAME = "Cassidy's Pizza";

function initialScreen(): Screen {
  if (deviceToken() === undefined) return { kind: 'pairing' };
  if (staffToken() === undefined) return { kind: 'login' };
  return { kind: 'checking' };
}

/**
 * The POS shell (M3-T06): status header on every screen plus the
 * pairing → login → order type → order state machine. Order entry itself
 * arrives in M3-T07 and replaces `OrderScreen`.
 */
export function Shell() {
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [session, setSession] = useState<StaffSession | null>(null);
  const [menuName, setMenuName] = useState<string | undefined>(undefined);
  const hub = useHubStatus();

  const toLogin = useCallback((notice?: string) => {
    setSession(null);
    setScreen(notice === undefined ? { kind: 'login' } : { kind: 'login', notice });
  }, []);

  // Boot: a staff token that survived a reload is checked with the hub; a 401
  // anywhere later (timeout, revoked, signed out elsewhere) returns to the PIN screen.
  useEffect(() => {
    let cancelled = false;
    if (deviceToken() !== undefined && staffToken() !== undefined) {
      restoreSession().then(
        (restored) => {
          if (cancelled) return;
          setSession(restored);
          setScreen({ kind: 'orderType' });
        },
        () => {
          if (!cancelled) toLogin('Your session ended. Sign in again.');
        },
      );
    }
    const off = onSignedOut((reason) => {
      toLogin(reason);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [toLogin]);

  // Shop name from the hub; refreshed on every sign-in.
  const sessionId = session?.sessionId;
  useEffect(() => {
    let cancelled = false;
    void fetchLocationName().then((name) => {
      if (!cancelled && name !== undefined) setMenuName(name);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // Lock after the hub's idle timeout; the device stays paired.
  const lock = useCallback(() => {
    setStaffToken(undefined);
    toLogin('Locked after inactivity. Sign in again.');
  }, [toLogin]);
  useIdleTimeout(session?.idleTimeoutSeconds, lock);

  const signOut = async () => {
    await logout().catch(() => undefined);
    toLogin();
  };

  const lights: StatusLightProps[] = [
    { id: 'hub', label: 'Hub', state: hub },
    // Internet, printer and reader stay `unknown` until their subsystems exist:
    // M4 wires the print manager and the LAN/internet probe, M6 the card reader.
    { id: 'internet', label: 'Internet', state: 'unknown' },
    { id: 'printer', label: 'Printer', state: 'unknown' },
    { id: 'reader', label: 'Reader', state: 'unknown' },
  ];

  let body;
  switch (screen.kind) {
    case 'checking':
      body = (
        <p className="pos-centered" role="status">
          Checking your session…
        </p>
      );
      break;
    case 'pairing':
      body = (
        <PairingScreen
          onPaired={() => {
            setScreen({ kind: 'login' });
          }}
        />
      );
      break;
    case 'login':
      body = (
        <LoginScreen
          notice={screen.notice}
          onSignedIn={(signedIn) => {
            setSession(signedIn);
            setScreen({ kind: 'orderType' });
          }}
        />
      );
      break;
    case 'orderType':
      body = (
        <OrderTypeScreen
          hubState={hub}
          onCreated={(order: DraftOrder) => {
            setScreen({ kind: 'order', order });
          }}
        />
      );
      break;
    case 'order':
      body = (
        <OrderScreen
          order={screen.order}
          employeeName={session?.employee.displayName ?? 'Unknown'}
          onDiscarded={() => {
            setScreen({ kind: 'orderType' });
          }}
        />
      );
      break;
  }

  return (
    <div className="pos-app ui-app">
      <StatusHeader
        locationName={menuName ?? DEFAULT_LOCATION_NAME}
        employeeName={session?.employee.displayName ?? null}
        title={screenTitle(screen)}
        lights={lights}
      >
        {session !== null && (
          <Button
            variant="ghost"
            onClick={() => {
              void signOut();
            }}
          >
            Sign out
          </Button>
        )}
      </StatusHeader>
      <main className="pos-main">{body}</main>
    </div>
  );
}
