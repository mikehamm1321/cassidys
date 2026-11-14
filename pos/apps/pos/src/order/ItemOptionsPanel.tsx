import { pictureFor } from '../icons/FoodPictures';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CartLine, MenuItem } from '@cassidys/contracts';
import { Button, PagedGrid, Tile } from '@cassidys/ui';
import { money, type MenuView } from './menuView';
import { useItemOptions } from './useItemOptions';
import '../builder/builder.css';

export interface ItemOptionsPanelProps {
  view: MenuView;
  item: MenuItem;
  /** The quantity set before the item was tapped. */
  quantity?: number;
  onAdd: (line: CartLine) => void;
  onClose: () => void;
}

const MAX_QUANTITY = 99;

/**
 * SP-1 choices for a non-pizza item (owner photos, 2026-11-09): every choice in one paged
 * grid under the items, as the pizza's ingredients, and the item's buttons in the action
 * corner. A forced choice comes first and alone (SP-1's "forced modifier group": Bacon /
 * No Bacon, Chips / Side salad); the rest of the grid returns once it is answered.
 */
export function ItemOptionsPanel({
  view,
  item,
  quantity: initialQuantity = 1,
  onAdd,
  onClose,
}: ItemOptionsPanelProps) {
  const { variants, variant, setVariant, groups, chosen, toggle, missing, choicesOf, line } =
    useItemOptions(view, item);
  const [quantity, setQuantity] = useState(initialQuantity);
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [item.id]);

  const forced = missing[0];
  const choiceTiles = (onlyGroupId?: string): ReactNode[] =>
    groups
      .filter((g) => onlyGroupId === undefined || g.id === onlyGroupId)
      .flatMap((group) =>
        choicesOf(group).map((m) => {
          const cents = view.modifierPrice(m, variant.sizeKey);
          return (
            <Tile
              key={`${group.id}:${m.id}`}
              icon={pictureFor(m.name, 'option', m.id)}
              label={m.name}
              detail={cents > 0 ? `+${money(cents)}` : undefined}
              selected={chosen[group.id]?.includes(m.id) ?? false}
              disabled={!m.available}
              badge={m.available ? undefined : '86'}
              badgeTone="danger"
              badgeLabel="sold out"
              onPress={() => {
                toggle(group, m.id);
              }}
            />
          );
        }),
      );
  const cells: ReactNode[] =
    forced !== undefined
      ? choiceTiles(forced.id)
      : [
          ...(variants.length > 1
            ? variants.map((v) => (
                <Tile
                  key={`size:${v.id}`}
                  label={v.name}
                  detail={money(v.priceCents)}
                  selected={v.id === variant.id}
                  onPress={() => {
                    setVariant(v);
                  }}
                />
              ))
            : []),
          ...choiceTiles(),
        ];
  const limits = (min: number, max: number | null) =>
    max === 1
      ? 'pick one'
      : max === null
        ? `pick at least ${String(min)}`
        : `pick up to ${String(max)}`;
  const title =
    forced !== undefined
      ? `Forced choice: ${forced.name}, ${limits(forced.minSelect, forced.maxSelect)}`
      : 'Choices';
  const add = () => {
    if (missing.length === 0) onAdd(line(quantity));
  };

  return (
    <section
      ref={panelRef}
      className="pos-sp1-options"
      aria-label={item.name}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        } else if (event.key === 'Enter' && event.target === event.currentTarget) {
          event.preventDefault();
          add();
        }
      }}
    >
      <header className="pb-head">
        <h2 className="pb-title">
          {item.name}
          {quantity > 1 && <span className="pb-title-qty"> × {quantity}</span>}
          <span className="pos-sp1-options-price"> {money(variant.priceCents)}</span>
        </h2>
      </header>
      <section
        className={`pb-band-wrap pb-band-grow${forced === undefined ? '' : ' pos-forced'}`}
        aria-label={forced === undefined ? 'Choices' : `Forced choice: ${forced.name}`}
      >
        <h3 className="pb-band-title">{title}</h3>
        <PagedGrid
          label="Choices"
          columns={7}
          rows={3}
          resetKey={`${item.id}|${variant.id}|${forced?.id ?? ''}`}
          className="pb-band pb-band-ingredients"
        >
          {cells}
        </PagedGrid>
      </section>
      <div className="pb-corner pos-item-corner" role="group" aria-label="Item actions">
        <Button shortcut="Esc" onClick={onClose}>
          Cancel
        </Button>
        <Button
          aria-label="Fewer"
          disabled={quantity <= 1}
          onClick={() => {
            setQuantity((q) => Math.max(1, q - 1));
          }}
        >
          −
        </Button>
        <Button
          aria-label={`One more (now ${String(quantity)})`}
          disabled={quantity >= MAX_QUANTITY}
          onClick={() => {
            setQuantity((q) => Math.min(MAX_QUANTITY, q + 1));
          }}
        >
          +
        </Button>
        <Button variant="primary" shortcut="Enter" disabled={missing.length > 0} onClick={add}>
          Next
        </Button>
      </div>
    </section>
  );
}
