import { useMemo } from 'react';
import type { MenuDocument } from '@cassidys/contracts';
import { Button, Sheet, Tile, TileGrid } from '@cassidys/ui';
import type { LocalOrder } from '../../outbox/types';
import { discountTiles } from './discountTiles';
import './discount.css';

export interface DiscountSheetProps {
  menu: MenuDocument;
  order: LocalOrder;
  busy: boolean;
  /** The hub is not answering: the tiles a manager must approve are off. */
  hubAway?: boolean | undefined;
  /**
   * A tile was chosen: its code, its label (what a manager is asked to approve), and whether
   * it is above the staff limit (the hub will ask for a manager).
   */
  onChoose: (code: string, label: string, needsManager: boolean) => void;
  /** Take the discount (and any staff discount) off the order. */
  onRemove: () => void;
  onClose: () => void;
}

/**
 * The counter's Discounts button (owner, 2026-11-14): one large tile per discount staff may
 * give. One discount per order: choosing another replaces the one on. A tile that does not fit
 * the ticket is disabled with the reason. The amount is the hub's, shown on the ticket; the
 * hub asks for a manager above 10% (the PIN sheet opens by itself).
 */
export function DiscountSheet({
  menu,
  order,
  busy,
  hubAway = false,
  onChoose,
  onRemove,
  onClose,
}: DiscountSheetProps) {
  const tiles = useMemo(() => discountTiles(menu, order, { hubAway }), [menu, order, hubAway]);
  const on = tiles.find((t) => t.applied);
  const manual = order.cart.manualDiscount !== undefined;
  const somethingOn = order.cart.couponCodes.length > 0 || manual;
  return (
    <Sheet
      open
      onClose={onClose}
      title="Discounts"
      size="lg"
      actions={
        <>
          <Button variant="secondary" size="lg" onClick={onClose}>
            Back
          </Button>
          <Button variant="danger" size="lg" disabled={busy || !somethingOn} onClick={onRemove}>
            Remove discount
          </Button>
        </>
      }
    >
      <p className="pos-sheet-note pos-discount-note">
        One discount per order.{' '}
        {on !== undefined
          ? `Choosing another replaces ${on.label}.`
          : manual
            ? 'A staff discount is on this order; choosing one here replaces it.'
            : 'Choosing another later replaces it.'}
      </p>
      {tiles.length === 0 ? (
        <p className="pos-sheet-note">The menu has no discounts.</p>
      ) : (
        <TileGrid label="Discounts" minTileWidth={200} className="pos-discount-grid">
          {tiles.map((tile) => (
            <Tile
              key={tile.code}
              size="lg"
              label={tile.label}
              detail={
                tile.applied
                  ? 'On this order'
                  : (tile.disabledReason ?? (tile.needsManager ? 'Manager PIN' : undefined))
              }
              selected={tile.applied}
              disabled={busy || tile.disabledReason !== undefined}
              className="pos-discount-tile"
              onPress={
                tile.applied
                  ? undefined
                  : () => {
                      onChoose(tile.code, tile.label, tile.needsManager);
                    }
              }
            />
          ))}
        </TileGrid>
      )}
    </Sheet>
  );
}
