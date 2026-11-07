import { useCallback, useEffect, useRef, useState } from 'react';
import type { CartLine, MenuDocument, MenuItem } from '@cassidys/contracts';
import { Button, StatusHeader, useToast, type StatusLightProps } from '@cassidys/ui';
import {
  describeError,
  deviceToken,
  fetchLocation,
  getOrder,
  getPublishedMenu,
  logout,
  onSignedOut,
  openOrdersFeed,
  quoteCart,
  restoreSession,
  setStaffToken,
  staffToken,
  type OrderSnapshot,
  type StaffSession,
} from '../api';
import { LoginScreen } from '../login/LoginScreen';
import { PairingScreen } from '../login/PairingScreen';
import { OrderTypeScreen } from '../orderType/OrderTypeScreen';
import { PizzaBuilder } from '../builder';
import { OrderEntryScreen } from '../order/OrderEntryScreen';
import { screenTitle, type Screen } from './screens';
import { useHubStatus } from './useHubStatus';
import { useIdleTimeout } from './useIdleTimeout';

/** Shown in the header until the hub names the location. */
const DEFAULT_LOCATION_NAME = "Cassidy's Pizza";

function initialScreen(): Screen {
  if (deviceToken() === undefined) return { kind: 'pairing' };
  if (staffToken() === undefined) return { kind: 'login' };
  return { kind: 'checking' };
}

/**
 * The POS shell (M3-T06): status header on every screen plus the
 * pairing → login → order type → order entry state machine.
 */
export function Shell() {
  const toast = useToast();
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [session, setSession] = useState<StaffSession | null>(null);
  const [location, setLocation] = useState<{ id: string; name: string } | undefined>(undefined);
  const [menu, setMenu] = useState<MenuDocument | undefined>(undefined);
  const [menuError, setMenuError] = useState<string | undefined>(undefined);
  const hub = useHubStatus();
  const screenRef = useRef(screen);
  screenRef.current = screen;
  // The pizza builder (M3-T08) opens over the order screen and resolves a cart line, or nothing.
  const [builder, setBuilder] = useState<{
    orderId: string;
    item: MenuItem;
    initial: CartLine | undefined;
    resolve: (line: CartLine | undefined) => void;
  } | null>(null);
  const buildPizza = useCallback(
    (item: MenuItem, initial?: CartLine) =>
      new Promise<CartLine | undefined>((resolve) => {
        const current = screenRef.current;
        if (current.kind !== 'order') {
          resolve(undefined);
          return;
        }
        setBuilder({ orderId: current.order.id, item, initial, resolve });
      }),
    [],
  );
  // A builder belongs to one order on screen. Leaving that order (idle lock,
  // sign-out, a 401, Discard) cancels it, so it never reappears over the next
  // order with a callback still bound to the old one.
  const builderOrderId =
    builder === null || screen.kind !== 'order' || screen.order.id !== builder.orderId
      ? undefined
      : builder.orderId;
  useEffect(() => {
    if (builder !== null && builderOrderId === undefined) {
      builder.resolve(undefined);
      setBuilder(null);
    }
  }, [builder, builderOrderId]);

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

  // Shop id and name from the hub; refreshed on every sign-in.
  const sessionId = session?.sessionId;
  useEffect(() => {
    let cancelled = false;
    void fetchLocation().then((found) => {
      if (!cancelled && found !== undefined) setLocation(found);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // The published menu, loaded once per sign-in (the admin console publishes new versions rarely).
  const loadMenu = useCallback(() => {
    setMenuError(undefined);
    getPublishedMenu().then(
      (published) => {
        setMenu(published.document);
      },
      (error: unknown) => {
        const message = describeError(error);
        setMenuError(message);
        toast.show({ kind: 'error', title: 'Menu not loaded', message });
      },
    );
  }, []);
  useEffect(() => {
    if (sessionId !== undefined) loadMenu();
  }, [sessionId, loadMenu]);

  // Live order feed (M3-T12): when another terminal moves the order on this
  // screen, refetch it. Skipped in unit tests, which script fetch only.
  const locationId = location?.id;
  useEffect(() => {
    if (sessionId === undefined || locationId === undefined || import.meta.env.MODE === 'test')
      return;
    const feed = openOrdersFeed({
      locationId,
      onEvent: (_event, payload) => {
        const current = screenRef.current;
        if (current.kind !== 'order' || current.order.id !== payload.orderId) return;
        if (payload.revision <= current.order.revision) return;
        void getOrder(payload.orderId).then(
          (fresh) => {
            if (screenRef.current.kind === 'order' && screenRef.current.order.id === fresh.id) {
              setScreen({ kind: 'order', order: fresh });
            }
          },
          () => undefined,
        );
      },
    });
    return () => {
      feed.close();
    };
  }, [sessionId, locationId]);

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
          onCreated={(order: OrderSnapshot) => {
            setScreen({ kind: 'order', order });
          }}
        />
      );
      break;
    case 'order':
      if (menu === undefined) {
        body =
          menuError === undefined ? (
            <p className="pos-centered" role="status">
              Loading the menu…
            </p>
          ) : (
            <div className="pos-centered">
              <p className="pos-banner pos-banner-error" role="alert">
                The menu could not be loaded: {menuError}
              </p>
              <Button onClick={loadMenu}>Try again</Button>
            </div>
          );
        break;
      }
      body = (
        <OrderEntryScreen
          order={screen.order}
          menu={menu}
          buildPizza={buildPizza}
          onOrderChanged={(order) => {
            setScreen({ kind: 'order', order });
          }}
          onSent={() => {
            setScreen({ kind: 'orderType' });
          }}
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
        locationName={location?.name ?? DEFAULT_LOCATION_NAME}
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
      {builder !== null &&
        builderOrderId !== undefined &&
        menu !== undefined &&
        screen.kind === 'order' && (
          <div className="pos-builder-overlay">
            <PizzaBuilder
              menu={menu}
              item={builder.item}
              {...(builder.initial === undefined ? {} : { initial: builder.initial })}
              quote={(line) =>
                quoteCart(
                  { lines: [line], couponCodes: [], declinedComplimentary: [] },
                  screen.order.fulfillment.type,
                )
              }
              onDone={(line) => {
                builder.resolve(line);
                setBuilder(null);
              }}
              onCancel={() => {
                builder.resolve(undefined);
                setBuilder(null);
              }}
            />
          </div>
        )}
    </div>
  );
}
