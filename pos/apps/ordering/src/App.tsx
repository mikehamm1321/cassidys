import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CartLine, OnlineOrderStatusView, QuoteResult } from '@cassidys/contracts';
import { cents, formatCents } from '@cassidys/domain';
import {
  getMenu,
  getOrder,
  getQuote,
  getStore,
  placeOrder,
  ServiceError,
  type Cart,
  type Checkout,
  type DeliveryAddress,
  type StoreInfo,
} from './api';
import {
  askedGroupsOf,
  canHalve,
  describeChoices,
  fromCents,
  groupHint,
  includedOf,
  initialSelection,
  itemInStock,
  lastOrderSentence,
  lineTitle,
  missing,
  openAt,
  optionsFor,
  sections,
  setPortion,
  shopLocal,
  sizeInStock,
  slotLabel,
  soldOutNotes,
  timeSlots,
  toCartLine,
  toE164,
  toggle,
  variantOf,
  withVariant,
  type HalfPortion,
  type Menu,
  type MenuItem,
  type Selection,
} from './menuView';

/**
 * Cassidy's online ordering (M8-T03b, T04b): the menu, an item's choices, the cart with the
 * shop's own prices, checkout as a guest who pays at pickup, and the order's status. One
 * page, made for a phone first.
 */
const CART_KEY = 'cassidys.order.cart';
const ORDER_KEY = 'cassidys.order.placed';
const PRESS_KEY = 'cassidys.order.press';

interface Placed {
  orderId: string;
  statusToken: string;
}
interface SavedCart {
  lines: CartLine[];
  couponCodes: string[];
}

/**
 * A press of Place order the shop has not answered yet. Kept on the phone (with the name and
 * number typed, until the shop answers) so that a reload or a second try sends the very
 * same order under the very same key: it can never become two.
 */
interface Pending {
  key: string;
  checkout: Checkout;
  at: number;
}
/** After this long the shop has long since closed whatever the press became. */
const PENDING_FOR_MS = 30 * 60_000;

function load(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
/** What the phone kept is read as carefully as anything else from outside: or it is dropped. */
function asSavedCart(v: unknown): SavedCart | null {
  if (!isObject(v) || !Array.isArray(v['lines']) || !Array.isArray(v['couponCodes'])) return null;
  const linesOk = v['lines'].every(
    (l: unknown) =>
      isObject(l) &&
      isText(l['lineId']) &&
      isText(l['itemId']) &&
      isText(l['variantId']) &&
      typeof l['quantity'] === 'number' &&
      Number.isInteger(l['quantity']) &&
      l['quantity'] > 0 &&
      Array.isArray(l['modifiers']),
  );
  if (!linesOk || !v['couponCodes'].every(isText)) return null;
  return { lines: v['lines'] as CartLine[], couponCodes: v['couponCodes'] };
}
function asPlaced(v: unknown): Placed | null {
  if (!isObject(v) || !isText(v['orderId']) || !isText(v['statusToken'])) return null;
  return { orderId: v['orderId'], statusToken: v['statusToken'] };
}
function asPending(v: unknown, now: number): Pending | null {
  if (!isObject(v) || !isText(v['key']) || typeof v['at'] !== 'number') return null;
  if (now - v['at'] > PENDING_FOR_MS || now < v['at']) return null;
  const c = v['checkout'];
  if (!isObject(c) || !isText(c['name']) || !isText(c['phone']) || typeof c['note'] !== 'string')
    return null;
  const cart = asSavedCart(c['cart']);
  if (cart === null || cart.lines.length === 0 || !Number.isInteger(c['expectedTotalCents']))
    return null;
  // A delivery that cannot be read whole is dropped with its press: never sent as a pickup.
  let delivery: Checkout['delivery'];
  if (c['delivery'] !== undefined) {
    const d = c['delivery'];
    const a = isObject(d) ? d['address'] : null;
    if (!isObject(d) || !isText(d['zoneId']) || !isObject(a)) return null;
    const field = (key: keyof DeliveryAddress): string | null =>
      typeof a[key] === 'string' ? a[key] : null;
    const [line1, line2, city, region, postalCode, instructions] = [
      field('line1'),
      field('line2'),
      field('city'),
      field('region'),
      field('postalCode'),
      field('instructions'),
    ];
    if (
      line1 === null ||
      line2 === null ||
      city === null ||
      region === null ||
      postalCode === null ||
      instructions === null
    )
      return null;
    delivery = {
      zoneId: d['zoneId'],
      address: { line1, line2, city, region, postalCode, instructions },
    };
  }
  // The same for a chosen time: unreadable means the press is dropped, not sent for "now".
  if (c['scheduledAt'] !== undefined && !isText(c['scheduledAt'])) return null;
  // And for the text: only a yes is ever kept, so anything else is not something we wrote.
  if (c['textOptIn'] !== undefined && c['textOptIn'] !== true) return null;
  return {
    key: v['key'],
    at: v['at'],
    checkout: {
      cart: { ...cart, declinedComplimentary: [] },
      name: c['name'],
      phone: c['phone'],
      note: c['note'],
      expectedTotalCents: c['expectedTotalCents'] as number,
      ...(delivery === undefined ? {} : { delivery }),
      ...(isText(c['scheduledAt']) ? { scheduledAt: c['scheduledAt'] } : {}),
      ...(c['textOptIn'] === true ? { textOptIn: true as const } : {}),
    },
  };
}
function save(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or a full device: the page still works, it just forgets on reload.
  }
}
const newId = (): string =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${String(Date.now())}-${String(Math.random()).slice(2)}-${String(Math.random()).slice(2)}`;

const UNSURE_WORDS =
  'We could not reach the shop, so your order may not have gone through. Press Send again: it will not be ordered twice.';

const CLOSED_WORDS: Record<Exclude<StoreInfo['reason'], 'OK'>, string> = {
  NO_MENU: 'Online ordering is not open yet.',
  HUB_SILENT: 'We cannot reach the shop right now, so we are not taking online orders.',
  PAUSED: 'The shop is not taking online orders right now.',
};

export function App() {
  const [store, setStore] = useState<StoreInfo | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  // The shop's own time zone: times for a later order are the shop's, wherever the phone is.
  const [timeZone, setTimeZone] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedCart>(
    () => asSavedCart(load(CART_KEY)) ?? { lines: [], couponCodes: [] },
  );
  const [placed, setPlaced] = useState<Placed | null>(() => asPlaced(load(ORDER_KEY)));
  // A press still waiting for its answer comes first: the customer lands on it.
  const [view, setView] = useState<'menu' | 'cart'>(() =>
    asPending(load(PRESS_KEY), Date.now()) !== null ? 'cart' : 'menu',
  );
  const [choosing, setChoosing] = useState<MenuItem | null>(null);
  // The item button that opened the sheet: focus goes back to it when the sheet closes.
  const opener = useRef<HTMLElement | null>(null);
  const closeSheet = () => {
    setChoosing(null);
    opener.current?.focus();
  };
  // A menu that could not be read is said so, and asked for again with every store check
  // (`menuAsk` goes up each time) or at once with Try again.
  const [menuFailed, setMenuFailed] = useState(false);
  const [menuAsk, setMenuAsk] = useState(0);

  const refreshStore = useCallback(async () => {
    try {
      setStore(await getStore());
      setProblem(null);
    } catch (error) {
      setProblem(error instanceof ServiceError ? error.message : 'Something went wrong.');
    }
  }, []);
  useEffect(() => {
    void refreshStore();
    const timer = setInterval(() => {
      void refreshStore();
      setMenuAsk((n) => n + 1);
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, [refreshStore]);
  // The menu is read whenever the shop has one; a shop that is closed still shows it.
  const hasMenu = store !== null && store.reason !== 'NO_MENU';
  // Read once, and again whenever the shop says it has another menu than the one on the
  // page (an item sold out, a price changed): an open page never keeps selling the old one.
  const [menuVersion, setMenuVersion] = useState<string | null>(null);
  const shopVersion = store?.menuVersionId ?? null;
  const stale = menu === null || (shopVersion !== null && shopVersion !== menuVersion);
  useEffect(() => {
    if (!hasMenu || !stale) return;
    let dropped = false;
    getMenu().then(
      (m) => {
        if (dropped) return;
        setMenu(m.document);
        setMenuVersion(m.versionId);
        setTimeZone(m.timeZone ?? null);
        setMenuFailed(false);
      },
      () => {
        if (!dropped) setMenuFailed(true);
      },
    );
    return () => {
      dropped = true;
    };
    // `shopVersion` so that each new version is asked for once, not on every render;
    // `menuAsk` so that a menu still missing is asked for again on the next store check.
  }, [hasMenu, stale, shopVersion, menuAsk]);
  // A kept press that is too old or cannot be read is removed, with the name, number and
  // address in it: nothing personal stays on the phone for a press that will never be sent.
  useEffect(() => {
    let kept: string | null = null;
    try {
      kept = localStorage.getItem(PRESS_KEY);
    } catch {
      // No storage: nothing was kept.
    }
    if (kept !== null && asPending(load(PRESS_KEY), Date.now()) === null) save(PRESS_KEY, null);
  }, []);
  useEffect(() => {
    save(CART_KEY, saved);
  }, [saved]);
  useEffect(() => {
    save(ORDER_KEY, placed);
  }, [placed]);

  const cart: Cart = useMemo(
    () => ({ lines: saved.lines, couponCodes: saved.couponCodes, declinedComplimentary: [] }),
    [saved],
  );
  const count = saved.lines.reduce((n, l) => n + l.quantity, 0);
  const phone = store?.phone ?? null;
  const open = store?.accepting === true;

  return (
    <div className="shop">
      <header className="shop-top">
        <div className="shop-brand">
          <img className="shop-logo" src="/logo.png" width="76" height="60" alt="" />
          <div>
            <p className="shop-name">{store?.name ?? "Cassidy's Pizza"}</p>
            <p className="shop-sub">
              {store?.delivery === true
                ? 'Order online · pickup or delivery · pay when you get it'
                : 'Order online · pick up at the shop · pay at pickup'}
            </p>
          </div>
        </div>
        <nav className="shop-top-links" aria-label="Cassidy's Pizza">
          <a className="shop-home" href="https://cassidyspizza.com">
            <span aria-hidden="true">←</span> Back to cassidyspizza.com
          </a>
          {phone !== null && (
            <a className="shop-call" href={`tel:${phone.replace(/[^\d+]/g, '')}`}>
              Call {phone}
            </a>
          )}
        </nav>
      </header>

      {problem !== null && (
        <p className="shop-banner shop-banner-warn" role="alert">
          {problem}
        </p>
      )}
      {store !== null && !store.accepting && placed === null && (
        <p className="shop-banner shop-banner-warn" role="status">
          {CLOSED_WORDS[store.reason === 'OK' ? 'PAUSED' : store.reason]}
          {phone !== null ? ` Please call ${phone}.` : ' Please call the shop.'}
        </p>
      )}

      {placed !== null ? (
        <StatusView
          placed={placed}
          timeZone={timeZone}
          phone={phone}
          onNew={() => {
            setPlaced(null);
            setView('menu');
          }}
        />
      ) : view === 'cart' ? (
        <CartView
          menu={menu}
          cart={cart}
          open={open}
          delivers={store?.delivery === true}
          texts={store?.texts === true}
          timeZone={timeZone}
          phone={phone}
          onBack={() => {
            setView('menu');
          }}
          onChange={setSaved}
          onPlaced={(done) => {
            setSaved({ lines: [], couponCodes: [] });
            setPlaced(done);
          }}
        />
      ) : menu === null && menuFailed && hasMenu ? (
        <div className="shop-banner shop-banner-warn" role="alert">
          <p>We could not load the menu.</p>
          <button
            type="button"
            className="shop-btn"
            onClick={() => {
              setMenuFailed(false);
              setMenuAsk((n) => n + 1);
            }}
          >
            Try again
          </button>
        </div>
      ) : menu === null ? (
        <p className="shop-muted" role="status">
          {store === null ? 'Loading…' : store.reason === 'NO_MENU' ? '' : 'Loading the menu…'}
        </p>
      ) : (
        <>
          <MenuView
            menu={menu}
            onPick={(item, button) => {
              opener.current = button;
              setChoosing(item);
            }}
          />
          {count > 0 && (
            <div className="shop-cartbar">
              <button
                type="button"
                className="shop-btn shop-btn-main"
                onClick={() => {
                  setView('cart');
                }}
              >
                View order · {count} {count === 1 ? 'item' : 'items'}
              </button>
            </div>
          )}
        </>
      )}

      {choosing !== null && menu !== null && (
        <ItemSheet
          // One sheet per item: choosing another item behind an open sheet (keyboard) starts
          // fresh, never with the size and choices of the item before.
          key={choosing.id}
          menu={menu}
          timeZone={timeZone}
          item={choosing}
          open={open}
          onClose={closeSheet}
          onAdd={(line) => {
            setSaved((s) => ({ ...s, lines: [...s.lines, line] }));
            closeSheet();
          }}
        />
      )}
    </div>
  );
}

function MenuView({
  menu,
  onPick,
}: {
  menu: Menu;
  onPick: (item: MenuItem, button: HTMLElement) => void;
}) {
  const groups = useMemo(() => sections(menu), [menu]);
  return (
    <main>
      <nav className="shop-jump" aria-label="Menu sections">
        {groups.map((g) => (
          <a key={g.id} href={`#section-${g.id}`}>
            {g.name}
          </a>
        ))}
      </nav>
      {groups.map((g) => (
        <section key={g.id} id={`section-${g.id}`} aria-labelledby={`title-${g.id}`}>
          <h2 id={`title-${g.id}`}>{g.name}</h2>
          <ul className="shop-items">
            {g.items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="shop-item"
                  disabled={!itemInStock(item)}
                  onClick={(event) => {
                    onPick(item, event.currentTarget);
                  }}
                >
                  <span className="shop-item-name">{item.name}</span>
                  <span className="shop-item-price">
                    {itemInStock(item)
                      ? `${item.variants.length > 1 ? 'from ' : ''}${formatCents(cents(fromCents(item)))}`
                      : 'Sold out today'}
                  </span>
                  {item.description !== undefined && (
                    <span className="shop-item-desc">{item.description}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </main>
  );
}

/** A debounced quote of whatever cart it is given; null while nothing is known yet. */
function useQuote(
  cart: Cart | null,
  /** Raise it to ask the shop again for the same cart (its prices changed). */
  again = 0,
  /** Delivery to this area; absent: pickup. */
  zoneId?: string,
  /** The time chosen for an order for later (ISO); absent: as soon as possible. */
  scheduledAt?: string,
): { quote: QuoteResult | null; error: string | null } {
  const empty = cart === null || cart.lines.length === 0;
  const key = empty
    ? ''
    : `${String(again)}:${zoneId ?? ''}:${scheduledAt ?? ''}:${JSON.stringify(cart)}`;
  const [answer, setAnswer] = useState<{
    key: string;
    quote: QuoteResult | null;
    error: string | null;
  }>({ key: '', quote: null, error: null });
  useEffect(() => {
    if (cart === null || key === '') return;
    let stale = false;
    const timer = setTimeout(() => {
      getQuote(cart, zoneId, scheduledAt).then(
        (quote) => {
          if (!stale) setAnswer({ key, quote, error: null });
        },
        (e: unknown) => {
          if (stale) return;
          const error = e instanceof ServiceError ? e.message : 'Something went wrong.';
          setAnswer({ key, quote: null, error });
        },
      );
    }, 200);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // Runs when the cart's content (`key`) changes, not its identity.
  }, [key]);
  // Only ever the shop's answer for exactly this cart: never the price of the one before.
  return key !== '' && answer.key === key
    ? { quote: answer.quote, error: answer.error }
    : { quote: null, error: null };
}

function ItemSheet({
  menu,
  timeZone,
  item,
  open,
  onClose,
  onAdd,
}: {
  menu: Menu;
  timeZone: string | null;
  item: MenuItem;
  open: boolean;
  onClose: () => void;
  onAdd: (line: CartLine) => void;
}) {
  const [selection, setSelection] = useState<Selection>(() => initialSelection(menu, item));
  const lineId = useRef(newId()).current;
  const variant = variantOf(item, selection.variantId);
  const line = useMemo(
    () => toCartLine(menu, item, selection, lineId),
    [menu, item, selection, lineId],
  );
  const open_ = missing(menu, item, selection);
  // While the shop is closed it is priced for the first time it is open again, so tonight's
  // customer can still build tomorrow's order (the time is chosen at checkout).
  const [laterAt] = useState(() => {
    if (timeZone === null) return undefined;
    const now = Date.now();
    if (openAt(menu.hours, shopLocal(now, timeZone))) return undefined;
    return timeSlots(now, menu.hours, timeZone)[0]?.iso;
  });
  // Priced by the shop as it is built, once every required choice is made.
  const { quote, error } = useQuote(
    open && open_.length === 0
      ? { lines: [line], couponCodes: [], declinedComplimentary: [] }
      : null,
    0,
    undefined,
    laterAt,
  );
  const priced = quote?.ok === true ? quote.lines[0] : undefined;
  const refusal = quote?.ok === false ? (quote.errors[0]?.message ?? null) : error;
  // Q-80: what the shop leaves off because it is sold out today, said before it is added.
  const leftOff = quote?.ok === true ? soldOutNotes(quote.warnings) : [];
  const included = includedOf(menu, item);
  const closeRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  // Focus goes to Close once, when the sheet opens (not again on every redraw).
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      // Tab stays inside the sheet: the menu behind it is not reachable while it is open.
      const sheet = sheetRef.current;
      if (sheet === null) return;
      const stops = Array.from(
        sheet.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]'),
      ).filter((el) => !el.hasAttribute('disabled'));
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (first === undefined || last === undefined) return;
      const at = document.activeElement;
      const inside = at instanceof HTMLElement && sheet.contains(at);
      if (event.shiftKey && (!inside || at === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || at === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return (
    <div className="shop-sheet-back">
      <div
        ref={sheetRef}
        className="shop-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheet-title"
      >
        <header className="shop-sheet-top">
          <h2 id="sheet-title">{item.name}</h2>
          <button ref={closeRef} type="button" className="shop-btn" onClick={onClose}>
            Close
          </button>
        </header>
        <div className="shop-sheet-body">
          {item.description !== undefined && <p className="shop-muted">{item.description}</p>}

          {item.variants.length > 1 && (
            <fieldset>
              <legend>Size</legend>
              <div className="shop-chips">
                {item.variants
                  .slice()
                  .sort((a, b) => a.sortOrder - b.sortOrder)
                  .map((v) => (
                    <label key={v.id} className="shop-chip">
                      <input
                        type="radio"
                        name="size"
                        // D-9: none is chosen until the customer taps one.
                        checked={selection.sizeChosen && v.id === variant.id}
                        // Q-80: a size sold out today cannot be chosen.
                        disabled={!sizeInStock(v)}
                        onChange={() => {
                          setSelection((s) => withVariant(menu, item, s, v.id));
                        }}
                      />
                      <span>
                        {v.name}{' '}
                        <small>
                          {sizeInStock(v) ? formatCents(cents(v.priceCents)) : 'sold out today'}
                        </small>
                      </span>
                    </label>
                  ))}
              </div>
            </fieldset>
          )}

          {included.length > 0 && (
            <fieldset>
              <legend>Comes with (untick what you do not want)</legend>
              <div className="shop-chips">
                {included.map((m) => (
                  <label key={m.id} className="shop-chip">
                    <input
                      type="checkbox"
                      // Q-80: sold out today, so it is left off (the order says so).
                      disabled={!m.available}
                      checked={m.available && !selection.removed.includes(m.id)}
                      onChange={() => {
                        setSelection((s) => ({
                          ...s,
                          removed: s.removed.includes(m.id)
                            ? s.removed.filter((id) => id !== m.id)
                            : [...s.removed, m.id],
                        }));
                      }}
                    />
                    <span>
                      {m.name}
                      {!m.available && <small> · out today, left off</small>}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {askedGroupsOf(menu, item, selection).map((group) => {
            const options = optionsFor(menu, item, variant, group);
            if (options.length === 0) return null;
            const picks = selection.picks[group.id] ?? [];
            const one = group.maxSelect === 1;
            const full = group.maxSelect !== null && picks.length >= group.maxSelect;
            return (
              <fieldset key={group.id}>
                <legend>
                  {group.name}
                  <small> · {groupHint(group)}</small>
                </legend>
                <div className="shop-chips">
                  {options.map((m) => {
                    const pick = picks.find((p) => p.modifierId === m.id);
                    return (
                      <div key={m.id} className="shop-choice">
                        <label className="shop-chip">
                          <input
                            type={one && group.minSelect > 0 ? 'radio' : 'checkbox'}
                            name={`group-${group.id}`}
                            checked={pick !== undefined}
                            disabled={!m.available || (pick === undefined && full && !one)}
                            onChange={() => {
                              setSelection((s) => toggle(s, group, m.id));
                            }}
                          />
                          <span>
                            {m.name}
                            {!m.available && <small> · out today</small>}
                          </span>
                        </label>
                        {pick !== undefined && canHalve(variant, group, m) && (
                          <span className="shop-halves" role="group" aria-label={`${m.name} on`}>
                            {(['WHOLE', 'LEFT', 'RIGHT'] as HalfPortion[]).map((portion) => (
                              <button
                                key={portion}
                                type="button"
                                aria-pressed={pick.portion === portion}
                                onClick={() => {
                                  setSelection((s) => setPortion(s, group.id, m.id, portion));
                                }}
                              >
                                {portion === 'WHOLE'
                                  ? 'Whole'
                                  : portion === 'LEFT'
                                    ? 'Left half'
                                    : 'Right half'}
                              </button>
                            ))}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}

          <label className="shop-field">
            Anything the kitchen should know?
            <input
              type="text"
              maxLength={200}
              value={selection.note}
              onChange={(e) => {
                setSelection((s) => ({ ...s, note: e.target.value }));
              }}
            />
          </label>
          {leftOff.map((note) => (
            <p key={note} className="shop-notice" role="status">
              {note}
            </p>
          ))}
        </div>
        <footer className="shop-sheet-foot">
          <div className="shop-qty" role="group" aria-label="How many">
            <button
              type="button"
              aria-label="One less"
              disabled={selection.quantity <= 1}
              onClick={() => {
                setSelection((s) => ({ ...s, quantity: s.quantity - 1 }));
              }}
            >
              −
            </button>
            <output>{selection.quantity}</output>
            <button
              type="button"
              aria-label="One more"
              disabled={selection.quantity >= 20}
              onClick={() => {
                setSelection((s) => ({ ...s, quantity: s.quantity + 1 }));
              }}
            >
              +
            </button>
          </div>
          <button
            type="button"
            className="shop-btn shop-btn-main"
            disabled={!open || priced === undefined}
            onClick={() => {
              onAdd(line);
            }}
          >
            {priced !== undefined
              ? `Add to order · ${formatCents(cents(priced.extendedCents))}`
              : !open
                ? 'Not taking orders now'
                : open_.length > 0
                  ? `Choose ${open_.join(', ').toLowerCase()}`
                  : (refusal ?? 'Getting the price…')}
          </button>
        </footer>
      </div>
    </div>
  );
}

function CartView({
  menu,
  cart,
  open,
  delivers,
  texts,
  timeZone,
  phone,
  onBack,
  onChange,
  onPlaced,
}: {
  /** Null only until the menu has loaded: lines then show without their names. */
  menu: Menu | null;
  cart: Cart;
  open: boolean;
  /** The shop takes delivery orders from the website right now. */
  delivers: boolean;
  /** M8-T07b: the shop can text the customer its answer right now. */
  texts: boolean;
  /** The shop's time zone; null until known: then only "as soon as possible" is offered. */
  timeZone: string | null;
  phone: string | null;
  onBack: () => void;
  onChange: (next: SavedCart) => void;
  onPlaced: (placed: Placed) => void;
}) {
  const [again, setAgain] = useState(0);
  // One press of Place order, kept (on the phone too) until the shop has answered it. While
  // it waits, the order and the details cannot be changed: the only thing to do is send the
  // very same press again, which the shop takes as the same order.
  const [pending, setPending] = useState<Pending | null>(() =>
    asPending(load(PRESS_KEY), Date.now()),
  );
  const shown = pending !== null ? pending.checkout.cart : cart;
  // Pickup or delivery. A delivery needs the area (it sets the fee) and the address; the
  // shop checks the address itself before it accepts the order.
  const zones = useMemo(() => (menu?.delivery.zones ?? []).filter((z) => z.active), [menu]);
  const sent = pending?.checkout.delivery;
  const [how, setHow] = useState<'PICKUP' | 'DELIVERY'>(sent !== undefined ? 'DELIVERY' : 'PICKUP');
  const [zonePick, setZonePick] = useState(sent?.zoneId ?? '');
  const [street, setStreet] = useState(sent?.address.line1 ?? '');
  const [unit, setUnit] = useState(sent?.address.line2 ?? '');
  const [city, setCity] = useState(sent?.address.city ?? '');
  const [region, setRegion] = useState(sent?.address.region ?? '');
  const [zip, setZip] = useState(sent?.address.postalCode ?? '');
  const [directions, setDirections] = useState(sent?.address.instructions ?? '');
  const deliver =
    pending !== null ? sent !== undefined : how === 'DELIVERY' && delivers && zones.length > 0;
  const onlyZone = zones.length === 1 ? zones[0]?.id : undefined;
  const zoneId = !deliver
    ? undefined
    : pending !== null
      ? sent?.zoneId
      : (onlyZone ?? (zones.some((z) => z.id === zonePick) ? zonePick : undefined));
  const address: DeliveryAddress = {
    line1: street.trim(),
    line2: unit.trim(),
    city: city.trim(),
    region: region.trim(),
    postalCode: zip.trim(),
    instructions: directions.trim(),
  };
  const addressOk =
    address.line1 !== '' &&
    address.city !== '' &&
    address.region !== '' &&
    address.postalCode !== '';
  // Now, or at a time the shop is open today or tomorrow (the shop checks it again).
  const [minute, setMinute] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setMinute(Date.now());
    }, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const slots = useMemo(
    () =>
      menu === null || timeZone === null
        ? []
        : timeSlots(minute, menu.hours, timeZone, {
            lastOrder: menu.lastOrder,
            type: deliver ? 'DELIVERY' : 'PICKUP',
          }),
    [menu, timeZone, minute, deliver],
  );
  // "As soon as possible" past the shop's last-order time: say so now, not at the end.
  const tooLate =
    menu === null || timeZone === null
      ? undefined
      : lastOrderSentence(
          menu.lastOrder,
          shopLocal(minute, timeZone),
          deliver ? 'DELIVERY' : 'PICKUP',
        );
  const [whenPick, setWhenPick] = useState('');
  // A time that has slipped out of the list while the page was open is no longer chosen.
  const scheduledAt =
    pending !== null
      ? pending.checkout.scheduledAt
      : slots.some((slot) => slot.iso === whenPick)
        ? whenPick
        : undefined;
  // Past the shop's hours "as soon as possible" cannot be ordered: say so, and ask for a time.
  const closedNow =
    pending === null &&
    scheduledAt === undefined &&
    menu !== null &&
    timeZone !== null &&
    !openAt(menu.hours, shopLocal(minute, timeZone));
  // No price until the area is known: a delivery is never shown at the pickup price. Priced
  // for the chosen time, if any: the shop judges its hours at that time.
  const { quote, error } = useQuote(
    deliver && zoneId === undefined ? null : shown,
    again,
    zoneId,
    scheduledAt,
  );
  const [name, setName] = useState(pending?.checkout.name ?? '');
  const [phoneText, setPhoneText] = useState(pending?.checkout.phone ?? '');
  const [note, setNote] = useState(pending?.checkout.note ?? '');
  // Never ticked for them: a text is sent only to someone who asked for it, for this order.
  const [textMe, setTextMe] = useState(pending?.checkout.textOptIn === true);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(pending !== null ? UNSURE_WORDS : null);
  const e164 = toE164(phoneText);
  const ok = quote?.ok === true ? quote : null;
  // While closed the banner below says it in plain words; the shop's own wording is not repeated.
  const cartErrors =
    quote?.ok === false
      ? quote.errors.filter((e) => !(closedNow && e.code === 'STORE_CLOSED'))
      : [];
  const set = (lines: CartLine[], couponCodes = shown.couponCodes) => {
    if (pending === null) onChange({ lines, couponCodes });
  };
  const keep = (next: Pending | null) => {
    save(PRESS_KEY, next);
    setPending(next);
  };

  const submit = async () => {
    if (busy) return;
    let press = pending;
    if (press === null) {
      if (ok === null || e164 === null || name.trim() === '') return;
      if (deliver && (zoneId === undefined || !addressOk)) return;
      press = {
        key: newId(),
        at: Date.now(),
        checkout: {
          cart,
          name,
          phone: e164,
          note,
          expectedTotalCents: ok.totalCents,
          ...(deliver && zoneId !== undefined ? { delivery: { zoneId, address } } : {}),
          ...(scheduledAt === undefined ? {} : { scheduledAt }),
          ...(texts && textMe ? { textOptIn: true as const } : {}),
        },
      };
      // Kept before it is sent: a reload while it is on its way still knows the press.
      keep(press);
    }
    setBusy(true);
    setProblem(null);
    try {
      const placed = await placeOrder(press.checkout, press.key);
      keep(null);
      onPlaced({ orderId: placed.orderId, statusToken: placed.statusToken });
    } catch (e) {
      const known = e instanceof ServiceError ? e : null;
      // An answer in the shop's own words is an answer: it looks for this press before it
      // refuses anything. Silence, or an error from something in between, is not.
      const refused =
        known !== null &&
        known.status >= 400 &&
        (known.status < 500 || (known.status === 503 && known.code !== 'UNKNOWN'));
      if (refused) {
        // The shop said no on purpose: this press made no order. The next one is a new press.
        keep(null);
        if (known.code === 'PRICE_CHANGED') {
          setProblem('A price changed. Please look at the new total, then place the order again.');
          setAgain((n) => n + 1);
        } else setProblem(known.message);
      } else setProblem(UNSURE_WORDS);
    } finally {
      setBusy(false);
    }
  };
  const locked = pending !== null;

  if (shown.lines.length === 0)
    return (
      <main>
        <p className="shop-muted">Your order is empty.</p>
        <button type="button" className="shop-btn" onClick={onBack}>
          Back to the menu
        </button>
      </main>
    );
  return (
    <main>
      {!locked && (
        <p className="shop-backrow">
          <button type="button" className="shop-btn" onClick={onBack}>
            Add more
          </button>
        </p>
      )}
      <h2>Your order</h2>
      {error !== null && (
        <p className="shop-banner shop-banner-warn" role="alert">
          {error}
        </p>
      )}
      {cartErrors.length > 0 && (
        <ul className="shop-banner shop-banner-warn" role="alert">
          {cartErrors.map((e, i) => (
            <li key={i}>{e.message}</li>
          ))}
        </ul>
      )}
      <ul className="shop-lines">
        {shown.lines.map((line) => {
          const priced = ok?.lines.find((l) => l.lineId === line.lineId);
          const wrong = cartErrors.some((e) => e.lineId === line.lineId);
          return (
            <li key={line.lineId} className={wrong ? 'shop-line-wrong' : undefined}>
              <div className="shop-line-main">
                <strong>
                  {line.quantity} × {menu === null ? 'Item' : lineTitle(menu, line)}
                </strong>
                <span>{priced !== undefined ? formatCents(cents(priced.extendedCents)) : ''}</span>
              </div>
              {menu !== null && describeChoices(menu, line) !== '' && (
                <p className="shop-muted">{describeChoices(menu, line)}</p>
              )}
              {line.note !== undefined && <p className="shop-muted">“{line.note}”</p>}
              {!locked && (
                <button
                  type="button"
                  className="shop-link"
                  onClick={() => {
                    set(shown.lines.filter((l) => l.lineId !== line.lineId));
                  }}
                >
                  Remove
                </button>
              )}
            </li>
          );
        })}
      </ul>

      {ok !== null &&
        soldOutNotes(ok.warnings).map((note) => (
          <p key={note} className="shop-notice" role="status">
            {note}
          </p>
        ))}
      {ok !== null && (
        <dl className="shop-totals">
          {/* Owner 2026-11-24: free items are named on the driver's receipt only, not here. */}
          <div>
            <dt>Subtotal</dt>
            <dd>{formatCents(cents(ok.subtotalCents))}</dd>
          </div>
          {ok.adjustments.map((a) => (
            <div key={a.id}>
              <dt>{a.label}</dt>
              <dd>{formatCents(cents(-Math.abs(a.cents)))}</dd>
            </div>
          ))}
          <div>
            <dt>Tax</dt>
            <dd>{formatCents(cents(ok.taxCents))}</dd>
          </div>
          <div className="shop-total">
            <dt>{deliver ? 'Total, paid to the driver' : 'Total, paid at pickup'}</dt>
            <dd>{formatCents(cents(ok.totalCents))}</dd>
          </div>
        </dl>
      )}

      <form
        className="shop-coupon"
        hidden={locked}
        onSubmit={(e) => {
          e.preventDefault();
          const next = code.trim().toUpperCase();
          if (next !== '' && !shown.couponCodes.includes(next))
            set(shown.lines, [...shown.couponCodes, next].slice(0, 3));
          setCode('');
        }}
      >
        <label className="shop-field">
          Coupon code
          <input
            type="text"
            value={code}
            maxLength={32}
            autoCapitalize="characters"
            onChange={(e) => {
              setCode(e.target.value);
            }}
          />
        </label>
        <button type="submit" className="shop-btn">
          Apply
        </button>
        {shown.couponCodes.map((c) => (
          <button
            key={c}
            type="button"
            className="shop-link"
            onClick={() => {
              set(
                shown.lines,
                shown.couponCodes.filter((x) => x !== c),
              );
            }}
          >
            Remove {c}
          </button>
        ))}
      </form>

      <form
        className="shop-checkout"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {closedNow && (
          <p className="shop-banner shop-banner-warn" role="status">
            {slots.length > 0
              ? 'We are closed now. Choose a time to order for later.'
              : `We are closed now. Please call ${phone ?? 'the shop'}.`}
          </p>
        )}
        {!closedNow && tooLate !== undefined && scheduledAt === undefined && (
          <p className="shop-banner shop-banner-warn" role="status">
            {tooLate}. You can choose a time tomorrow, or call the shop.
          </p>
        )}
        {(slots.length > 0 || scheduledAt !== undefined) && (
          <label className="shop-field">
            When do you want it?
            <select
              value={scheduledAt ?? ''}
              disabled={locked}
              onChange={(e) => {
                setWhenPick(e.target.value);
              }}
            >
              <option value="">As soon as possible</option>
              {scheduledAt !== undefined && !slots.some((slot) => slot.iso === scheduledAt) && (
                <option value={scheduledAt}>
                  {timeZone === null
                    ? scheduledAt
                    : slotLabel(Date.parse(scheduledAt), minute, timeZone)}
                </option>
              )}
              {slots.map((slot) => (
                <option key={slot.iso} value={slot.iso}>
                  {slot.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {(delivers || deliver) && zones.length > 0 && (
          <fieldset className="shop-how" disabled={locked}>
            <legend>How do you want it?</legend>
            <label>
              <input
                type="radio"
                name="how"
                checked={!deliver}
                onChange={() => {
                  setHow('PICKUP');
                }}
              />{' '}
              Pickup at the shop
            </label>
            <label>
              <input
                type="radio"
                name="how"
                checked={deliver}
                onChange={() => {
                  setHow('DELIVERY');
                }}
              />{' '}
              Delivery
            </label>
          </fieldset>
        )}
        {how === 'DELIVERY' && !deliver && pending === null && (
          <p className="shop-muted" role="status">
            Delivery is not available online right now. Order for pickup, or call the shop.
          </p>
        )}
        {deliver && (
          <>
            <h2>Delivery address</h2>
            {zones.length > 1 && (
              <label className="shop-field">
                Your delivery area
                <select
                  value={zoneId ?? ''}
                  disabled={locked}
                  required
                  onChange={(e) => {
                    setZonePick(e.target.value);
                  }}
                >
                  <option value="">Choose your area</option>
                  {zones.map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.name} · delivery {formatCents(cents(z.feeCents))}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="shop-field">
              Street address
              <input
                type="text"
                autoComplete="address-line1"
                required
                maxLength={200}
                disabled={locked}
                value={street}
                onChange={(e) => {
                  setStreet(e.target.value);
                }}
              />
            </label>
            <label className="shop-field">
              Apartment or unit (optional)
              <input
                type="text"
                autoComplete="address-line2"
                maxLength={200}
                disabled={locked}
                value={unit}
                onChange={(e) => {
                  setUnit(e.target.value);
                }}
              />
            </label>
            <label className="shop-field">
              City
              <input
                type="text"
                autoComplete="address-level2"
                required
                maxLength={100}
                disabled={locked}
                value={city}
                onChange={(e) => {
                  setCity(e.target.value);
                }}
              />
            </label>
            <label className="shop-field">
              State
              <input
                type="text"
                autoComplete="address-level1"
                required
                maxLength={100}
                disabled={locked}
                value={region}
                onChange={(e) => {
                  setRegion(e.target.value);
                }}
              />
            </label>
            <label className="shop-field">
              ZIP code
              <input
                type="text"
                autoComplete="postal-code"
                inputMode="numeric"
                required
                maxLength={20}
                disabled={locked}
                value={zip}
                onChange={(e) => {
                  setZip(e.target.value);
                }}
              />
            </label>
            <label className="shop-field">
              Directions for the driver (optional)
              <input
                type="text"
                maxLength={500}
                disabled={locked}
                value={directions}
                onChange={(e) => {
                  setDirections(e.target.value);
                }}
              />
            </label>
            <p className="shop-muted">
              The shop checks your address before it accepts the order, and calls you if the
              delivery fee is different from the one shown here.
            </p>
          </>
        )}
        <h2>{deliver ? 'Your details' : 'Pickup details'}</h2>
        <label className="shop-field">
          Name for the order
          <input
            type="text"
            autoComplete="name"
            required
            maxLength={80}
            disabled={locked}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </label>
        <label className="shop-field">
          Mobile number (we call only about this order)
          <input
            type="tel"
            autoComplete="tel"
            required
            inputMode="tel"
            disabled={locked}
            value={phoneText}
            aria-invalid={phoneText !== '' && e164 === null}
            onChange={(e) => {
              setPhoneText(e.target.value);
            }}
          />
        </label>
        {phoneText !== '' && e164 === null && (
          <p className="shop-muted">Enter a 10-digit US phone number.</p>
        )}
        {/* Offered only while the shop can send one; a kept press shows what it was sent with. */}
        {(texts || (locked && textMe)) && (
          <div className="shop-text-me">
            <label className="shop-check">
              <input
                type="checkbox"
                disabled={locked}
                checked={textMe}
                onChange={(e) => {
                  setTextMe(e.target.checked);
                }}
              />
              Text me when the shop accepts or cancels my order
            </label>
            <p className="shop-muted">
              One text to the number above when the shop accepts your order, about this order only.
              Message and data rates may apply.
            </p>
          </div>
        )}
        <label className="shop-field">
          Note for the shop (optional)
          <input
            type="text"
            maxLength={300}
            disabled={locked}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </label>
        {problem !== null && (
          <p className="shop-banner shop-banner-warn" role="alert">
            {problem}
          </p>
        )}
        <button
          type="submit"
          className="shop-btn shop-btn-main"
          disabled={
            busy ||
            (!locked &&
              (!open ||
                ok === null ||
                e164 === null ||
                name.trim() === '' ||
                (deliver && (zoneId === undefined || !addressOk))))
          }
        >
          {busy
            ? 'Sending…'
            : locked
              ? 'Send again'
              : !open
                ? 'Not taking orders now'
                : ok === null
                  ? 'Place order'
                  : `Place order · ${formatCents(cents(ok.totalCents))} ${deliver ? 'to the driver' : 'at pickup'}`}
        </button>
        <p className="shop-muted">
          The shop confirms each order. You will see it here within a few minutes
          {phone !== null ? `, or call ${phone}` : ''}.
        </p>
      </form>
    </main>
  );
}

function StatusView({
  placed,
  timeZone,
  phone,
  onNew,
}: {
  placed: Placed;
  timeZone: string | null;
  phone: string | null;
  onNew: () => void;
}) {
  const [status, setStatus] = useState<OnlineOrderStatusView | null>(null);
  const [gone, setGone] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const done =
    gone ||
    status?.status === 'ACCEPTED' ||
    status?.status === 'REFUSED' ||
    status?.status === 'EXPIRED';
  useEffect(() => {
    if (done) return;
    let stopped = false;
    const check = () => {
      getOrder(placed.orderId, placed.statusToken).then(
        (s) => {
          if (stopped) return;
          setStatus(s);
          setUnreachable(false);
        },
        (e: unknown) => {
          if (stopped) return;
          // The shop forgets an order a day after it is closed, and an order it cannot even
          // read was never one: nothing more to show. Anything else: say so, keep trying.
          const refused =
            e instanceof ServiceError && e.status >= 400 && e.status < 500 && e.status !== 429;
          if (refused) setGone(true);
          else setUnreachable(true);
        },
      );
    };
    check();
    const timer = setInterval(check, 5_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [placed, done]);

  const call = phone !== null ? `Please call ${phone}.` : 'Please call the shop.';
  // A later order says for when, in the shop's own time.
  const wanted = status?.scheduledAt ?? null;
  const forWhen =
    wanted !== null && timeZone !== null
      ? ` It is for ${slotLabel(Date.parse(wanted), Date.now(), timeZone)}.`
      : '';
  return (
    <main className="shop-status" aria-live="polite">
      {gone ? (
        <p>This order is no longer on file.</p>
      ) : status === null ? (
        <p>Checking on your order…</p>
      ) : status.status === 'ACCEPTED' ? (
        <>
          <h2>
            Order {status.displayNumber !== null ? `#${String(status.displayNumber)} ` : ''}accepted
          </h2>
          <p>
            The shop is making it. Pay {status.fulfillmentType === 'DELIVERY' ? 'the driver ' : ''}
            <strong>{formatCents(cents(status.totalCents))}</strong>
            {status.fulfillmentType === 'DELIVERY' ? '.' : ' when you pick it up.'}
            {forWhen}
          </p>
        </>
      ) : status.status === 'REFUSED' ? (
        <>
          <h2>The shop could not take this order</h2>
          <p>{status.refusedReason ?? call}</p>
        </>
      ) : status.status === 'EXPIRED' && status.refusedReason !== null ? (
        // The shop took it and never answered (its hub was away for hours): nobody knows
        // whether it is being made, so the page says only that.
        <>
          <h2>The shop has not confirmed this order</h2>
          <p>We cannot tell whether it is being made. {call}</p>
        </>
      ) : status.status === 'EXPIRED' ? (
        <>
          <h2>The shop did not pick up this order</h2>
          <p>Nothing was ordered. {call}</p>
        </>
      ) : (
        <>
          <h2>
            {status.status === 'CLAIMED'
              ? 'The shop has your order'
              : 'Sending your order to the shop'}
          </h2>
          <p>
            Waiting for the shop to confirm it. Keep this page open; it updates by itself. Total{' '}
            {formatCents(cents(status.totalCents))}, paid{' '}
            {status.fulfillmentType === 'DELIVERY' ? 'to the driver' : 'at pickup'}.{forWhen}
          </p>
        </>
      )}
      {unreachable && !done && (
        <p className="shop-banner shop-banner-warn" role="alert">
          We cannot reach the shop right now. Still trying. {call}
        </p>
      )}
      {done && (
        <button type="button" className="shop-btn shop-btn-main" onClick={onNew}>
          Start a new order
        </button>
      )}
    </main>
  );
}
