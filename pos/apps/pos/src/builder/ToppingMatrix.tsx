import { pictureFor } from '../icons/FoodPictures';
import type { MenuModifier, ModifierAction, Portion } from '@cassidys/contracts';
import { Tile, TileGrid } from '@cassidys/ui';
import { formatAddOn } from './format';
import { addOnCents, modifiersIn, type MenuView } from './menu-view';
import type { ToppingSelection } from './state';
import { useLongPress } from './useLongPress';
import { longWordClass } from './longWord';

export interface ToppingMatrixProps {
  view: MenuView;
  /** The pizza whose groups and recipe the matrix shows. */
  itemId: string;
  sizeKey: string;
  /** How a selected topping reads: "on the whole pizza" or "on this section". */
  scope: Portion;
  included: ReadonlySet<string>;
  selections: ReadonlyMap<string, ToppingSelection>;
  onTap: (modifierId: string) => void;
  onMore: (modifierId: string) => void;
}

const ACTION_BADGE: Readonly<Partial<Record<ModifierAction, string>>> = {
  REMOVE: 'NO',
  LIGHT: 'LIGHT',
  EXTRA: 'EXTRA',
  DOUBLE: '2×',
  ON_SIDE: 'SIDE',
  SUBSTITUTE: 'SUB',
};

const ACTION_SPOKEN: Readonly<Record<ModifierAction, string>> = {
  ADD: '',
  REMOVE: 'removed',
  LIGHT: 'light',
  EXTRA: 'extra',
  DOUBLE: 'double',
  ON_SIDE: 'on the side',
  SUBSTITUTE: 'substituted',
};

function placement(portion: Portion, scope: Portion): string {
  if (scope !== 'WHOLE') return 'on this section';
  if (portion === 'LEFT') return 'on the left half';
  if (portion === 'RIGHT') return 'on the right half';
  return 'on the whole pizza';
}

/** What one topping tile shows for its current selection. Exported for tests. */
export function describeTopping(
  name: string,
  selection: ToppingSelection | undefined,
  isIncluded: boolean,
  scope: Portion,
): { selected: boolean; badge: string | undefined; detail: string | undefined; spoken: string } {
  if (selection === undefined) {
    return isIncluded
      ? { selected: true, badge: undefined, detail: 'Included', spoken: `${name}, included` }
      : { selected: false, badge: undefined, detail: undefined, spoken: name };
  }
  const parts: string[] = [];
  const action = ACTION_BADGE[selection.action];
  if (action !== undefined) parts.push(action);
  if (selection.portion === 'LEFT') parts.push('LEFT');
  if (selection.portion === 'RIGHT') parts.push('RIGHT');
  const spokenAction = ACTION_SPOKEN[selection.action];
  const spoken =
    selection.action === 'REMOVE'
      ? `${name}, removed`
      : `${name}, ${spokenAction === '' ? '' : `${spokenAction} `}${placement(selection.portion, scope)}`;
  return {
    selected: selection.action !== 'REMOVE',
    badge: parts.length > 0 ? parts.join(' ') : undefined,
    detail: isIncluded ? 'Included' : undefined,
    spoken,
  };
}

export function ToppingMatrix({
  view,
  itemId,
  sizeKey,
  scope,
  included,
  selections,
  onTap,
  onMore,
}: ToppingMatrixProps) {
  const groups = view.menu.modifierGroups
    .filter((g) => g.portionable && view.itemsById.get(itemId)?.modifierGroupIds.includes(g.id))
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return (
    <div className="pb-matrix">
      {groups.map((group) => (
        <div key={group.id}>
          <span className="pb-group-label">{group.name}</span>
          <TileGrid label={group.name} minTileWidth={168}>
            {modifiersIn(view, group, sizeKey).map((modifier) => (
              <ToppingTile
                key={modifier.id}
                modifier={modifier}
                sizeKey={sizeKey}
                scope={scope}
                isIncluded={included.has(modifier.id)}
                selection={selections.get(modifier.id)}
                onTap={onTap}
                onMore={onMore}
              />
            ))}
          </TileGrid>
        </div>
      ))}
    </div>
  );
}

export interface ToppingTileProps {
  modifier: MenuModifier;
  sizeKey: string;
  scope: Portion;
  isIncluded: boolean;
  selection: ToppingSelection | undefined;
  onTap: (modifierId: string) => void;
  onMore: (modifierId: string) => void;
  /**
   * The SP-1 grid (POS_LAYOUT.md): no "…" button beside the tile (it would not fit a
   * seven-column grid at touch size). A long press still opens the choices; in `extra`
   * mode a tap does ("More for Pepperoni").
   */
  compact?: boolean;
  extra?: boolean;
}

export function ToppingTile({
  modifier,
  sizeKey,
  scope,
  isIncluded,
  selection,
  onTap,
  onMore,
  compact = false,
  extra = false,
}: ToppingTileProps) {
  const longPress = useLongPress(() => {
    onMore(modifier.id);
  });
  const shown = describeTopping(modifier.name, selection, isIncluded, scope);
  const price = formatAddOn(addOnCents(modifier, sizeKey));
  // Q-80: sold out today. It cannot be added; one already on the pizza can still come off,
  // and a recipe topping is left off by the hub (the ticket says so).
  const soldOut = !modifier.available && selection?.action !== 'REMOVE';
  const detail = soldOut
    ? isIncluded
      ? 'Sold out: left off'
      : 'Sold out'
    : (shown.detail ?? (price === '' ? undefined : price));
  return (
    <div className="pb-topping" data-modifier-id={modifier.id} {...longPress.handlers}>
      <Tile
        icon={pictureFor(modifier.name, 'topping', modifier.id)}
        label={modifier.name}
        className={longWordClass(modifier.name)}
        detail={detail}
        badge={soldOut ? '86' : shown.badge}
        badgeLabel={soldOut ? 'sold out' : undefined}
        badgeTone={soldOut || selection?.action === 'REMOVE' ? 'danger' : 'accent'}
        selected={shown.selected && !(soldOut && selection === undefined)}
        disabled={soldOut && selection === undefined && !isIncluded}
        aria-label={
          extra
            ? `More for ${modifier.name}`
            : soldOut
              ? `${modifier.name}, sold out`
              : shown.spoken
        }
        onPress={() => {
          if (longPress.consume()) return;
          if (extra) onMore(modifier.id);
          else onTap(modifier.id);
        }}
      />
      {!compact && (
        <button
          type="button"
          disabled={soldOut}
          className="pb-more ui-target"
          aria-label={`More for ${modifier.name}`}
          onClick={() => {
            onMore(modifier.id);
          }}
        >
          <span aria-hidden="true">…</span>
        </button>
      )}
    </div>
  );
}
