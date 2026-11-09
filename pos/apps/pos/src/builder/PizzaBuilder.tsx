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
  type MenuModifier,
  type Portion,
  type PricedLine,
  type QuoteResult,
  type SectionStyle,
} from '@cassidys/contracts';
import { Button, Tile, TileGrid } from '@cassidys/ui';
import { formatAddOn, formatCents } from './format';
import {
  addOnCents,
  buildMenuView,
  crustChoiceFor,
  crustWord,
  hasSize,
  itemName,
  itemOf,
  modifiersIn,
  offeredInSize,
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
import { PizzaSizeIcon } from '../icons/MenuIcons';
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
  /**
   * On the order screen beside the ticket, laid out as SP-1 (POS_LAYOUT.md): the size
   * row with pan versions, then specialties, then toppings, with a bottom action bar.
   */
  embedded?: boolean;
  /** SP-1: a new pizza shows only the sizes; specialties and toppings follow the size. */
  chooseSizeFirst?: boolean;
  /** The pizza as built so far, for the ticket; null before a size and when closed. */
  onPreview?: ((preview: PizzaPreview | null) => void) | undefined;
}

/** The line being built, as the ticket shows it while the builder is open. */
export interface PizzaPreview {
  line: CartLine;
  /** The hub's pricing of exactly this line, when it has answered. */
  priced: PricedLine | undefined;
  pending: boolean;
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
  embedded = false,
  chooseSizeFirst = false,
  onPreview,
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
  // SP-1: a new pizza starts with the sizes only; editing a line starts complete.
  const [sizeChosen, setSizeChosen] = useState(!chooseSizeFirst || initial !== undefined);
  const [noteOpen, setNoteOpen] = useState(false);
  const previewRef = useRef(onPreview);
  previewRef.current = onPreview;
  const pricedLine = priced.ok?.lines[0];
  useEffect(() => {
    previewRef.current?.(sizeChosen ? { line, priced: pricedLine, pending: priced.pending } : null);
  }, [sizeChosen, line, pricedLine, priced.pending]);
  useEffect(
    () => () => {
      previewRef.current?.(null);
    },
    [],
  );
  // With the hub away the pizza goes on the ticket unpriced and is priced on replay (M3-T13).
  const deferredDelivery = allowIncompleteDelivery && priced.deliveryIncomplete;
  const canDone =
    sizeChosen &&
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

  if (embedded) {
    const crust = crustChoiceFor(view, lineItem.id);
    const chosenCrust =
      crust === undefined
        ? undefined
        : (state.options.get(crust.group.id)?.[0] ?? crust.crusts[0]?.id);
    const panWord =
      crust !== undefined && chosenCrust !== crust.crusts[0]?.id
        ? crust.crusts.find((c) => c.id === chosenCrust)
        : undefined;
    const embeddedTitle = sizeChosen
      ? state.style === null
        ? `${sizeLabel}${panWord === undefined ? '' : ` ${crustWord(panWord)}`} ${lineItem.name}`
        : title
      : 'Pizza';
    // As SP-1: the largest size first, each size once per crust (Large, Large Pan).
    const sizesLargestFirst = [...view.sizes].reverse();
    const rows: (MenuModifier | undefined)[] = crust === undefined ? [undefined] : crust.crusts;
    const chooseSize = (sizeKey: string, crustId: string | undefined) => {
      dispatch({ type: 'size', sizeKey });
      if (crust !== undefined && crustId !== undefined && crustId !== chosenCrust)
        dispatch({ type: 'option', groupId: crust.group.id, modifierId: crustId });
      setSizeChosen(true);
    };
    return (
      <div
        ref={rootRef}
        className="pb pb-embedded"
        role="region"
        aria-label="Pizza builder"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <header className="pb-head">
          <h2 className="pb-title">{embeddedTitle}</h2>
          {sizeChosen && priced.errors.length > 0 && (
            <p className="pb-problem" role="alert">
              {priced.errors[0]}
            </p>
          )}
        </header>
        <TileGrid label="Size" columns={sizesLargestFirst.length} className="pb-sizes">
          {rows.flatMap((rowCrust) =>
            sizesLargestFirst.map((size, index) => {
              const sizeVariant = variantFor(lineItem, size.sizeKey);
              const isDefault = rowCrust === undefined || rowCrust.id === crust?.crusts[0]?.id;
              const offered =
                (split || hasSize(lineItem, size.sizeKey)) &&
                (rowCrust === undefined || offeredInSize(rowCrust, size.sizeKey));
              const add =
                rowCrust === undefined ? '' : formatAddOn(addOnCents(rowCrust, size.sizeKey));
              return (
                <Tile
                  key={`${rowCrust?.id ?? 'size'}:${size.sizeKey}`}
                  icon={
                    <PizzaSizeIcon
                      rank={sizesLargestFirst.length - 1 - index}
                      of={sizesLargestFirst.length}
                      pan={!isDefault}
                    />
                  }
                  label={isDefault ? size.name : `${size.name} ${crustWord(rowCrust)}`}
                  detail={
                    isDefault
                      ? sizeVariant === undefined
                        ? 'n/a'
                        : formatCents(sizeVariant.priceCents)
                      : add === ''
                        ? undefined
                        : add
                  }
                  selected={
                    sizeChosen &&
                    size.sizeKey === state.sizeKey &&
                    (rowCrust === undefined || rowCrust.id === chosenCrust)
                  }
                  disabled={!offered}
                  onPress={() => {
                    chooseSize(size.sizeKey, rowCrust?.id);
                  }}
                />
              );
            }),
          )}
        </TileGrid>

        <div className="pb-body">
          {!sizeChosen ? (
            <p className="pb-hint">Choose a size. Specialties and toppings come next.</p>
          ) : (
            <div className="pb-reveal">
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

              {canSplit && (
                <div className="pb-step pb-split">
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
                  {state.style !== null && (
                    <TileGrid label="Section" columns={SECTION_PORTIONS[state.style].length + 1}>
                      <Tile
                        label="Whole"
                        detail="Every section"
                        selected={state.scope === 'WHOLE'}
                        onPress={() => {
                          dispatch({ type: 'scope', scope: 'WHOLE' });
                        }}
                      />
                      {SECTION_PORTIONS[state.style].map((portion) => (
                        <Tile
                          key={portion}
                          label={portionLabel(portion)}
                          detail={itemName(
                            view,
                            state.parts.get(portion)?.itemId ?? view.baseItem.id,
                          )}
                          selected={state.scope === portion}
                          onPress={() => {
                            dispatch({ type: 'scope', scope: portion });
                          }}
                        />
                      ))}
                    </TileGrid>
                  )}
                </div>
              )}

              {(state.scope !== 'WHOLE' || !split) && (
                <section className="pb-step" aria-label="Specialties">
                  <h3 className="pb-step-title">
                    {split ? `${portionLabel(state.scope)} is` : 'Specialties'}
                  </h3>
                  <TileGrid label="Specialties" minTileWidth={118}>
                    {[view.baseItem, ...view.specialties.filter((s) => s.id !== view.baseItem.id)]
                      .filter((candidate) => hasSize(candidate, state.sizeKey))
                      .map((candidate) => (
                        <Tile
                          key={candidate.id}
                          label={candidate.name}
                          detail={formatCents(
                            variantFor(candidate, state.sizeKey)?.priceCents ?? 0,
                          )}
                          selected={scopeItem === candidate.id}
                          onPress={() => {
                            dispatch({ type: 'pizza', itemId: candidate.id });
                          }}
                        />
                      ))}
                  </TileGrid>
                </section>
              )}

              <section className="pb-step" aria-label="Toppings">
                <h3 className="pb-step-title">Toppings</h3>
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
              </section>

              <WholeGroups
                view={view}
                state={state}
                lineItem={lineItem}
                dispatch={dispatch}
                {...(crust === undefined ? {} : { exclude: crust.group.id })}
              />
            </div>
          )}
        </div>

        {noteOpen && (
          <label className="pb-note pb-note-open">
            Note for this pizza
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
        )}
        <footer className="pb-bar">
          <Button shortcut="Esc" onClick={onCancel}>
            Cancel
          </Button>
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
          <Button
            variant="secondary"
            aria-expanded={noteOpen}
            onClick={() => {
              setNoteOpen((open) => !open);
            }}
          >
            {state.note === '' ? 'Note' : 'Edit note'}
          </Button>
          <Button
            variant="primary"
            shortcut="Enter"
            disabled={!canDone}
            onClick={done}
            className="pb-done"
          >
            Done
          </Button>
        </footer>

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
  /** A group shown elsewhere (the crust, in the size row). */
  exclude?: string;
}

/** Crust, sauce, cheese: whole-pizza single/multi-select groups with their add-on for the size. */
function WholeGroups({ view, state, lineItem, dispatch, exclude }: WholeGroupsProps) {
  const recipe = state.style === null ? recipeOf(view, lineItem.id) : new Set<string>();
  return (
    <div className="pb-row">
      {wholeGroupsFor(view, lineItem.id)
        .filter((group) => group.id !== exclude)
        .map((group) => {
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
