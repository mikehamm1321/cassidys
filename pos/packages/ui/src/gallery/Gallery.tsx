import { useEffect, useState, type ReactNode } from 'react';
import {
  Button,
  Numpad,
  PinPad,
  Sheet,
  StatusHeader,
  Tile,
  TileGrid,
  ToastCard,
  ToastProvider,
  lightColors,
  radius,
  space,
  touch,
  typeScale,
  useToast,
  type ColorRole,
  type SheetSide,
  type SheetSize,
  type StatusLightProps,
  type ToastCorner,
  type ToastKind,
} from '../index';
import './gallery.css';

/*
 * Every component in every state, for eyes and fingers (M3-T05 "Storybook-like
 * gallery page"). Plain Vite page; run `pnpm --filter @cassidys/ui dev`.
 */

const SECTIONS = [
  ['tokens', 'Tokens'],
  ['buttons', 'Buttons'],
  ['tiles', 'Tiles'],
  ['pinpad', 'PIN pad'],
  ['numpad', 'Numpad'],
  ['toasts', 'Toasts'],
  ['status', 'Status header'],
  ['sheet', 'Sheet'],
] as const;

function Section({
  id,
  title,
  intro,
  children,
}: {
  id: string;
  title: string;
  intro: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="gallery-section" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}</h2>
      <p>{intro}</p>
      {children}
    </section>
  );
}

function Example({ title, children, note }: { title: string; children: ReactNode; note?: string }) {
  return (
    <div className="gallery-example">
      <h3>{title}</h3>
      {children}
      {note !== undefined && <p className="gallery-note">{note}</p>}
    </div>
  );
}

const noop = () => undefined;

/** Cents digit string -> "$12.34" by string slicing. No arithmetic, no floats. */
function formatCentsDigits(digits: string): string {
  const padded = digits.padStart(3, '0');
  return `$${padded.slice(0, -2)}.${padded.slice(-2)}`;
}

export function Gallery() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [outline, setOutline] = useState(false);
  const [corner, setCorner] = useState<ToastCorner>('top-right');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  return (
    <ToastProvider corner={corner}>
      <div className={`ui-app gallery${outline ? ' gallery-outline' : ''}`}>
        <nav className="gallery-nav" aria-label="Sections">
          <h1>@cassidys/ui</h1>
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ))}
          <div className="gallery-nav-tools">
            <Button
              onClick={() => {
                setTheme(theme === 'light' ? 'dark' : 'light');
              }}
            >
              {theme === 'light' ? 'Dark theme' : 'Light theme'}
            </Button>
            <Button
              aria-pressed={outline}
              onClick={() => {
                setOutline(!outline);
              }}
            >
              {outline ? 'Hide targets' : 'Show targets'}
            </Button>
          </div>
        </nav>

        <main className="gallery-main">
          <TokensSection />
          <ButtonsSection />
          <TilesSection />
          <PinPadSection />
          <NumpadSection />
          <ToastsSection corner={corner} onCorner={setCorner} />
          <StatusSection />
          <SheetSection />
        </main>
      </div>
    </ToastProvider>
  );
}

function TokensSection() {
  const roles = Object.keys(lightColors) as ColorRole[];
  return (
    <Section
      id="tokens"
      title="Design tokens"
      intro="Light by default: a glossy touchscreen under kitchen fluorescents reflects the room, and dark-on-light text keeps its contrast through that glare. Toggle the dark theme in the nav to see the kitchen-display variant."
    >
      <Example title="Colour roles (live from CSS variables)">
        <div className="gallery-swatches">
          {roles.map((role) => (
            <div key={role} className="gallery-swatch">
              <div className="gallery-swatch-color" style={{ background: `var(--ui-${role})` }} />
              <div className="gallery-swatch-name">--ui-{role}</div>
            </div>
          ))}
        </div>
      </Example>
      <Example title="Touch constants">
        <div className="gallery-row">
          <span
            className="gallery-ruler"
            style={{ width: touch.minTarget, height: touch.minTarget }}
          >
            {touch.minTarget}
          </span>
          <span
            className="gallery-ruler"
            style={{ width: touch.largeTarget, height: touch.largeTarget }}
          >
            {touch.largeTarget}
          </span>
          <span className="gallery-ruler" style={{ width: touch.gap * 6, height: touch.gap }}>
            {touch.gap}
          </span>
        </div>
        <p className="gallery-note">
          Minimum target {touch.minTarget} px (`.ui-target`), large {touch.largeTarget} px
          (`.ui-target-lg`), gap {touch.gap} px (`--ui-gap`).
        </p>
      </Example>
      <Example title="Spacing (8 px base)">
        <div className="gallery-spacing">
          {Object.entries(space).map(([name, px]) => (
            <div key={name}>
              <div className="gallery-spacing-bar" style={{ height: px }} />
              <div className="gallery-spacing-label">
                {name} {px}
              </div>
            </div>
          ))}
        </div>
      </Example>
      <Example title="Radii">
        <div className="gallery-row">
          {Object.entries(radius).map(([name, px]) => (
            <div
              key={name}
              className="gallery-ruler"
              style={{ width: 96, height: 56, borderRadius: px, borderStyle: 'solid' }}
            >
              {name} {px}
            </div>
          ))}
        </div>
      </Example>
      <Example title="Type scale">
        {Object.entries(typeScale).map(([name, px]) => (
          <div key={name} className="gallery-type-row">
            <span className="gallery-type-label">
              {name} {px}px
            </span>
            <span style={{ fontSize: px }}>Large Combination, half pepperoni</span>
          </div>
        ))}
      </Example>
    </Section>
  );
}

function ButtonsSection() {
  const [busy, setBusy] = useState(false);
  return (
    <Section
      id="buttons"
      title="Button"
      intro="A real <button>. md = 56 px, lg = 72 px. Loading keeps focus and ignores presses; disabled is really disabled."
    >
      {(['md', 'lg'] as const).map((size) => (
        <Example key={size} title={`Size ${size}`}>
          <div className="gallery-row">
            <Button size={size} variant="primary">
              Primary
            </Button>
            <Button size={size} variant="secondary">
              Secondary
            </Button>
            <Button size={size} variant="danger">
              Danger
            </Button>
            <Button size={size} variant="ghost">
              Ghost
            </Button>
          </div>
        </Example>
      ))}
      <Example title="States">
        <div className="gallery-row">
          <Button variant="primary" loading>
            Sending
          </Button>
          <Button loading>Loading</Button>
          <Button variant="primary" disabled>
            Disabled
          </Button>
          <Button variant="danger" disabled>
            Disabled
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => {
              setBusy(true);
              setTimeout(() => {
                setBusy(false);
              }, 1500);
            }}
          >
            Press me
          </Button>
        </div>
      </Example>
      <Example
        title="Shortcut hint and icon slot"
        note="Shortcuts are hints only; the app binds the keys (BLUEPRINT §13.4)."
      >
        <div className="gallery-row">
          <Button shortcut="F1">Pizza</Button>
          <Button shortcut="F2">Wings</Button>
          <Button variant="primary" shortcut="Ctrl+S" icon={<span>➤</span>}>
            Send
          </Button>
          <Button variant="primary" shortcut="Ctrl+P" size="lg" icon={<span>$</span>}>
            Pay
          </Button>
          <Button icon={<span>⎙</span>} aria-label="Reprint" />
          <Button variant="ghost" shortcut="Esc">
            Back
          </Button>
        </div>
      </Example>
      <Example title="Block">
        <div style={{ maxWidth: 360 }}>
          <Button variant="primary" size="lg" block shortcut="Enter">
            Add to order
          </Button>
        </div>
      </Example>
    </Section>
  );
}

const CATEGORIES = [
  { id: 'pizza', label: 'Pizza', color: '#b5321f' },
  { id: 'specialty', label: 'Specialty', color: '#9a5b00' },
  { id: 'wings', label: 'Wings', color: '#c7791a' },
  { id: 'salads', label: 'Salads', color: '#2e7d32' },
  { id: 'sides', label: 'Sides', color: '#6b645c' },
  { id: 'drinks', label: 'Drinks', color: '#1f5fbf' },
  { id: 'specials', label: 'Specials', color: '#7a3e9d' },
];

const ITEMS = [
  { id: 'combo', label: 'Combination', detail: 'Lg $22.99' },
  { id: 'pep', label: 'Pepperoni', detail: 'Lg $18.49' },
  { id: 'veg', label: 'Garden Veggie', detail: 'Lg $20.99' },
  { id: 'hawaiian', label: 'Hawaiian', detail: 'Lg $19.99' },
  { id: 'meat', label: 'Meat Lovers', detail: 'Lg $23.99' },
  { id: 'anchovy', label: 'Anchovy Special', detail: 'Lg $19.49', out: true },
  { id: 'bbq', label: 'BBQ Chicken', detail: 'Lg $21.99' },
  { id: 'white', label: 'White Garlic', detail: 'Lg $20.49' },
];

function TilesSection() {
  const [category, setCategory] = useState('pizza');
  const [counts, setCounts] = useState<Record<string, number>>({ pep: 2 });
  return (
    <Section
      id="tiles"
      title="Tile grid"
      intro="Category and item grids: tiles are buttons ≥ 56 px with 8 px gaps, wrap to the width, and carry a selected state, a corner badge and an out-of-stock (86) look."
    >
      <div className="gallery-cols">
        <Example title="Categories (fixed single column, colour stripe, selected)">
          <TileGrid label="Categories" columns={1}>
            {CATEGORIES.map((c) => (
              <Tile
                key={c.id}
                label={c.label}
                color={c.color}
                selected={category === c.id}
                onPress={() => {
                  setCategory(c.id);
                }}
              />
            ))}
          </TileGrid>
        </Example>
        <Example
          title="Items (auto-fill, count badge, 86)"
          note="Tap an item to add a count badge; tap again to raise it. Detail text comes from the caller as a formatted string."
        >
          <TileGrid label="Items" minTileWidth={150}>
            {ITEMS.map((item) => {
              const count = counts[item.id];
              return (
                <Tile
                  key={item.id}
                  label={item.label}
                  detail={item.detail}
                  disabled={item.out === true}
                  badge={item.out === true ? '86' : count}
                  badgeTone={item.out === true ? 'danger' : 'accent'}
                  badgeLabel={item.out === true ? 'sold out' : undefined}
                  selected={count !== undefined && count > 0}
                  onPress={() => {
                    setCounts({ ...counts, [item.id]: (count ?? 0) + 1 });
                  }}
                />
              );
            })}
          </TileGrid>
        </Example>
      </div>
      <Example title="Large tiles (72 px) for order type">
        <TileGrid label="Order type" columns={4}>
          <Tile size="lg" label="Delivery" detail="F5" selected />
          <Tile size="lg" label="Pickup" detail="F6" selected={false} />
          <Tile size="lg" label="Dine-in" detail="F7" selected={false} />
          <Tile
            size="lg"
            label="Future"
            detail="F8"
            selected={false}
            badge={3}
            badgeLabel="3 scheduled"
          />
        </TileGrid>
      </Example>
    </Section>
  );
}

function PinPadSection() {
  const [error, setError] = useState<string | null>(null);
  const [lastLength, setLastLength] = useState<number | null>(null);
  return (
    <Section
      id="pinpad"
      title="PIN pad"
      intro="4–6 digits, masked. Keys are 72 px. Physical keyboard digits, Backspace, Enter and Escape work while the pad or a key has focus. The pad never logs or stores the PIN."
    >
      <div className="gallery-cols">
        <Example
          title="Live"
          note={
            lastLength === null
              ? 'Nothing submitted yet.'
              : `Submitted a ${lastLength}-digit PIN (the digits are not shown).`
          }
        >
          <PinPad
            error={error}
            onSubmit={(pin) => {
              setError(null);
              setLastLength(pin.length);
            }}
          />
          <div className="gallery-row" style={{ marginTop: 16 }}>
            <Button
              variant="danger"
              onClick={() => {
                setError(null);
                setTimeout(() => {
                  setError('Wrong PIN. Try again.');
                }, 0);
              }}
            >
              Simulate wrong PIN
            </Button>
            <Button
              onClick={() => {
                setError(null);
              }}
            >
              Clear error
            </Button>
          </div>
        </Example>
        <Example title="Error state (static)">
          <PinPad onSubmit={noop} error="Wrong PIN. Try again." submitLabel="Sign in" />
        </Example>
        <Example title="Disabled (e.g. locked out)">
          <PinPad onSubmit={noop} disabled label="PIN pad locked" />
        </Example>
      </div>
    </Section>
  );
}

function NumpadSection() {
  const [qty, setQty] = useState('1');
  const [cash, setCash] = useState('');
  const [tendered, setTendered] = useState<string | null>(null);
  return (
    <Section
      id="numpad"
      title="Numpad"
      intro="Controlled digit string; the kit never parses it as a number. Quick buttons are plain labels + digit strings from the caller (here, cents)."
    >
      <div className="gallery-cols">
        <Example title="Quantity (max 3 digits)">
          <Numpad
            value={qty}
            onChange={setQty}
            maxLength={3}
            label="Quantity"
            displayLabel="Quantity"
          />
        </Example>
        <Example
          title="Cash tendered (quick bills, formatted display)"
          note={
            tendered === null
              ? 'Press Enter to report the value.'
              : `Reported "${tendered}" (cents digit string).`
          }
        >
          <Numpad
            value={cash}
            onChange={setCash}
            display={cash === '' ? undefined : formatCentsDigits(cash)}
            placeholder="$0.00"
            label="Cash tendered"
            displayLabel="Cash tendered"
            quick={[
              { label: '$20', value: '2000' },
              { label: '$50', value: '5000' },
              { label: '$100', value: '10000' },
            ]}
            onEnter={(value) => {
              setTendered(value);
            }}
            enterLabel="Tender"
          />
        </Example>
        <Example title="Disabled">
          <Numpad value="250" onChange={noop} disabled label="Disabled pad" />
        </Example>
      </div>
    </Section>
  );
}

const TOAST_KINDS: ToastKind[] = ['info', 'success', 'warning', 'error'];
const CORNERS: ToastCorner[] = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];

function ToastsSection({
  corner,
  onCorner,
}: {
  corner: ToastCorner;
  onCorner: (c: ToastCorner) => void;
}) {
  const toast = useToast();
  return (
    <Section
      id="toasts"
      title="Toasts"
      intro="Stack in one corner. Info/success auto-dismiss in 4 s, warnings in 8 s, errors stay until handled. Touching or focusing a toast pauses its timer. Errors carry an action so they are actionable (§13.1 #5)."
    >
      <Example title="Static cards (one per kind)">
        <div className="gallery-stack">
          <ToastCard
            toast={{ id: 's1', kind: 'info', title: 'Order #1048 sent to kitchen', durationMs: 0 }}
            onDismiss={noop}
          />
          <ToastCard
            toast={{
              id: 's2',
              kind: 'success',
              title: 'Payment approved',
              message: 'Visa •••• 4242, $31.48',
              durationMs: 0,
            }}
            onDismiss={noop}
          />
          <ToastCard
            toast={{
              id: 's3',
              kind: 'warning',
              title: 'Internet down — orders still work',
              message: 'Online orders and card tips sync when it returns.',
              durationMs: 0,
            }}
            onDismiss={noop}
          />
          <ToastCard
            toast={{
              id: 's4',
              kind: 'error',
              title: 'Kitchen printer offline — ticket queued.',
              message: 'Reroute to the Counter printer?',
              durationMs: 0,
              action: { label: 'Reroute', onPress: noop },
            }}
            onDismiss={noop}
          />
        </div>
      </Example>
      <Example title="Live">
        <div className="gallery-row">
          {TOAST_KINDS.map((kind) => (
            <Button
              key={kind}
              variant={kind === 'error' ? 'danger' : 'secondary'}
              onClick={() => {
                toast.show({
                  kind,
                  title: `${kind[0]?.toUpperCase() ?? ''}${kind.slice(1)} toast`,
                  message: kind === 'error' ? 'Stays until dismissed.' : undefined,
                });
              }}
            >
              Show {kind}
            </Button>
          ))}
          <Button
            variant="primary"
            onClick={() => {
              toast.show({
                kind: 'error',
                title: 'Card reader not responding',
                message: 'Check the USB cable, then retry.',
                action: {
                  label: 'Retry',
                  onPress: () => {
                    toast.show({ kind: 'success', title: 'Reader back online' });
                  },
                },
              });
            }}
          >
            Error with action
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              toast.dismissAll();
            }}
          >
            Dismiss all
          </Button>
        </div>
      </Example>
      <Example title="Corner">
        <div className="gallery-row">
          {CORNERS.map((c) => (
            <Button
              key={c}
              aria-pressed={corner === c}
              variant={corner === c ? 'primary' : 'secondary'}
              onClick={() => {
                onCorner(c);
              }}
            >
              {c}
            </Button>
          ))}
        </div>
      </Example>
    </Section>
  );
}

const ALL_OK: StatusLightProps[] = [
  { id: 'hub', label: 'Hub', state: 'ok' },
  { id: 'internet', label: 'Internet', state: 'ok' },
  { id: 'printer', label: 'Printer', state: 'ok' },
  { id: 'reader', label: 'Reader', state: 'ok' },
];

function StatusSection() {
  const [pressed, setPressed] = useState<string | null>(null);
  const trouble: StatusLightProps[] = [
    {
      id: 'hub',
      label: 'Hub',
      state: 'ok',
      onPress: () => {
        setPressed('hub');
      },
    },
    {
      id: 'internet',
      label: 'Internet',
      state: 'down',
      detail: 'Since 6:12 pm',
      onPress: () => {
        setPressed('internet');
      },
    },
    {
      id: 'printer',
      label: 'Printer',
      state: 'degraded',
      queued: 3,
      detail: 'Kitchen printer offline; tickets queued',
      onPress: () => {
        setPressed('printer');
      },
    },
    {
      id: 'reader',
      label: 'Reader',
      state: 'unknown',
      onPress: () => {
        setPressed('reader');
      },
    },
  ];
  return (
    <Section
      id="status"
      title="Status header"
      intro="Always-visible top bar: location, signed-in employee, hub / internet / printer / reader lights with a queued count, and a right-hand slot. Each light has a glyph as well as a colour."
    >
      <Example title="All OK, with ticket title and right slot">
        <div className="gallery-frame">
          <StatusHeader
            locationName="Cassidy's Pizza"
            employeeName="Dana M."
            title="Ticket #1048 · DELIVERY · (831) 555-0100"
            lights={ALL_OK}
          >
            <span className="gallery-type-label">6:42 pm</span>
            <Button variant="ghost">Sign out</Button>
          </StatusHeader>
        </div>
      </Example>
      <Example
        title="Trouble: down, degraded with queue, unknown; lights are pressable"
        note={pressed === null ? 'Press a light.' : `Pressed: ${pressed}`}
      >
        <div className="gallery-frame">
          <StatusHeader locationName="Cassidy's Pizza" employeeName="Dana M." lights={trouble}>
            <Button variant="danger">Print manager</Button>
          </StatusHeader>
        </div>
      </Example>
      <Example title="Not signed in (login screen)">
        <div className="gallery-frame">
          <StatusHeader
            locationName="Cassidy's Pizza"
            lights={ALL_OK.map((l) => ({ ...l, state: 'unknown' as const }))}
          />
        </div>
      </Example>
    </Section>
  );
}

function SheetSection() {
  const [open, setOpen] = useState<{ side: SheetSide; size: SheetSize; dismiss: boolean } | null>(
    null,
  );
  const toast = useToast();
  const openAs =
    (side: SheetSide, size: SheetSize = 'md', dismiss = true) =>
    () => {
      setOpen({ side, size, dismiss });
    };
  return (
    <Section
      id="sheet"
      title="Sheet"
      intro="Bottom or side modal on a <dialog>: large close button, Escape closes, tap outside closes (optional), focus is trapped and restored, the body scrolls while the title and actions stay put."
    >
      <Example title="Open">
        <div className="gallery-row">
          <Button variant="primary" onClick={openAs('bottom')}>
            Bottom
          </Button>
          <Button onClick={openAs('bottom', 'lg')}>Bottom, lg</Button>
          <Button onClick={openAs('bottom', 'full')}>Bottom, full</Button>
          <Button onClick={openAs('right')}>Right</Button>
          <Button onClick={openAs('right', 'lg')}>Right, lg</Button>
          <Button onClick={openAs('left')}>Left</Button>
          <Button variant="danger" onClick={openAs('bottom', 'md', false)}>
            Must finish (no backdrop dismiss)
          </Button>
        </div>
      </Example>
      <Sheet
        open={open !== null}
        onClose={() => {
          setOpen(null);
        }}
        title="Split check"
        side={open?.side}
        size={open?.size}
        dismissOnBackdrop={open?.dismiss}
        actions={
          <>
            <Button
              onClick={() => {
                setOpen(null);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              shortcut="Enter"
              onClick={() => {
                setOpen(null);
                toast.show({ kind: 'success', title: 'Check split 2 ways' });
              }}
            >
              Split
            </Button>
          </>
        }
      >
        <p>
          Scroll me. Press Tab to walk the focusable items; focus never leaves the sheet. Escape or
          the Close button closes it and returns focus to the button that opened it.
        </p>
        <TileGrid label="Ways" columns={3}>
          <Tile label="Even" selected />
          <Tile label="By item" selected={false} />
          <Tile label="By amount" selected={false} />
        </TileGrid>
        <ol className="gallery-sheet-list">
          {Array.from({ length: 30 }, (_, i) => (
            <li key={i}>Line {i + 1}</li>
          ))}
        </ol>
      </Sheet>
    </Section>
  );
}
