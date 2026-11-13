import { useEffect, useState, type ReactNode } from 'react';
import { Tile, TileGrid, useToast } from '@cassidys/ui';
import { ApiError, describeError, type FulfillmentInput } from '../api';
import { pictureFor } from '../icons/FoodPictures';
import type { LocalOrder } from '../outbox/types';
import type { OrderClient } from '../sync/orderClient';
import { QuickStart } from '../orderType/OrderTypeScreen';
import {
  adminBaseUrl,
  backOfficeAddress,
  backOfficeLinks,
  carrySignIn,
  type BackOfficeLink,
} from './backOffice';
import './home.css';

export interface HomeScreenProps {
  client: OrderClient;
  permissions: readonly string[];
  /**
   * An order was started. `typeChosen` is false for "Take an order": the type is asked at
   * Finish order (Q-67); true when a quick-start key already chose it.
   */
  onStarted: (order: LocalOrder, typeChosen: boolean) => void;
  onOpenBoard: () => void;
  onOpenPrinting?: (() => void) | undefined;
  onOpenDrivers?: (() => void) | undefined;
  onOpenDispatch?: (() => void) | undefined;
  onOpenMyShifts?: (() => void) | undefined;
  /** Phone-assistant orders waiting for a check; a tile shows while any wait. */
  aiWaiting?: number | undefined;
  onOpenAiOrders?: (() => void) | undefined;
  /** The register's "No sale" button, on terminals that have a cash drawer (M6-T11). */
  register?: ReactNode;
  /** Where the back office lives; the build's own `/admin/` unless told otherwise. */
  adminUrl?: string | undefined;
  /** Goes to the back office (this tab); tests pass a spy. */
  onOpenOffice?: ((address: string) => void) | undefined;
  /** The address for a back office link, with a pairing code when one is needed. */
  officeAddress?: ((href: string) => Promise<string>) | undefined;
}

/** A plain glyph for a tile that has no food picture; decorative, the label names it. */
const glyph = (text: string) => <span className="pos-home-glyph">{text}</span>;

/**
 * The main menu (Q-67, the owner's SelbySoft habit): order taking first, then the orders,
 * the kitchen and drivers, the printers, and for owners and managers the back office. Each
 * front-desk tool keeps its key (F3, F4, F9, F10; F5–F8 start an order of that type).
 */
export function HomeScreen({
  client,
  permissions,
  onStarted,
  onOpenBoard,
  onOpenPrinting,
  onOpenDrivers,
  onOpenDispatch,
  onOpenMyShifts,
  aiWaiting = 0,
  onOpenAiOrders,
  register,
  adminUrl,
  onOpenOffice,
  officeAddress,
}: HomeScreenProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const office: BackOfficeLink[] = backOfficeLinks(permissions, adminUrl);
  // The back office is another app: it opens in this tab, and Back returns here.
  const openOffice = async (href: string) => {
    if (busy) return;
    setBusy(true);
    const address = await (officeAddress ?? ((to) => backOfficeAddress(to, { permissions })))(href);
    setBusy(false);
    // One PIN: the sign-in goes along.
    carrySignIn(address);
    if (onOpenOffice) onOpenOffice(address);
    else window.location.assign(address);
  };

  const start = async (fulfillment: FulfillmentInput, typeChosen: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const order = await client.start(fulfillment);
      if (order.queued > 0) {
        toast.show({
          kind: 'warning',
          title: 'Hub not answering',
          message: 'This order is saved on the terminal and sent when the hub is back.',
          id: 'pos-hub-away',
        });
      }
      onStarted(order, typeChosen);
    } catch (error) {
      // A 401 already sent the shell back to the PIN screen; anything else is shown and we stay.
      if (!(error instanceof ApiError && error.status === 401)) {
        toast.show({
          kind: 'error',
          title: 'Could not start the order',
          message: describeError(error),
          id: 'pos-order-start',
        });
      }
      setBusy(false);
    }
  };
  // Q-67: the draft still needs a type in its data; it starts as pickup, as before, and
  // the screen asks the real type at Finish order.
  const takeOrder = () => {
    void start({ type: 'PICKUP' }, false);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const keyed: Record<string, (() => void) | undefined> = {
        F3: onOpenDispatch,
        F4: onOpenDrivers,
        F10: onOpenPrinting,
      };
      if (!(event.key in keyed)) return;
      // A dialog owns the keys while it is open; F3–F10 never reach the browser either way.
      const blocked =
        event.defaultPrevented || document.querySelector('[role="dialog"], dialog[open]') !== null;
      event.preventDefault();
      if (!blocked && !busy) keyed[event.key]?.();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onOpenDispatch, onOpenDrivers, onOpenPrinting, busy]);

  return (
    <section className="pos-screen pos-home" aria-labelledby="pos-home-title">
      <h1 id="pos-home-title" className="pos-title">
        Main menu
      </h1>
      <TileGrid label="Main menu" minTileWidth={170} className="pos-tiles pos-start-groups">
        <Tile
          size="lg"
          className="pos-home-take"
          label="Take an order"
          detail="Items first, order type at the end"
          aria-label="Take an order"
          icon={pictureFor('Pizza', 'group')}
          disabled={busy}
          onPress={takeOrder}
        />
        <Tile
          size="lg"
          label="Open orders"
          detail="F9"
          aria-label="Open orders"
          icon={glyph('☰')}
          disabled={busy}
          onPress={onOpenBoard}
        />
        {aiWaiting > 0 && onOpenAiOrders && (
          <Tile
            size="lg"
            label="AI orders"
            detail={`${String(aiWaiting)} waiting`}
            aria-label={`AI orders: ${String(aiWaiting)} waiting`}
            icon={glyph('☎')}
            badge={aiWaiting}
            badgeTone="accent"
            disabled={busy}
            onPress={onOpenAiOrders}
          />
        )}
        {onOpenDispatch && (
          <Tile
            size="lg"
            label="Dispatch"
            detail="F3"
            aria-label="Dispatch"
            icon={glyph('➜')}
            disabled={busy}
            onPress={onOpenDispatch}
          />
        )}
        {onOpenDrivers && (
          <Tile
            size="lg"
            label="Driver shifts"
            detail="F4"
            aria-label="Driver shifts"
            icon={glyph('⏱')}
            disabled={busy}
            onPress={onOpenDrivers}
          />
        )}
        {onOpenPrinting && (
          <Tile
            size="lg"
            label="Print manager"
            detail="F10"
            aria-label="Print manager"
            icon={glyph('⎙')}
            disabled={busy}
            onPress={onOpenPrinting}
          />
        )}
        {office.length > 0 && (
          <Tile
            size="lg"
            label="Back office"
            detail="Menu, reports, settings"
            aria-label="Back office"
            icon={glyph('⚙')}
            disabled={busy}
            onPress={() => {
              void openOffice(adminUrl ?? adminBaseUrl());
            }}
          />
        )}
        {onOpenMyShifts && (
          <Tile
            size="lg"
            label="My shifts"
            aria-label="My shifts"
            icon={glyph('▦')}
            disabled={busy}
            onPress={onOpenMyShifts}
          />
        )}
      </TileGrid>
      {office.length > 0 && (
        <nav className="pos-home-office" aria-labelledby="pos-home-office-title">
          <h2 id="pos-home-office-title" className="pos-home-subtitle">
            Back office
          </h2>
          {office.map((link) => (
            <a
              key={link.id}
              className="ui-tile ui-target-lg ui-tile-lg pos-home-office-link"
              href={link.href}
              onClick={(event) => {
                // A plain click goes through the same door as the tile (pairing included);
                // the address stays on the link for a new tab or a copy.
                event.preventDefault();
                void openOffice(link.href);
              }}
            >
              <span className="ui-tile-label">{link.label}</span>
              <span className="ui-tile-detail">{link.detail}</span>
            </a>
          ))}
        </nav>
      )}
      <div className="pos-home-quick">
        <h2 className="pos-home-subtitle">Start as</h2>
        <QuickStart
          busy={busy}
          onStart={(fulfillment) => {
            void start(fulfillment, true);
          }}
        />
        {register != null && <p className="pos-order-type-more">{register}</p>}
      </div>
    </section>
  );
}
