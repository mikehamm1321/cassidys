import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  SECTION_PORTIONS,
  type CartLine,
  type MenuDocument,
  type MenuItem,
  type Portion,
  type QuoteResult,
  type SectionStyle,
} from '@cassidys/contracts';
import { Button, Tile, TileGrid } from '@cassidys/ui';
import { formatAddOn, formatCents } from './format';
import {
  addOnCents,
  buildMenuView,
  hasSize,
  itemName,
  itemOf,
  modifiersIn,
  recipeOf,
  variantFor,
  wholeGroupsFor,
  type MenuView,
} from './menu-view';
import {
  MAX_NOTE_LENGTH,
  MAX_QUANTITY,
  STYLE_LABELS,
  initialState,
  lineItemId,
  portionLabel,
  reduce,
  scopeItemId,
  scopeToppings,
  toCartLine,
  type BuilderAction,
  type BuilderState,
} from './state';
import { PricePanel } from './PricePanel';
import { ToppingMatrix } from './ToppingMatrix';
import { ToppingSheet } from './ToppingSheet';
import { useQuote } from './useQuote';
import './builder.css';

export interface PizzaBuilderProps {
  menu: MenuDocument;
  /** The pizza tapped on the item grid (kind PIZZA). For a specialty, it becomes the whole pizza or the first section. */
  item: MenuItem;
  /** Editing an existing line. */
  initial?: CartLine;
  initialQuantity?: number;
  /** Priced by the caller through the hub (POST /v1/orders/quote with a one-line cart); the builder only displays it. */
  quote: (line: CartLine) => Promise<QuoteResult>;
  allowIncompleteDelivery?: boolean;
  onDone: (line: CartLine) => void;
  onCancel: () => void;
}

/** Digits typed in a row within this window form one quantity ("1" then "2" = 12). */
const DIGIT_WINDOW_MS = 1000;

/**
 * Pizza builder (BLUEPRINT §13.2, M3-T08): size, crust/sauce/cheese, split
 * style, a pizza per section, the topping matrix with tap cycling and a
 * long-press sheet, quantity, note and the live hub price. Returns a
 * CartLine; never computes money.
 */
export function PizzaBuilder({
  menu,
  item,
  initial,
  initialQuantity = 1,
  quote,
  allowIncompleteDelivery = false,
  onDone,
  onCancel,
}: PizzaBuilderProps) {
  const view = useMemo(() => buildMenuView(menu, item), [menu, item]);
  const reducer = useCallback(
    (state: BuilderState, action: BuilderAction) => reduce(view, state, action),
    [view],
  );
  const [state, dispatch] = useReducer(reducer, initial, (line) => {
    const state = initialState(view, line);
    return line === undefined
      ? reduce(view, state, { type: 'quantity', quantity: initialQuantity })
      : state;
  });
  const line = useMemo(
    () => toCartLine(view, state, initial?.lineId),
    [view, state, initial?.lineId],
  );
  const priced = useQuote(line, quote);
  // With the hub away the pizza goes on the ticket unpriced and is priced on replay (M3-T13).
  const deferredDelivery = allowIncompleteDelivery && priced.deliveryIncomplete;
  const canDone =
    !priced.pending &&
    (deferredDelivery || (priced.errors.length === 0 && (priced.ok !== null || priced.hubAway)));

  const [sheetFor, setSheetFor] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const digits = useRef<{ value: string; at: number }>({ value: '', at: 0 });

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  const done = () => {
    if (canDone) onDone(line);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || sheetFor !== null) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const inText =
      event.target instanceof HTMLElement &&
      event.target.closest('input, textarea, select, [contenteditable="true"]') !== null;
    if (inText && event.key !== 'Escape') return;
    if (event.repeat) {
      if (event.key === 'Enter' || event.key === 'Escape' || /^[0-9]$/.test(event.key))
        event.preventDefault();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      done();
      return;
    }
    if (/^[0-9]$/.test(event.key)) {
      event.preventDefault();
      const now = event.timeStamp;
      const recent = now - digits.current.at < DIGIT_WINDOW_MS ? digits.current.value : '';
      const value = `${recent}${event.key}`.replace(/^0+(?=\d)/, '').slice(-2);
      digits.current = { value, at: now };
      dispatch({ type: 'quantity', quantity: Number(value) });
    }
  };

  const lineItem = itemOf(view, lineItemId(view, state));
  const variant = variantFor(lineItem, state.sizeKey);
  const split = state.style !== null;
  const scopeItem = scopeItemId(view, state);
  const scopeRecipe = recipeOf(view, scopeItem);
  const selections = scopeToppings(state);
  const canSplit = variant?.allowsSections !== false && view.menu.policies.sectionStyles.length > 0;
  const sheetModifier = sheetFor === null ? null : (view.modifiersById.get(sheetFor) ?? null);
  const sheetPortions: readonly Portion[] =
    state.scope === 'WHOLE' &&
    !split &&
    view.halvesAllowed &&
    sheetModifier?.allowsPortions === true
      ? ['WHOLE', 'LEFT', 'RIGHT']
      : [];
  const sizeLabel = view.sizes.find((s) => s.sizeKey === state.sizeKey)?.name ?? '';
  const title =
    state.style === null
      ? `${sizeLabel} ${lineItem.name}`
      : `${sizeLabel} pizza, ${STYLE_LABELS[state.style].toLowerCase()}`;

  return (
    <div
      ref={rootRef}
      className="pb ui-app"
      role="region"
      aria-label="Pizza builder"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header className="pb-head">
        <h2 className="pb-title">{title}</h2>
        <TileGrid label="Size" columns={view.sizes.length}>
          {view.sizes.map((size) => {
            const sizeVariant = variantFor(lineItem, size.sizeKey);
            return (
              <Tile
                key={size.sizeKey}
                label={size.name}
                detail={sizeVariant === undefined ? 'n/a' : formatCents(sizeVariant.priceCents)}
                selected={size.sizeKey === state.sizeKey}
                disabled={!split && !hasSize(lineItem, size.sizeKey)}
                onPress={() => {
                  dispatch({ type: 'size', sizeKey: size.sizeKey });
                }}
              />
            );
          })}
        </TileGrid>
      </header>

      <div className="pb-main">
        {state.notices.length > 0 && (
          <div className="pb-notices" role="status" aria-label="Notices">
            <ul>
              {state.notices.map((notice) => (
                <li key={notice}>{notice}</li>
              ))}
            </ul>
            <Button
              variant="ghost"
              onClick={() => {
                dispatch({ type: 'dismissNotices' });
              }}
            >
              OK
            </Button>
          </div>
        )}

        <WholeGroups view={view} state={state} lineItem={lineItem} dispatch={dispatch} />

        <div className="pb-row">
          {canSplit ? (
            <div>
              <span className="pb-group-label">Split</span>
              <TileGrid label="Split" columns={view.menu.policies.sectionStyles.length + 1}>
                <Tile
                  label="Whole"
                  selected={!split}
                  onPress={() => {
                    dispatch({ type: 'style', style: null });
                  }}
                />
                {view.menu.policies.sectionStyles.map((style: SectionStyle) => (
                  <Tile
                    key={style}
                    label={STYLE_LABELS[style]}
                    selected={state.style === style}
                    onPress={() => {
                      dispatch({ type: 'style', style });
                    }}
                  />
                ))}
              </TileGrid>
            </div>
          ) : (
            <p className="pb-group-label">{variant?.name ?? sizeLabel} pizzas are sold whole</p>
          )}
          {state.style !== null && (
            <div style={{ flex: '1 1 auto' }}>
              <span className="pb-group-label">Section</span>
              <TileGrid label="Section" columns={SECTION_PORTIONS[state.style].length + 1}>
                <Tile
                  label="Whole"
                  detail="Toppings on every section"
                  selected={state.scope === 'WHOLE'}
                  onPress={() => {
                    dispatch({ type: 'scope', scope: 'WHOLE' });
                  }}
                />
                {SECTION_PORTIONS[state.style].map((portion) => (
                  <Tile
                    key={portion}
                    label={portionLabel(portion)}
                    detail={itemName(view, state.parts.get(portion)?.itemId ?? view.baseItem.id)}
                    selected={state.scope === portion}
                    onPress={() => {
                      dispatch({ type: 'scope', scope: portion });
                    }}
                  />
                ))}
              </TileGrid>
            </div>
          )}
        </div>

        {(state.scope !== 'WHOLE' || !split) && (
          <div>
            <span className="pb-group-label">
              {split ? `${portionLabel(state.scope)} is` : 'Pizza'}
            </span>
            <TileGrid label="Pizza" minTileWidth={150}>
              {[view.baseItem, ...view.specialties.filter((s) => s.id !== view.baseItem.id)]
                .filter((candidate) => hasSize(candidate, state.sizeKey))
                .map((candidate) => (
                  <Tile
                    key={candidate.id}
                    label={candidate.name}
                    detail={formatCents(variantFor(candidate, state.sizeKey)?.priceCents ?? 0)}
                    selected={scopeItem === candidate.id}
                    onPress={() => {
                      dispatch({ type: 'pizza', itemId: candidate.id });
                    }}
                  />
                ))}
            </TileGrid>
          </div>
        )}

        <ToppingMatrix
          view={view}
          itemId={scopeItem}
          sizeKey={state.sizeKey}
          scope={state.scope}
          included={scopeRecipe}
          selections={selections}
          onTap={(modifierId) => {
            dispatch({ type: 'tap', modifierId });
          }}
          onMore={(modifierId) => {
            setSheetFor(modifierId);
          }}
        />
      </div>

      <aside className="pb-side">
        <PricePanel quote={priced} quantity={state.quantity} />
        {deferredDelivery && !priced.pending && (
          <p role="status">
            Done adds this pizza to the draft without a price. Delivery must be resolved before
            sending the order.
          </p>
        )}
        <div className="pb-qty" role="group" aria-label="Quantity">
          <Button
            aria-label="Fewer"
            disabled={state.quantity <= 1}
            onClick={() => {
              dispatch({ type: 'quantity', quantity: state.quantity - 1 });
            }}
          >
            −
          </Button>
          <output aria-label="Quantity">{state.quantity}</output>
          <Button
            aria-label="More"
            disabled={state.quantity >= MAX_QUANTITY}
            onClick={() => {
              dispatch({ type: 'quantity', quantity: state.quantity + 1 });
            }}
          >
            +
          </Button>
        </div>
        <label className="pb-note">
          Note
          <textarea
            value={state.note}
            maxLength={MAX_NOTE_LENGTH}
            rows={2}
            placeholder="Well done, cut in squares…"
            onChange={(event) => {
              dispatch({ type: 'note', note: event.target.value });
            }}
          />
        </label>
        <div className="pb-actions">
          <Button shortcut="Esc" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" shortcut="Enter" disabled={!canDone} onClick={done}>
            Done
          </Button>
        </div>
      </aside>

      <ToppingSheet
        modifier={sheetModifier}
        selection={sheetFor === null ? undefined : selections.get(sheetFor)}
        isIncluded={sheetFor !== null && scopeRecipe.has(sheetFor)}
        portions={sheetPortions}
        onSet={(action, portion) => {
          if (sheetFor === null) return;
          dispatch(
            portion === undefined
              ? { type: 'set', modifierId: sheetFor, action }
              : { type: 'set', modifierId: sheetFor, action, portion },
          );
        }}
        onClose={() => {
          setSheetFor(null);
        }}
      />
    </div>
  );
}

interface WholeGroupsProps {
  view: MenuView;
  state: BuilderState;
  lineItem: MenuItem;
  dispatch: (action: BuilderAction) => void;
}

/** Crust, sauce, cheese: whole-pizza single/multi-select groups with their add-on for the size. */
function WholeGroups({ view, state, lineItem, dispatch }: WholeGroupsProps) {
  const recipe = state.style === null ? recipeOf(view, lineItem.id) : new Set<string>();
  return (
    <div className="pb-row">
      {wholeGroupsFor(view, lineItem.id).map((group) => {
        const chosen = state.options.get(group.id) ?? [];
        return (
          <div key={group.id}>
            <span className="pb-group-label">{group.name}</span>
            <TileGrid label={group.name} minTileWidth={120}>
              {modifiersIn(view, group, state.sizeKey).map((modifier) => {
                const included = recipe.has(modifier.id);
                const price = formatAddOn(addOnCents(modifier, state.sizeKey));
                return (
                  <Tile
                    key={modifier.id}
                    label={modifier.name}
                    detail={included ? 'Included' : price === '' ? undefined : price}
                    selected={included || chosen.includes(modifier.id)}
                    onPress={() => {
                      // A recipe option (Italian Delight's creamy sauce) stays as it is; the
                      // line never repeats it, and taking it off is not offered here.
                      if (included) return;
                      dispatch({ type: 'option', groupId: group.id, modifierId: modifier.id });
                    }}
                  />
                );
              })}
            </TileGrid>
          </div>
        );
      })}
    </div>
  );
}
