import { useEffect, useRef } from 'react';
import type { CartLine, MenuItem } from '@cassidys/contracts';
import { Button, Sheet, Tile, TileGrid } from '@cassidys/ui';
import { MAX_NOTE_LENGTH } from '../builder/state';
import { NotePresets } from './NotePresets';
import { money, type MenuView } from './menuView';
import { useItemOptions } from './useItemOptions';

export interface OptionsSheetProps {
  view: MenuView;
  item: MenuItem;
  quantity?: number;
  /** A ticket line tapped for a change: everything starts as the line has it. */
  initial?: CartLine | undefined;
  onAdd: (line: CartLine) => void;
  /** Editing a line: Remove takes it off (the caller asks the hub). */
  onRemove?: (() => void) | undefined;
  onClose: () => void;
  /**
   * SP-1 (POS_LAYOUT.md): in the work area under the item tiles, beside the ticket,
   * instead of a sheet over it.
   */
  inline?: boolean;
}

/**
 * Size and option picker for non-pizza items (wings style, dressing, drink
 * flavour, sandwich side). Pizzas go to the pizza builder instead. Defaults
 * start selected; required groups must have a choice before Add enables. A group the
 * menu asks only after another choice (the salad's dressing) shows only then.
 */
export function OptionsSheet({
  view,
  item,
  quantity: initialQuantity = 1,
  initial,
  onAdd,
  onRemove,
  onClose,
  inline = false,
}: OptionsSheetProps) {
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    // Keep the item row in view (SP-1): focus for the keys without scrolling.
    if (inline) panelRef.current?.focus({ preventScroll: true });
  }, [inline, item.id]);
  const {
    variants,
    variant,
    setVariant,
    active,
    chosen,
    toggle,
    missing,
    choicesOf,
    note,
    setNote,
    line,
  } = useItemOptions(view, item, initial);
  const quantity = initial?.quantity ?? initialQuantity;
  const add = () => {
    onAdd(line(quantity));
  };

  const actions = (
    <>
      <Button variant="secondary" size="lg" onClick={onClose}>
        Cancel
      </Button>
      {onRemove !== undefined && (
        <Button variant="danger" size="lg" onClick={onRemove}>
          Remove
        </Button>
      )}
      <Button
        size="lg"
        variant={inline ? 'primary' : undefined}
        disabled={missing.length > 0}
        onClick={add}
      >
        {initial === undefined ? `Add ${money(variant.priceCents)}` : 'Save'}
      </Button>
    </>
  );
  const content = (
    <>
      {!inline && <p>Quantity: {quantity}</p>}
      {variants.length > 1 && (
        <section className="pos-option-group">
          <h3>Size</h3>
          <TileGrid label="Size">
            {variants.map((v) => (
              <Tile
                key={v.id}
                label={v.name}
                detail={v.available === false ? 'Sold out' : money(v.priceCents)}
                badge={v.available === false ? '86' : undefined}
                badgeTone="danger"
                badgeLabel={v.available === false ? 'sold out' : undefined}
                disabled={v.available === false && v.id !== variant.id}
                selected={v.id === variant.id}
                onPress={() => {
                  setVariant(v);
                }}
              />
            ))}
          </TileGrid>
        </section>
      )}
      {active.map((group) => (
        <section className="pos-option-group" key={group.id}>
          <h3>
            {group.name}
            {group.minSelect > 0 && <span className="pos-muted"> · required</span>}
            {group.maxSelect !== null && group.maxSelect > 1 && (
              <span className="pos-muted"> · up to {group.maxSelect}</span>
            )}
          </h3>
          <TileGrid label={group.name}>
            {choicesOf(group).map((m) => {
              const cents = view.modifierPrice(m, variant.sizeKey);
              return (
                <Tile
                  key={m.id}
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
            })}
          </TileGrid>
        </section>
      ))}
      {/* The same rule as the pizza builder's note: up to 200 characters, trimmed. */}
      <NotePresets note={note} onChange={setNote} />
      <label className="pos-field">
        <span>Note for this item</span>
        <textarea
          rows={2}
          maxLength={MAX_NOTE_LENGTH}
          value={note}
          onChange={(event) => {
            setNote(event.target.value);
          }}
        />
      </label>
      {missing.length > 0 && (
        <p className="pos-muted" role="status">
          Choose {missing.map((g) => g.name.toLowerCase()).join(' and ')} to add this.
        </p>
      )}
    </>
  );

  if (inline)
    return (
      <section
        ref={panelRef}
        className="pos-options-inline"
        aria-label={item.name}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'Enter' && event.target === event.currentTarget) {
            event.preventDefault();
            if (missing.length === 0) add();
          }
        }}
      >
        <h2 className="pos-options-title">{item.name}</h2>
        <div className="pos-options-body">{content}</div>
        <div className="pos-options-bar">{actions}</div>
      </section>
    );
  return (
    <Sheet open onClose={onClose} title={item.name} side="right" actions={actions}>
      {content}
    </Sheet>
  );
}
