import { useMemo } from 'react';
import type { CartLine, MenuDocument } from '@cassidys/contracts';
import { Button, Sheet, Tile, TileGrid } from '@cassidys/ui';
import { pictureFor } from '../../icons/FoodPictures';
import { ItemOptionsPanel } from '../ItemOptionsPanel';
import { money, type MenuView } from '../menuView';
import { comboOf, lunchStep, stepWords, type LunchFlow } from './lunchFlow';
import { lunchTiles, slotChoices, upgradeCents } from './lunchSpecials';
import './lunch.css';

export interface LunchSheetProps {
  menu: MenuDocument;
  view: MenuView;
  /** The order's channel: the specials are offered at the counter and on the phone. */
  channel: string;
  busy: boolean;
  /** The special being rung up; undefined shows the four specials. */
  flow: LunchFlow | undefined;
  /** Changing a line of a special: its choices start as the line has them. */
  editing?: CartLine | undefined;
  /** The moment the tiles are judged at (the screen's clock); the hub judges again. */
  now: Date;
  timeZone: string;
  onSpecial: (comboId: string) => void;
  /** An item chosen for the slot (the sandwich, the 16 oz bottle). */
  onItem: (itemId: string) => void;
  /** The slot's item with its choices answered. */
  onLine: (line: CartLine) => void;
  /** Back to the slot's items (another sandwich, another soda). */
  onChooseAgain: () => void;
  /** Cancel: the whole unfinished special goes; the ticket stays as it was. */
  onClose: () => void;
}

/**
 * The counter's Lunch specials button (owner, 2026-11-14): four large tiles with the name and
 * the flyer price, disabled outside their days and hours. A special is then asked one slot at
 * a time: pick, Next, pick, Next (the pizza in the pizza builder, beside the ticket). The price
 * of the special is the hub's, shown on the ticket once it is added.
 */
export function LunchSheet({
  menu,
  view,
  channel,
  busy,
  flow,
  editing,
  now,
  timeZone,
  onSpecial,
  onItem,
  onLine,
  onChooseAgain,
  onClose,
}: LunchSheetProps) {
  const tiles = useMemo(
    () => lunchTiles(menu, channel, now, timeZone),
    [menu, channel, now, timeZone],
  );
  if (flow === undefined) {
    return (
      <Sheet
        open
        onClose={onClose}
        title="Lunch specials"
        size="lg"
        actions={
          <Button variant="secondary" size="lg" onClick={onClose}>
            Back
          </Button>
        }
      >
        <p className="pos-sheet-note pos-lunch-note">Choose one. Prices are plus tax.</p>
        {tiles.length === 0 ? (
          <p className="pos-sheet-note">The menu has no specials for this order.</p>
        ) : (
          <TileGrid label="Lunch specials" minTileWidth={260} className="pos-lunch-grid">
            {tiles.map((tile) => (
              <Tile
                key={tile.comboId}
                size="lg"
                label={tile.label}
                detail={
                  tile.disabledReason === undefined
                    ? money(tile.priceCents)
                    : `${money(tile.priceCents)} · ${tile.disabledReason}`
                }
                disabled={busy || tile.disabledReason !== undefined}
                className="pos-lunch-tile"
                onPress={() => {
                  onSpecial(tile.comboId);
                }}
              />
            ))}
          </TileGrid>
        )}
      </Sheet>
    );
  }

  const combo = comboOf(menu, flow);
  const step = lunchStep(menu, view, flow);
  if (combo === undefined || flow.building === true) return null;
  if (step.kind !== 'choose' && step.kind !== 'options') return null;
  const several = step.kind === 'options' && slotChoices(menu, step.slot).length > 1;
  return (
    <Sheet
      open
      onClose={onClose}
      title={combo.name}
      size="full"
      dismissOnBackdrop={false}
      closeLabel="Cancel special"
      actions={
        <>
          <Button variant="danger" size="lg" onClick={onClose}>
            Cancel special
          </Button>
          {several && (
            <Button variant="secondary" size="lg" onClick={onChooseAgain}>
              Choose another
            </Button>
          )}
        </>
      }
    >
      <p className="pos-sheet-note pos-lunch-note" aria-live="polite">
        {stepWords(combo, flow)}
      </p>
      {step.kind === 'choose' ? (
        <TileGrid label={step.slot.name} minTileWidth={200} className="pos-lunch-grid">
          {step.choices.map((item) => {
            const extra = upgradeCents(step.slot, item);
            return (
              <Tile
                key={item.id}
                size="lg"
                icon={pictureFor(item.name, 'item', item.id)}
                label={item.name}
                detail={extra > 0 ? `+${money(extra)}` : undefined}
                selected={editing?.itemId === item.id}
                disabled={busy || !item.available}
                badge={item.available ? undefined : '86'}
                badgeTone="danger"
                badgeLabel="sold out"
                className="pos-lunch-tile"
                onPress={() => {
                  onItem(item.id);
                }}
              />
            );
          })}
        </TileGrid>
      ) : (
        <div className="pos-lunch-options">
          <ItemOptionsPanel
            key={`${flow.slot}|${step.item.id}`}
            view={view}
            item={step.item}
            quantity={1}
            initial={editing?.itemId === step.item.id ? editing : undefined}
            onAdd={onLine}
            onClose={onClose}
            oneEach
          />
        </div>
      )}
    </Sheet>
  );
}
