import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  SECTION_PORTIONS,
  type CartLine,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
  type MenuModifierGroup,
  type Portion,
  type PricedLine,
  type QuoteResult,
  type SectionStyle,
} from '@cassidys/contracts';
import { Button, PagedGrid, Tile, TileGrid } from '@cassidys/ui';
import { formatAddOn, formatCents } from './format';
import {
  addOnCents,
  buildMenuView,
  crustChoiceFor,
  crustWord,
  hasSize,
  sizeSoldOut,
  itemName,
  itemOf,
  modifiersIn,
  offeredInSize,
  recipeOf,
  sectionOwnGroupsFor,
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
import { ToppingMatrix, ToppingTile } from './ToppingMatrix';
import { ToppingSheet } from './ToppingSheet';
import { useQuote } from './useQuote';
import { pictureFor } from '../icons/FoodPictures';
import { NotePresets } from '../order/NotePresets';
import './builder.css';
import { longWordClass } from './longWord';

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
   * Editing a line on the ticket: a Remove button takes the line off (wave 17). The caller
   * closes the builder and asks the hub, as the line sheet's Remove does.
   */
  onRemove?: (() => void) | undefined;
  /**
   * On the order screen beside the ticket, laid out as SP-1 (POS_LAYOUT.md): the size
   * row with pan versions, then specialties, then toppings, with a bottom action bar.
   */
  embedded?: boolean;
  /** SP-1: a new pizza shows only the sizes; specialties and toppings follow the size. */
  chooseSizeFirst?: boolean;
  /** The pizza as built so far, for the ticket; null before a size and when closed. */
  onPreview?: ((preview: PizzaPreview | null) => void) | undefined;
  /**
   * Set to this builder's own Next while it is open: adds the pizza when Next could and
   * says whether it did (SP-1: another menu tab finishes the pizza). Null once closed.
   */
  finishRef?: RefObject<(() => boolean) | null> | undefined;
  /**
   * A combo's pizza (wave 21, the lunch special's Personal one-topping pizza): only these
   * sizes, build-your-own only (no specialty tiles) and no split. The hub still checks it.
   */
  lockedTo?: PizzaLock | undefined;
}

/** What a locked builder offers: the sizes a combo slot takes; never a specialty or a split. */
export interface PizzaLock {
  sizeKeys: readonly string[];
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
  onRemove,
  embedded = false,
  chooseSizeFirst = false,
  onPreview,
  finishRef,
  lockedTo,
}: PizzaBuilderProps) {
  const view = useMemo(() => {
    const built = buildMenuView(menu, item);
    if (lockedTo === undefined) return built;
    // Locked: the build-your-own pizza in the slot's sizes, and no specialty to pick.
    return {
      ...built,
      specialties: [],
      sizes: built.sizes.filter((size) => lockedTo.sizeKeys.includes(size.sizeKey)),
    };
  }, [menu, item, lockedTo]);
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
  /** SP-1 corner modes (owner photos 2026-11-09): take toppings off, choose light/extra, split. */
  const [mode, setMode] = useState<'normal' | 'minus' | 'extra' | 'split'>('normal');
  const previewRef = useRef(onPreview);
  previewRef.current = onPreview;
  // The ticket shows the pizza as built; a price from before a refusal (a forced choice
  // not answered yet) would name the old pizza, so it shows unpriced until it is fixed.
  const pricedLine = priced.errors.length > 0 ? undefined : priced.ok?.lines[0];
  // With the hub away the pizza goes on the ticket unpriced and is priced on replay (M3-T13).
  const deferredDelivery = allowIncompleteDelivery && priced.deliveryIncomplete;
  const canDone =
    sizeChosen &&
    !priced.pending &&
    (deferredDelivery || (priced.errors.length === 0 && (priced.ok !== null || priced.hubAway)));
  useEffect(() => {
    previewRef.current?.(sizeChosen ? { line, priced: pricedLine, pending: priced.pending } : null);
  }, [sizeChosen, line, pricedLine, priced.pending]);
  useEffect(
    () => () => {
      previewRef.current?.(null);
    },
    [],
  );

  const [sheetFor, setSheetFor] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const digits = useRef<{ value: string; at: number }>({ value: '', at: 0 });

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  const done = () => {
    if (canDone) onDone(line);
  };
  // Current from the same commit that enables Next: a layout effect, not a passive one.
  useLayoutEffect(() => {
    if (finishRef === undefined) return;
    finishRef.current = () => {
      if (!canDone) return false;
      onDone(line);
      return true;
    };
    return () => {
      finishRef.current = null;
    };
  });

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
  const selections = scopeToppings(view, state);
  const canSplit =
    lockedTo === undefined &&
    variant?.allowsSections !== false &&
    view.menu.policies.sectionStyles.length > 0;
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
    // As SP-1 (owner photos, 2026-11-09): one row of sizes, largest first, each size
    // followed by its pan version (Ex Large, Ex Large Pan, Large, Large Pan, ...); the
    // rest behind the arrow. Never a scrolling list.
    const sizesLargestFirst = [...view.sizes].reverse();
    const crustRows: (MenuModifier | undefined)[] =
      crust === undefined ? [undefined] : crust.crusts;
    const chooseSize = (sizeKey: string, crustId: string | undefined) => {
      dispatch({ type: 'size', sizeKey });
      if (crust !== undefined && crustId !== undefined && crustId !== chosenCrust)
        dispatch({ type: 'option', groupId: crust.group.id, modifierId: crustId });
      setSizeChosen(true);
    };
    const sizeTiles = sizesLargestFirst.flatMap((size, index) =>
      crustRows.map((rowCrust) => {
        const sizeVariant = variantFor(lineItem, size.sizeKey);
        const isDefault = rowCrust === undefined || rowCrust.id === crust?.crusts[0]?.id;
        // Q-80: a size sold out today shows, labelled, but cannot be chosen.
        const soldOut = sizeSoldOut(split ? view.baseItem : lineItem, size.sizeKey);
        const offered =
          (split || hasSize(lineItem, size.sizeKey)) &&
          !soldOut &&
          (rowCrust === undefined || offeredInSize(rowCrust, size.sizeKey));
        const add = rowCrust === undefined ? '' : formatAddOn(addOnCents(rowCrust, size.sizeKey));
        return (
          <Tile
            key={`${rowCrust?.id ?? 'size'}:${size.sizeKey}`}
            icon={
              // One pizza drawn to scale: the biggest size fills the picture, the smallest
              // is a little over half of it; the pan version shows its pan.
              <span
                className="pos-size-pic"
                style={{
                  transform: `scale(${String(
                    1 - (index / Math.max(1, sizesLargestFirst.length - 1)) * 0.34,
                  )})`,
                }}
              >
                {pictureFor(isDefault ? size.name : `${size.name} pan`, 'size')}
              </span>
            }
            label={isDefault ? size.name : `${size.name} ${crustWord(rowCrust)}`}
            badge={soldOut ? '86' : undefined}
            badgeTone={soldOut ? 'danger' : undefined}
            badgeLabel={soldOut ? 'sold out' : undefined}
            detail={
              soldOut
                ? 'Sold out'
                : isDefault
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
    );

    // Specialties, and when the pizza is split, which section they go on first (SP-1's
    // 1st half / 2nd half). The Split button turns this row into the split choice.
    const specialtyCells: ReactNode[] = [];
    if (mode === 'split') {
      specialtyCells.push(
        <Tile
          key="style:whole"
          label="Whole"
          selected={!split}
          onPress={() => {
            dispatch({ type: 'style', style: null });
            setMode('normal');
          }}
        />,
        ...view.menu.policies.sectionStyles.map((style: SectionStyle) => (
          <Tile
            key={`style:${style}`}
            label={STYLE_LABELS[style]}
            selected={state.style === style}
            onPress={() => {
              dispatch({ type: 'style', style });
              const first = SECTION_PORTIONS[style][0];
              if (first !== undefined) dispatch({ type: 'scope', scope: first });
              setMode('normal');
            }}
          />
        )),
      );
    } else {
      if (state.style !== null)
        specialtyCells.push(
          <Tile
            key="scope:WHOLE"
            label="Whole pizza"
            detail="Every section"
            selected={state.scope === 'WHOLE'}
            onPress={() => {
              dispatch({ type: 'scope', scope: 'WHOLE' });
            }}
          />,
          ...SECTION_PORTIONS[state.style].map((portion) => (
            <Tile
              key={`scope:${portion}`}
              label={portionLabel(portion)}
              detail={itemName(view, state.parts.get(portion)?.itemId ?? view.baseItem.id)}
              selected={state.scope === portion}
              onPress={() => {
                dispatch({ type: 'scope', scope: portion });
              }}
            />
          )),
        );
      if (state.scope !== 'WHOLE' || !split)
        specialtyCells.push(
          ...[view.baseItem, ...view.specialties.filter((s) => s.id !== view.baseItem.id)]
            .filter((candidate) => hasSize(candidate, state.sizeKey))
            .map((candidate) => (
              <Tile
                key={candidate.id}
                icon={pictureFor(candidate.name, 'specialty', candidate.id)}
                label={candidate.name}
                className={longWordClass(candidate.name)}
                detail={
                  sizeSoldOut(candidate, state.sizeKey)
                    ? 'Sold out in this size'
                    : formatCents(variantFor(candidate, state.sizeKey)?.priceCents ?? 0)
                }
                badge={sizeSoldOut(candidate, state.sizeKey) ? '86' : undefined}
                badgeTone="danger"
                disabled={sizeSoldOut(candidate, state.sizeKey) && scopeItem !== candidate.id}
                selected={scopeItem === candidate.id}
                onPress={() => {
                  // A toggle: a tap on the chosen specialty takes it off (the plain pizza).
                  // A plain pizza has nothing to take off, so Minus goes out with it: the
                  // grid offers toppings to add again instead of standing empty.
                  if (
                    mode === 'minus' &&
                    scopeItem === candidate.id &&
                    candidate.id !== view.baseItem.id &&
                    !sizeSoldOut(view.baseItem, state.sizeKey)
                  )
                    setMode('normal');
                  dispatch({ type: 'tapPizza', itemId: candidate.id });
                }}
              />
            )),
        );
    }

    // Ingredients, as SP-1: sauce and cheese choices first, then the toppings, one grid.
    // Minus shows only what is on the pizza now, to take things off in one tap each.
    const toppingGroups = view.menu.modifierGroups
      .filter(
        (g) => g.portionable && view.itemsById.get(scopeItem)?.modifierGroupIds.includes(g.id),
      )
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const toppings = toppingGroups.flatMap((group) => modifiersIn(view, group, state.sizeKey));
    const onPizza = (modifierId: string) =>
      scopeRecipe.has(modifierId) || selections.has(modifierId);
    const toppingTile = (modifier: MenuModifier) => (
      <ToppingTile
        key={modifier.id}
        modifier={modifier}
        sizeKey={state.sizeKey}
        scope={state.scope}
        isIncluded={scopeRecipe.has(modifier.id)}
        selection={selections.get(modifier.id)}
        compact
        extra={mode === 'extra'}
        onTap={(modifierId) => {
          if (mode === 'minus') {
            const current = selections.get(modifierId);
            // An added topping comes off; a recipe topping becomes "no ...", and a second
            // tap puts it back.
            if (current !== undefined && current.action !== 'REMOVE')
              dispatch({ type: 'set', modifierId, action: null });
            else dispatch({ type: 'tap', modifierId });
            return;
          }
          dispatch({ type: 'tap', modifierId });
        }}
        onMore={(modifierId) => {
          setSheetFor(modifierId);
        }}
      />
    );
    // A forced choice (SP-1's forced modifier group, e.g. Pesto Chicken's Bacon / No Bacon)
    // comes first and alone: the rest of the ingredients return once it is answered.
    // On a half, that half's pizza asks its own forced choice there (owner, 2026-11-09:
    // "The pesto needs to ask even if it's a half pizza"); the answer stays in the grid.
    const sectionPart = split && state.scope !== 'WHOLE' ? state.parts.get(state.scope) : undefined;
    const sectionGroups =
      sectionPart === undefined ? [] : sectionOwnGroupsFor(view, sectionPart.itemId);
    const chosenIn = (group: MenuModifierGroup): readonly string[] =>
      sectionGroups.includes(group)
        ? [...(sectionPart?.toppings.keys() ?? [])].filter((id) => group.modifierIds.includes(id))
        : (state.options.get(group.id) ?? []);
    const wholeGroups = [
      ...wholeGroupsFor(view, lineItem.id).filter((group) => group.id !== crust?.group.id),
      ...sectionGroups,
    ];
    const ownForced = new Set(
      sectionOwnGroupsFor(view, scopeItem)
        .filter((g) => g.minSelect > 0)
        .map((g) => g.id),
    );
    const forcedGroup = wholeGroups.find(
      (group) => group.minSelect > 0 && chosenIn(group).length < group.minSelect,
    );
    const wholeOptionTiles =
      mode === 'minus' && forcedGroup === undefined
        ? []
        : wholeGroups
            .filter((group) => forcedGroup === undefined || group.id === forcedGroup.id)
            .flatMap((group) => {
              const chosen = chosenIn(group);
              // A half shows its own pizza's recipe as included (Pesto Chicken's pesto sauce);
              // the whole of a split pizza has none of its own.
              const recipe =
                state.style === null || sectionPart !== undefined ? scopeRecipe : new Set<string>();
              return modifiersIn(view, group, state.sizeKey).map((modifier) => {
                const included = recipe.has(modifier.id);
                const price = formatAddOn(addOnCents(modifier, state.sizeKey));
                // A specialty's own forced answer says so: once answered it stays in the
                // grid beside the toppings, where a topping of the same name (Bacon) sits.
                const answer = ownForced.has(group.id) ? 'Required' : undefined;
                return (
                  <Tile
                    key={`option:${modifier.id}`}
                    icon={pictureFor(modifier.name, 'option', modifier.id)}
                    label={modifier.name}
                    className={longWordClass(modifier.name)}
                    detail={
                      !modifier.available
                        ? 'Sold out'
                        : included
                          ? 'Included'
                          : price === ''
                            ? answer
                            : price
                    }
                    badge={modifier.available ? undefined : '86'}
                    badgeTone="danger"
                    badgeLabel={modifier.available ? undefined : 'sold out'}
                    // Q-80: sold out today: not chosen, and only a pick already made can be undone.
                    disabled={!modifier.available && !chosen.includes(modifier.id)}
                    selected={modifier.available && (included || chosen.includes(modifier.id))}
                    onPress={() => {
                      // A recipe option (Italian Delight's creamy sauce) stays as it is.
                      if (included) return;
                      dispatch({ type: 'option', groupId: group.id, modifierId: modifier.id });
                    }}
                  />
                );
              });
            });
    const ingredientCells =
      forcedGroup !== undefined
        ? wholeOptionTiles
        : [
            ...wholeOptionTiles,
            ...(mode === 'minus' ? toppings.filter((m) => onPizza(m.id)) : toppings).map(
              toppingTile,
            ),
          ];
    const ingredientsTitle =
      forcedGroup !== undefined
        ? `Forced choice: ${forcedGroup.name}, pick ${forcedGroup.maxSelect === 1 ? 'one' : String(forcedGroup.minSelect)}`
        : mode === 'minus'
          ? 'On this pizza: tap one to take it off'
          : mode === 'extra'
            ? 'Tap a topping for light, extra, on the side or a half'
            : state.style !== null && state.scope !== 'WHOLE'
              ? `Ingredients on the ${portionLabel(state.scope).toLowerCase()}`
              : 'Ingredients';
    const toggleMode = (next: 'minus' | 'extra' | 'split') => {
      setMode((current) => (current === next ? 'normal' : next));
    };
    // A whole pizza's specialties stay on their page when one is picked (it stays in sight,
    // as on SP-1), and when it is tapped off again. On a split pizza a pick (or taking one
    // off) goes back to the first page, where the section tiles show it and the next section
    // is one tap away. A new size or mode starts over.
    const specialtyPageKey = `${state.sizeKey}|${state.style ?? ''}|${state.scope}|${mode}|${state.style === null ? '' : scopeItem}`;
    const pageKey = `${state.sizeKey}|${state.style ?? ''}|${state.scope}|${scopeItem}|${mode}|${forcedGroup?.id ?? ''}`;

    return (
      <div
        ref={rootRef}
        className="pb pb-embedded pb-sp1"
        role="region"
        aria-label="Pizza builder"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <header className="pb-head">
          <h2 className="pb-title">
            {embeddedTitle}
            {state.quantity > 1 && <span className="pb-title-qty"> × {state.quantity}</span>}
          </h2>
          {/* The note stays in sight while the note box is shut (plain text, never markup). */}
          {!noteOpen && state.note.trim() !== '' && (
            <p className="pb-note-shown">Note: {state.note.trim()}</p>
          )}
          {sizeChosen && priced.errors.length > 0 && (
            <p className="pb-problem" role="alert">
              {priced.errors[0]}
            </p>
          )}
          {state.notices.length > 0 && (
            <p className="pb-notice-line" role="status">
              {state.notices[0]}
              <button
                type="button"
                className="pb-notice-ok ui-target"
                onClick={() => {
                  dispatch({ type: 'dismissNotices' });
                }}
              >
                OK
              </button>
            </p>
          )}
        </header>
        <PagedGrid label="Sizes" columns={7} className="pb-band pb-band-row pb-band-sizes">
          {sizeTiles}
        </PagedGrid>
        <section className="pb-band-wrap" aria-label={mode === 'split' ? 'Split' : 'Specialties'}>
          <h3 className="pb-band-title">
            {mode === 'split'
              ? 'Split the pizza'
              : split
                ? 'Sections and specialties'
                : 'Specialties'}
          </h3>
          {sizeChosen ? (
            <PagedGrid
              label={mode === 'split' ? 'Split' : 'Specialties'}
              columns={7}
              resetKey={specialtyPageKey}
              className="pb-band pb-band-row"
            >
              {specialtyCells}
            </PagedGrid>
          ) : (
            <p className="pb-band-empty pb-band-row">Choose a size first.</p>
          )}
        </section>
        <section
          className={`pb-band-wrap pb-band-grow${forcedGroup === undefined ? '' : ' pos-forced'}`}
          aria-label="Ingredients"
        >
          <h3 className="pb-band-title">{ingredientsTitle}</h3>
          {sizeChosen ? (
            <PagedGrid
              label="Ingredients"
              columns={7}
              // D-3: two full rows of touch-sized tiles (56 px and more) and "More", where
              // three rows of 45 px were squeezed in and the third was cut.
              rows={2}
              resetKey={pageKey}
              className="pb-band pb-band-ingredients pb-band-two-rows"
            >
              {ingredientCells}
            </PagedGrid>
          ) : (
            <p className="pb-band-empty pb-band-ingredients">
              Sauce, cheese and toppings come next.
            </p>
          )}
        </section>

        {noteOpen && (
          <div className="pb-note-open">
            <NotePresets
              note={state.note}
              onChange={(note) => {
                dispatch({ type: 'note', note });
              }}
            />
            <label className="pb-note">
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
          </div>
        )}
        {/* The item half of the action corner (SP-1): the order half is under it. */}
        <footer
          className={
            onRemove === undefined ? 'pb-bar pb-corner' : 'pb-bar pb-corner pb-corner-edit'
          }
          role="group"
          aria-label="Pizza actions"
        >
          <Button shortcut="Esc" onClick={onCancel}>
            Cancel item
          </Button>
          {onRemove !== undefined && (
            <Button variant="danger" onClick={onRemove}>
              Remove
            </Button>
          )}
          <Button
            aria-pressed={mode === 'minus'}
            disabled={!sizeChosen}
            className={mode === 'minus' ? 'pb-mode-on' : undefined}
            onClick={() => {
              toggleMode('minus');
            }}
          >
            Minus
          </Button>
          <Button
            aria-pressed={mode === 'extra'}
            disabled={!sizeChosen}
            className={mode === 'extra' ? 'pb-mode-on' : undefined}
            onClick={() => {
              toggleMode('extra');
            }}
          >
            Extra
          </Button>
          <Button
            aria-pressed={mode === 'split' || split}
            disabled={!sizeChosen || !canSplit}
            className={mode === 'split' || split ? 'pb-mode-on' : undefined}
            onClick={() => {
              toggleMode('split');
            }}
          >
            Split
          </Button>
          {/* Wave 17: the note is a labelled button anyone can find, with its picture. */}
          <Button
            aria-expanded={noteOpen}
            className="pb-note-button"
            icon={<NoteIcon />}
            onClick={() => {
              setNoteOpen((open) => !open);
            }}
          >
            {state.note.trim() === '' ? 'Pizza note' : 'Pizza note ✓'}
          </Button>
          <Button
            aria-label="Fewer"
            disabled={state.quantity <= 1}
            onClick={() => {
              dispatch({ type: 'quantity', quantity: state.quantity - 1 });
            }}
          >
            −
          </Button>
          <Button
            aria-label={`One more (now ${String(state.quantity)})`}
            disabled={state.quantity >= MAX_QUANTITY}
            onClick={() => {
              dispatch({ type: 'quantity', quantity: state.quantity + 1 });
            }}
          >
            +
          </Button>
          <Button
            variant="primary"
            shortcut="Enter"
            disabled={!canDone}
            onClick={done}
            className="pb-done"
          >
            Next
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
            const soldOut = sizeSoldOut(split ? view.baseItem : lineItem, size.sizeKey);
            return (
              <Tile
                key={size.sizeKey}
                label={size.name}
                detail={
                  soldOut
                    ? 'Sold out'
                    : sizeVariant === undefined
                      ? 'n/a'
                      : formatCents(sizeVariant.priceCents)
                }
                badge={soldOut ? '86' : undefined}
                badgeTone={soldOut ? 'danger' : undefined}
                badgeLabel={soldOut ? 'sold out' : undefined}
                selected={size.sizeKey === state.sizeKey}
                disabled={soldOut || (!split && !hasSize(lineItem, size.sizeKey))}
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
                    detail={
                      sizeSoldOut(candidate, state.sizeKey)
                        ? 'Sold out in this size'
                        : formatCents(variantFor(candidate, state.sizeKey)?.priceCents ?? 0)
                    }
                    badge={sizeSoldOut(candidate, state.sizeKey) ? '86' : undefined}
                    badgeTone="danger"
                    disabled={sizeSoldOut(candidate, state.sizeKey) && scopeItem !== candidate.id}
                    selected={scopeItem === candidate.id}
                    onPress={() => {
                      dispatch({ type: 'tapPizza', itemId: candidate.id });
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
        <NotePresets
          note={state.note}
          onChange={(note) => {
            dispatch({ type: 'note', note });
          }}
        />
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
            Cancel item
          </Button>
          {onRemove !== undefined && (
            <Button variant="danger" onClick={onRemove}>
              Remove
            </Button>
          )}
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

/** A note on a card, for the note button (drawn here: no image file needed). */
function NoteIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 3h10l4 4v14H5z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M8 11h8M8 15h8M8 7h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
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
                      detail={
                        !modifier.available
                          ? 'Sold out'
                          : included
                            ? 'Included'
                            : price === ''
                              ? undefined
                              : price
                      }
                      badge={modifier.available ? undefined : '86'}
                      badgeTone="danger"
                      badgeLabel={modifier.available ? undefined : 'sold out'}
                      disabled={!modifier.available && !chosen.includes(modifier.id)}
                      selected={modifier.available && (included || chosen.includes(modifier.id))}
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
