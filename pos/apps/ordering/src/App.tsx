import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CartLine, OnlineOrderStatusView, QuoteResult } from '@cassidys/contracts';
import {
  getMenu,
  getOrder,
  getQuote,
  getStore,
  placeOrder,
  ServiceError,
  type Cart,
  type StoreInfo,
} from './api';
import {
  canHalve,
  describeChoices,
  fromCents,
  groupsOf,
  includedOf,
  initialSelection,
  lineTitle,
  missing,
  money,
  optionsFor,
  sections,
  setPortion,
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

interface Placed {
  orderId: string;
  statusToken: string;
}
interface SavedCart {
  lines: CartLine[];
  couponCodes: string[];
}

function load(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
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

const CLOSED_WORDS: Record<Exclude<StoreInfo['reason'], 'OK'>, string> = {
  NO_MENU: 'Online ordering is not open yet.',
  HUB_SILENT: 'We cannot reach the shop right now, so we are not taking online orders.',
  PAUSED: 'The shop is not taking online orders right now.',
};

export function App() {
  const [store, setStore] = useState<StoreInfo | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedCart>(
    () => (load(CART_KEY) as SavedCart | null) ?? { lines: [], couponCodes: [] },
  );
  const [placed, setPlaced] = useState<Placed | null>(() => load(ORDER_KEY) as Placed | null);
  const [view, setView] = useState<'menu' | 'cart'>('menu');
  const [choosing, setChoosing] = useState<MenuItem | null>(null);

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
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, [refreshStore]);
  // The menu is read whenever the shop has one; a shop that is closed still shows it.
  const hasMenu = store !== null && store.reason !== 'NO_MENU';
  useEffect(() => {
    if (!hasMenu || menu !== null) return;
    getMenu().then(
      (m) => {
        setMenu(m.document);
      },
      () => undefined,
    );
  }, [hasMenu, menu]);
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
        <div>
          <p className="shop-name">{store?.name ?? "Cassidy's Pizza"}</p>
          <p className="shop-sub">Order online · pick up at the shop · pay at pickup</p>
        </div>
        {phone !== null && (
          <a className="shop-call" href={`tel:${phone.replace(/[^\d+]/g, '')}`}>
            Call {phone}
          </a>
        )}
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
      ) : menu === null ? (
        <p className="shop-muted" role="status">
          {store === null ? 'Loading…' : store.reason === 'NO_MENU' ? '' : 'Loading the menu…'}
        </p>
      ) : (
        <>
          <MenuView
            menu={menu}
            onPick={(item) => {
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
          menu={menu}
          item={choosing}
          open={open}
          onClose={() => {
            setChoosing(null);
          }}
          onAdd={(line) => {
            setSaved((s) => ({ ...s, lines: [...s.lines, line] }));
            setChoosing(null);
          }}
        />
      )}
    </div>
  );
}

function MenuView({ menu, onPick }: { menu: Menu; onPick: (item: MenuItem) => void }) {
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
                  disabled={!item.available}
                  onClick={() => {
                    onPick(item);
                  }}
                >
                  <span className="shop-item-name">{item.name}</span>
                  <span className="shop-item-price">
                    {item.available
                      ? `${item.variants.length > 1 ? 'from ' : ''}${money(fromCents(item))}`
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
function useQuote(cart: Cart | null): { quote: QuoteResult | null; error: string | null } {
  const [quote, setQuote] = useState<QuoteResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = cart === null ? '' : JSON.stringify(cart);
  useEffect(() => {
    if (cart === null || cart.lines.length === 0) {
      setQuote(null);
      setError(null);
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      getQuote(cart).then(
        (q) => {
          if (stale) return;
          setQuote(q);
          setError(null);
        },
        (e: unknown) => {
          if (stale) return;
          setQuote(null);
          setError(e instanceof ServiceError ? e.message : 'Something went wrong.');
        },
      );
    }, 200);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // Runs when the cart's content (`key`) changes, not its identity.
  }, [key]);
  return { quote, error };
}

function ItemSheet({
  menu,
  item,
  open,
  onClose,
  onAdd,
}: {
  menu: Menu;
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
  // Priced by the shop as it is built, once every required choice is made.
  const { quote, error } = useQuote(
    open && open_.length === 0
      ? { lines: [line], couponCodes: [], declinedComplimentary: [] }
      : null,
  );
  const priced = quote?.ok === true ? quote.lines[0] : undefined;
  const refusal = quote?.ok === false ? (quote.errors[0]?.message ?? null) : error;
  const included = includedOf(menu, item);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  return (
    <div className="shop-sheet-back">
      <div className="shop-sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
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
                        checked={v.id === variant.id}
                        onChange={() => {
                          setSelection((s) => withVariant(menu, item, s, v.id));
                        }}
                      />
                      <span>
                        {v.name} <small>{money(v.priceCents)}</small>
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
                      checked={!selection.removed.includes(m.id)}
                      onChange={() => {
                        setSelection((s) => ({
                          ...s,
                          removed: s.removed.includes(m.id)
                            ? s.removed.filter((id) => id !== m.id)
                            : [...s.removed, m.id],
                        }));
                      }}
                    />
                    <span>{m.name}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {groupsOf(menu, item).map((group) => {
            const options = optionsFor(menu, item, variant, group);
            if (options.length === 0) return null;
            const picks = selection.picks[group.id] ?? [];
            const one = group.maxSelect === 1;
            const full = group.maxSelect !== null && picks.length >= group.maxSelect;
            return (
              <fieldset key={group.id}>
                <legend>
                  {group.name}
                  <small>
                    {group.minSelect > 0
                      ? ' · choose one'
                      : one
                        ? ' · optional'
                        : group.maxSelect !== null
                          ? ` · up to ${String(group.maxSelect)}`
                          : ' · add any'}
                  </small>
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
              ? `Add to order · ${money(priced.extendedCents)}`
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
  phone,
  onBack,
  onChange,
  onPlaced,
}: {
  /** Null only until the menu has loaded: lines then show without their names. */
  menu: Menu | null;
  cart: Cart;
  open: boolean;
  phone: string | null;
  onBack: () => void;
  onChange: (next: SavedCart) => void;
  onPlaced: (placed: Placed) => void;
}) {
  const { quote, error } = useQuote(cart);
  const [name, setName] = useState('');
  const [phoneText, setPhoneText] = useState('');
  const [note, setNote] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // One press of Place order, kept until the shop has answered it: a retry is the same order.
  const press = useRef<{ key: string; body: string } | null>(null);
  const e164 = toE164(phoneText);
  const ok = quote?.ok === true ? quote : null;
  const cartErrors = quote?.ok === false ? quote.errors : [];
  const set = (lines: CartLine[], couponCodes = cart.couponCodes) => {
    press.current = null;
    onChange({ lines, couponCodes });
  };

  const submit = async () => {
    if (ok === null || e164 === null || name.trim() === '' || busy) return;
    const checkout = { cart, name, phone: e164, note, expectedTotalCents: ok.totalCents };
    const body = JSON.stringify(checkout);
    if (press.current?.body !== body) press.current = { key: newId(), body };
    setBusy(true);
    setProblem(null);
    try {
      const placed = await placeOrder(checkout, press.current.key);
      onPlaced({ orderId: placed.orderId, statusToken: placed.statusToken });
    } catch (e) {
      const known = e instanceof ServiceError ? e : null;
      if (known?.code === 'PRICE_CHANGED') {
        press.current = null;
        setProblem('A price changed. Please look at the new total, then place the order again.');
        onChange({ lines: [...cart.lines], couponCodes: cart.couponCodes });
      } else if (known !== null && known.status >= 400 && known.status < 500) {
        press.current = null;
        setProblem(known.message);
      } else
        setProblem(
          `${known?.message ?? 'We could not reach the shop.'} Your order may not have gone through. Press Place order again: it will not be ordered twice.`,
        );
    } finally {
      setBusy(false);
    }
  };

  if (cart.lines.length === 0)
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
      <p className="shop-backrow">
        <button type="button" className="shop-btn" onClick={onBack}>
          Add more
        </button>
      </p>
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
        {cart.lines.map((line) => {
          const priced = ok?.lines.find((l) => l.lineId === line.lineId);
          const wrong = cartErrors.some((e) => e.lineId === line.lineId);
          return (
            <li key={line.lineId} className={wrong ? 'shop-line-wrong' : undefined}>
              <div className="shop-line-main">
                <strong>
                  {line.quantity} × {menu === null ? 'Item' : lineTitle(menu, line)}
                </strong>
                <span>{priced !== undefined ? money(priced.extendedCents) : ''}</span>
              </div>
              {menu !== null && describeChoices(menu, line) !== '' && (
                <p className="shop-muted">{describeChoices(menu, line)}</p>
              )}
              {line.note !== undefined && <p className="shop-muted">“{line.note}”</p>}
              <button
                type="button"
                className="shop-link"
                onClick={() => {
                  set(cart.lines.filter((l) => l.lineId !== line.lineId));
                }}
              >
                Remove
              </button>
            </li>
          );
        })}
      </ul>

      {ok !== null && (
        <dl className="shop-totals">
          {ok.complimentary
            .filter((c) => !c.declined && c.quantity > 0)
            .map((c) => (
              <div key={c.ruleId}>
                <dt>
                  Free: {c.quantity} × {c.label}
                </dt>
                <dd>$0.00</dd>
              </div>
            ))}
          <div>
            <dt>Subtotal</dt>
            <dd>{money(ok.subtotalCents)}</dd>
          </div>
          {ok.adjustments.map((a) => (
            <div key={a.id}>
              <dt>{a.label}</dt>
              <dd>{money(-Math.abs(a.cents))}</dd>
            </div>
          ))}
          <div>
            <dt>Tax</dt>
            <dd>{money(ok.taxCents)}</dd>
          </div>
          <div className="shop-total">
            <dt>Total, paid at pickup</dt>
            <dd>{money(ok.totalCents)}</dd>
          </div>
        </dl>
      )}

      <form
        className="shop-coupon"
        onSubmit={(e) => {
          e.preventDefault();
          const next = code.trim().toUpperCase();
          if (next !== '' && !cart.couponCodes.includes(next))
            set(cart.lines, [...cart.couponCodes, next].slice(0, 3));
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
        {cart.couponCodes.map((c) => (
          <button
            key={c}
            type="button"
            className="shop-link"
            onClick={() => {
              set(
                cart.lines,
                cart.couponCodes.filter((x) => x !== c),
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
        <h2>Pickup details</h2>
        <label className="shop-field">
          Name for the order
          <input
            type="text"
            autoComplete="name"
            required
            maxLength={80}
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
        <label className="shop-field">
          Note for the shop (optional)
          <input
            type="text"
            maxLength={300}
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
          disabled={!open || ok === null || e164 === null || name.trim() === '' || busy}
        >
          {busy
            ? 'Sending…'
            : !open
              ? 'Not taking orders now'
              : ok === null
                ? 'Place order'
                : `Place order · ${money(ok.totalCents)} at pickup`}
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
  phone,
  onNew,
}: {
  placed: Placed;
  phone: string | null;
  onNew: () => void;
}) {
  const [status, setStatus] = useState<OnlineOrderStatusView | null>(null);
  const [gone, setGone] = useState(false);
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
          if (!stopped) setStatus(s);
        },
        (e: unknown) => {
          // The shop forgets an order a day after it is closed: nothing more to show.
          if (!stopped && e instanceof ServiceError && e.status === 404) setGone(true);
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
            The shop is making it. Pay <strong>{money(status.totalCents)}</strong> when you pick it
            up.
          </p>
        </>
      ) : status.status === 'REFUSED' ? (
        <>
          <h2>The shop could not take this order</h2>
          <p>{status.refusedReason ?? call}</p>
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
            {money(status.totalCents)}, paid at pickup.
          </p>
        </>
      )}
      {done && (
        <button type="button" className="shop-btn shop-btn-main" onClick={onNew}>
          Start a new order
        </button>
      )}
    </main>
  );
}
