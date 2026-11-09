import { useEffect, useMemo, useRef, useState } from 'react';
import type { CartLine, MenuItem, MenuModifierGroup, MenuVariant } from '@cassidys/contracts';
import { Button, Sheet, Tile, TileGrid } from '@cassidys/ui';
import { newLineId } from './lineId';
import { money, type MenuView } from './menuView';

export interface OptionsSheetProps {
  view: MenuView;
  item: MenuItem;
  quantity?: number;
  onAdd: (line: CartLine) => void;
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
 * start selected; required groups must have a choice before Add enables.
 */
export function OptionsSheet({
  view,
  item,
  quantity = 1,
  onAdd,
  onClose,
  inline = false,
}: OptionsSheetProps) {
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    // Keep the item row in view (SP-1): focus for the keys without scrolling.
    if (inline) panelRef.current?.focus({ preventScroll: true });
  }, [inline, item.id]);
  const variants = [...item.variants].sort((a, b) => a.sortOrder - b.sortOrder);
  const [variant, setVariant] = useState<MenuVariant>(() => {
    const first = variants[0];
    if (first === undefined) throw new Error(`${item.name} has no sizes`);
    return first;
  });
  const groups = useMemo(() => view.groups(item), [view, item]);
  const [chosen, setChosen] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(groups.map((g) => [g.id, [...g.defaultModifierIds]])),
  );

  const toggle = (group: MenuModifierGroup, modifierId: string) => {
    setChosen((prev) => {
      const current = prev[group.id] ?? [];
      const single = group.maxSelect === 1;
      if (current.includes(modifierId)) {
        return { ...prev, [group.id]: current.filter((id) => id !== modifierId) };
      }
      if (single) return { ...prev, [group.id]: [modifierId] };
      if (group.maxSelect !== null && current.length >= group.maxSelect) return prev;
      return { ...prev, [group.id]: [...current, modifierId] };
    });
  };

  const missing = groups.filter((g) => (chosen[g.id]?.length ?? 0) < g.minSelect);
  const add = () => {
    const modifiers = groups.flatMap((g) =>
      (chosen[g.id] ?? [])
        // Defaults the hub applies on its own are not sent, so the ticket stays tidy.
        .filter(
          (id) =>
            !(
              g.defaultModifierIds.includes(id) &&
              (chosen[g.id]?.length ?? 0) === g.defaultModifierIds.length &&
              g.defaultModifierIds.every((d) => chosen[g.id]?.includes(d))
            ),
        )
        .map((modifierId) => ({
          modifierId,
          action: 'ADD' as const,
          portion: 'WHOLE' as const,
          quantity: 1,
        })),
    );
    onAdd({
      lineId: newLineId(),
      itemId: item.id,
      variantId: variant.id,
      quantity,
      modifiers,
    });
  };

  const actions = (
    <>
      <Button variant="secondary" size="lg" onClick={onClose}>
        Cancel
      </Button>
      <Button
        size="lg"
        variant={inline ? 'primary' : undefined}
        disabled={missing.length > 0}
        onClick={add}
      >
        Add {money(variant.priceCents)}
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
                detail={money(v.priceCents)}
                selected={v.id === variant.id}
                onPress={() => {
                  setVariant(v);
                }}
              />
            ))}
          </TileGrid>
        </section>
      )}
      {groups.map((group) => (
        <section className="pos-option-group" key={group.id}>
          <h3>
            {group.name}
            {group.minSelect > 0 && <span className="pos-muted"> · required</span>}
            {group.maxSelect !== null && group.maxSelect > 1 && (
              <span className="pos-muted"> · up to {group.maxSelect}</span>
            )}
          </h3>
          <TileGrid label={group.name}>
            {group.modifierIds
              .map((id) => view.modifier(id))
              .filter((m): m is NonNullable<typeof m> => m?.active === true)
              .filter((m) => m.sizeKeys === undefined || m.sizeKeys.includes(variant.sizeKey))
              .map((m) => {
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
