import { pictureFor } from '../icons/FoodPictures';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CartLine, MenuItem, MenuModifierGroup } from '@cassidys/contracts';
import { Button, PagedGrid, Tile } from '@cassidys/ui';
import { MAX_NOTE_LENGTH } from '../builder/state';
import { money, type MenuView } from './menuView';
import { unanswered, useItemOptions, type Chosen, type OptionStep } from './useItemOptions';
import '../builder/builder.css';

export interface ItemOptionsPanelProps {
  view: MenuView;
  item: MenuItem;
  /** The quantity set before the item was tapped. */
  quantity?: number;
  /** A ticket line tapped for a change: everything starts as the line has it. */
  initial?: CartLine | undefined;
  onAdd: (line: CartLine) => void;
  /** Editing a line: Remove takes it off (the caller asks the hub, as LineSheet did). */
  onRemove?: (() => void) | undefined;
  onClose: () => void;
}

const MAX_QUANTITY = 99;

const limits = (group: MenuModifierGroup): string =>
  group.maxSelect === 1
    ? 'pick one'
    : group.maxSelect === null
      ? group.minSelect > 0
        ? `pick at least ${String(group.minSelect)}`
        : 'pick any'
      : `pick up to ${String(group.maxSelect)}`;

/**
 * SP-1 choices for a non-pizza item, one question at a time (owner, 2026-11-13: "sandwich
 * type selected -> choice of cheese -> chips or salad -> dressing -> list ingredients/add
 * ons"). Each group up to the last forced one is its own step in menu order, headed with the
 * group's own name; a one-of answer moves on by itself. A group the menu asks only after
 * another choice (the salad's dressing) comes up only then, and loses its answer when that
 * choice goes. The optional groups after it share the last page with the sizes, and Next
 * adds. The step chips show the answers and take the cashier back to change one.
 */
export function ItemOptionsPanel({
  view,
  item,
  quantity: initialQuantity = 1,
  initial,
  onAdd,
  onRemove,
  onClose,
}: ItemOptionsPanelProps) {
  const {
    variants,
    variant,
    setVariant,
    chosen,
    toggle,
    stepsOf,
    missing,
    choicesOf,
    note,
    setNote,
    line,
  } = useItemOptions(view, item, initial);
  const [quantity, setQuantity] = useState(initial?.quantity ?? initialQuantity);
  const [noteOpen, setNoteOpen] = useState(false);
  const steps = stepsOf(chosen);
  // A new item starts at the first question; a line being changed on its last page.
  const [at, setAt] = useState(() =>
    initial === undefined ? (steps[0]?.key ?? 'rest') : (steps[steps.length - 1]?.key ?? 'rest'),
  );
  const firstOpen = (picks: Chosen, list: OptionStep[]) =>
    list.findIndex((s) => s.kind === 'group' && unanswered(s.group, picks));
  const openAt = firstOpen(chosen, steps);
  // A step that is no longer asked (its condition went): the first open question, else the end.
  const found = steps.findIndex((s) => s.key === at);
  const index = found >= 0 ? found : openAt >= 0 ? openAt : steps.length - 1;
  const step = steps[index];
  const last = index === steps.length - 1;
  const stepReady = step?.kind !== 'group' || !unanswered(step.group, chosen);

  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [item.id]);

  /** After a one-of answer: the next open question after this one, else the last page. */
  const moveOn = (picks: Chosen) => {
    const list = stepsOf(picks);
    const from = list.findIndex((s) => s.key === step?.key);
    const open = list.findIndex(
      (s, i) => i > from && s.kind === 'group' && unanswered(s.group, picks),
    );
    const target = list[open >= 0 ? open : list.length - 1];
    if (target !== undefined) setAt(target.key);
  };

  const add = () => {
    if (missing.length === 0) onAdd(line(quantity));
  };
  /** The primary button and Enter: the next step, or add on the last one. */
  const primary = () => {
    if (last) add();
    else if (stepReady) {
      const next = steps[index + 1];
      if (next !== undefined) setAt(next.key);
    }
  };

  const choiceTiles = (groups: readonly MenuModifierGroup[], single: boolean): ReactNode[] =>
    groups.flatMap((group) => {
      const picked = chosen[group.id] ?? [];
      const full =
        group.maxSelect !== null && group.maxSelect > 1 && picked.length >= group.maxSelect;
      return choicesOf(group).map((m) => {
        const cents = view.modifierPrice(m, variant.sizeKey);
        const selected = picked.includes(m.id);
        return (
          <Tile
            key={`${group.id}:${m.id}`}
            icon={pictureFor(m.name, 'option', m.id)}
            label={m.name}
            detail={cents > 0 ? `+${money(cents)}` : undefined}
            selected={selected}
            // At the group's limit the others wait until one comes off (the limit shows).
            disabled={!m.available || (full && !selected)}
            badge={m.available ? undefined : '86'}
            badgeTone="danger"
            badgeLabel="sold out"
            onPress={() => {
              const next = toggle(group, m.id);
              if (single && group.maxSelect === 1 && next[group.id]?.includes(m.id) === true)
                moveOn(next);
            }}
          />
        );
      });
    });

  const sizeTiles = (): ReactNode[] =>
    variants.map((v) => (
      <Tile
        key={`size:${v.id}`}
        label={v.name}
        detail={money(v.priceCents)}
        selected={v.id === variant.id}
        onPress={() => {
          setVariant(v);
        }}
      />
    ));

  const groupTitle = (group: MenuModifierGroup): string => {
    if (group.maxSelect === null || group.maxSelect <= 1) return group.name;
    const count = chosen[group.id]?.length ?? 0;
    const limit = `${group.name}, up to ${String(group.maxSelect)}`;
    return count > 0 ? `${limit} (${String(count)} chosen)` : limit;
  };

  let bandLabel = 'Choices';
  let title: ReactNode = 'Choices';
  let cells: ReactNode[] = [];
  let forced = false;
  if (step?.kind === 'group') {
    forced = step.group.minSelect > 0;
    bandLabel = `${forced ? 'Forced choice' : 'Choice'}: ${step.group.name}`;
    title = (
      <>
        {step.group.name}
        <span className="pos-muted"> · {limits(step.group)}</span>
      </>
    );
    cells = choiceTiles([step.group], true);
  } else if (step?.kind === 'rest') {
    const names = [...(step.sizes ? ['Size'] : []), ...step.groups.map(groupTitle)];
    title = names.join(' · ');
    cells = [...(step.sizes ? sizeTiles() : []), ...choiceTiles(step.groups, false)];
  }

  /** "Cheese: Swiss cheese", or the step's name while it is unanswered. */
  const chipLabel = (s: OptionStep): string => {
    if (s.kind === 'group') {
      const names = (chosen[s.group.id] ?? []).map((id) => view.modifier(id)?.name ?? id);
      return names.length > 0 ? `${s.group.name}: ${names.join(', ')}` : s.group.name;
    }
    const name = [...(s.sizes ? ['Size'] : []), ...s.groups.map((g) => g.name)].join(' and ');
    const count = s.groups.reduce((n, g) => n + (chosen[g.id]?.length ?? 0), 0);
    return count > 0 ? `${name} (${String(count)})` : name;
  };

  const editing = onRemove !== undefined;
  // Cancel, [Remove], note, −, +, Next: the primary keeps the widest cell.
  const corner = [
    'minmax(0, 1.2fr)',
    ...(editing ? ['minmax(0, 1fr)'] : []),
    'minmax(0, 1fr)',
    'minmax(0, 0.7fr)',
    'minmax(0, 0.7fr)',
    'minmax(0, 1.6fr)',
  ].join(' ');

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
          primary();
        }
      }}
    >
      <header className="pb-head">
        <h2 className="pb-title">
          {item.name}
          {quantity > 1 && <span className="pb-title-qty"> × {quantity}</span>}
          <span className="pos-sp1-options-price"> {money(variant.priceCents)}</span>
        </h2>
        {/* The note stays in sight while the note box is shut (plain text, never markup). */}
        {!noteOpen && note.trim() !== '' && <p className="pb-note-shown">Note: {note.trim()}</p>}
      </header>
      {steps.length > 1 && (
        <ol
          className="pos-chips"
          aria-label="Steps"
          style={{ listStyle: 'none', margin: 0, padding: 0 }}
        >
          {steps.map((s, i) => (
            <li key={s.key}>
              <button
                type="button"
                className="pos-chip"
                style={{ minHeight: 'var(--ui-target, 56px)' }}
                aria-current={i === index ? 'step' : undefined}
                aria-pressed={i === index}
                // No jumping past a question still to be answered.
                disabled={openAt >= 0 && i > openAt}
                onClick={() => {
                  setAt(s.key);
                }}
              >
                {chipLabel(s)}
              </button>
            </li>
          ))}
        </ol>
      )}
      <section
        className={`pb-band-wrap pb-band-grow${forced ? ' pos-forced' : ''}`}
        aria-label={bandLabel}
      >
        <h3 className="pb-band-title">{title}</h3>
        <PagedGrid
          label="Choices"
          columns={7}
          rows={3}
          resetKey={`${item.id}|${variant.id}|${step?.key ?? ''}`}
          className="pb-band pb-band-ingredients"
        >
          {cells}
        </PagedGrid>
      </section>
      {noteOpen && (
        <label className="pb-note pb-note-open">
          Note for this item
          <textarea
            value={note}
            maxLength={MAX_NOTE_LENGTH}
            rows={2}
            placeholder="Toasted, cut in half…"
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
        </label>
      )}
      <div
        className="pb-corner pos-item-corner"
        role="group"
        aria-label="Item actions"
        style={{ gridTemplateColumns: corner }}
      >
        <Button shortcut="Esc" onClick={onClose}>
          Cancel
        </Button>
        {editing && (
          <Button variant="danger" onClick={onRemove}>
            Remove
          </Button>
        )}
        <Button
          aria-expanded={noteOpen}
          className="pb-note-button"
          icon={<NoteIcon />}
          onClick={() => {
            setNoteOpen((open) => !open);
          }}
        >
          {note.trim() === '' ? 'Item note' : 'Item note ✓'}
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
        <Button
          variant="primary"
          shortcut="Enter"
          disabled={last ? missing.length > 0 : !stepReady}
          onClick={primary}
        >
          Next
        </Button>
      </div>
    </section>
  );
}

/** A note on a card, as on the pizza builder's note button (drawn: no image file needed). */
function NoteIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 3h10l4 4v14H5z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M8 11h8M8 15h8M8 7h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
