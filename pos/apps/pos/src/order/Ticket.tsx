import type { OrderSnapshot } from '@cassidys/contracts';
import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from '@cassidys/ui';
import { formatPhoneForDisplay } from '@cassidys/domain';
import { formatShopDateTime, rememberShopTimeZone } from '../shell/shopTime';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed } from '../sync/localOrder';
import { money } from './menuView';
import type { TicketLineView, TicketSpecial } from './ticketView';
import { OrderActions } from './OrderActions';
import { useRowsBelow } from './useRowsBelow';
import './ticket-lines.css';
import './lunch/lunch.css';

export interface TicketProps {
  order: LocalOrder;
  lines: TicketLineView[];
  /** The line being built on the work area (the pizza builder), highlighted at the end. */
  draft?: TicketLineView | undefined;
  /** The line open in the builder for a change: marked on the ticket while it is open. */
  selectedLineId?: string | null | undefined;
  busy: boolean;
  /** The order was sent already: changes are revisions, Esc is Done, cancelling needs a reason. */
  sent: boolean;
  onLine: (lineId: string) => void;
  /**
   * The bin at the end of a line (owner, 2026-11-14: "a clear way to cancel an item"): takes
   * that one line off, as Remove in the builder does. Absent: no bin on the lines.
   */
  onRemoveLine?: ((lineId: string, name: string) => void) | undefined;
  /** The bin on the pizza being built: throws away that pizza (or line) only, never the order. */
  onRemoveDraft?: (() => void) | undefined;
  /**
   * The specials on the order (wave 21, the lunch specials): their lines grouped under the
   * special's name, then the hub's saving. A line of a special has no bin of its own.
   */
  specials?: TicketSpecial[] | undefined;
  /** The bin on a special: the whole special off, in one change. */
  onRemoveSpecial?: ((special: TicketSpecial) => void) | undefined;
  onToggleComplimentary: (ruleId: string, declined: boolean) => void;
  onNote: () => void;
  onCustomer?: (() => void) | undefined;
  onHistory?: (() => void) | undefined;
  onDelivery?: (() => void) | undefined;
  /** A pickup order becomes delivery in one tap (orders start as pickup, POS_LAYOUT.md). */
  onChangeToDelivery?: (() => void) | undefined;
  /** Finish & pay: the finish steps, then the Finish & pay sheet (wave 17). */
  onSend: () => void;
  /** Take a card payment on the reader; absent when the order cannot be paid by card now. */
  onPayCard?: (() => void) | undefined;
  /** The pay buttons record Cash or Credit (ADR-0014) instead of driving a card reader. */
  recordsPayments?: boolean | undefined;
  /** Open the record of what was paid, to undo a wrong one (M6-T06b). */
  onPaymentRecord?: (() => void) | undefined;
  /** Refund a card payment (M6-T09); absent unless the order was paid and cards are on. */
  onRefundCard?: (() => void) | undefined;
  onDone: () => void;
  onDiscard: () => void;
  onCancelOrder: () => void;
  /** Shown under the header (an AI phone order's caller, M7-T05). */
  notice?: ReactNode;
  /** The SP-1 order screen puts the order's buttons in the action corner instead. */
  actionsInCorner?: boolean | undefined;
  /**
   * False while the cashier has not said pickup, delivery or dine-in yet (it is asked when
   * the order is finished, Q-67): the head says so instead of showing a type nobody chose.
   */
  typeChosen?: boolean | undefined;
  /**
   * Finish & pay stays live although the hub cannot price the order yet: a delivery draft
   * with no address, whose Finish order step is where it is fixed or changed to pickup.
   */
  finishOpen?: boolean | undefined;
}

const TYPE_LABEL: Readonly<Record<OrderSnapshot['fulfillment']['type'], string>> = {
  DELIVERY: 'Delivery',
  PICKUP: 'Pickup',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

/** Shown on a sent ticket so nobody collects twice; UNPAID shows nothing. */
const PAYMENT_WORD: Readonly<Partial<Record<OrderSnapshot['paymentStatus'], string>>> = {
  PAID: 'paid',
  PARTIALLY_PAID: 'partly paid',
  COMPED: 'comped',
  REFUNDED: 'refunded',
  PARTIALLY_REFUNDED: 'partly refunded',
  DISPUTED: 'disputed',
};

const STATUS_WORD: Readonly<Record<string, string>> = {
  ACCEPTED: 'accepted',
  IN_PRODUCTION: 'in the kitchen',
  READY: 'ready',
};

/**
 * The always-visible right panel: lines, discounts, totals, free items, the
 * note, and the actions. Prices come from the hub's snapshot; while a change
 * waits in the terminal outbox the line shows without one and the totals
 * step aside (the terminal never prices, ADR-0004).
 */
type TicketAddress = NonNullable<NonNullable<OrderSnapshot['customer']>['address']>;

/** D-5: the address as one line: "12 Main St Apt 4, Springfield, CA 90000". */
export function addressLine(address: TicketAddress): string {
  const street = [address.line1, address.line2].filter((part) => part).join(' ');
  return `${street}, ${address.city}, ${address.region} ${address.postalCode}`;
}

export function Ticket({
  order,
  lines,
  draft,
  selectedLineId,
  busy,
  sent,
  onLine,
  onRemoveLine,
  onRemoveDraft,
  specials = [],
  onRemoveSpecial,
  onToggleComplimentary,
  onNote,
  onCustomer,
  onHistory,
  onDelivery,
  onChangeToDelivery,
  onSend,
  onPayCard,
  recordsPayments = false,
  onPaymentRecord,
  onRefundCard,
  onDone,
  onDiscard,
  onCancelOrder,
  actionsInCorner = false,
  typeChosen = true,
  finishOpen = false,
  notice,
}: TicketProps) {
  const { fulfillment } = order;
  const confirmed = isConfirmed(order);
  const [body, below] = useRowsBelow<HTMLDivElement>('.pos-ticket-lines > li');
  rememberShopTimeZone(order.snapshot?.promise?.timeZone);
  const quote = order.snapshot?.quote;
  const status = order.snapshot?.fulfillmentStatus;
  const payment = order.snapshot?.paymentStatus;
  // Typed by staff: shown as text only (React escapes it), trimmed.
  const orderNote = fulfillment.note?.trim() ?? '';
  const specialOf = new Map(specials.flatMap((s) => s.lineIds.map((id) => [id, s] as const)));
  /** A special's saving shows in its group, so the totals do not list it again. */
  const shownInGroup = new Set(
    specials.flatMap((s) => (s.saving === undefined ? [] : [s.saving.id])),
  );
  /**
   * One ticket row. A line of a special has no bin of its own (the special's bin takes the
   * whole special off) and, being changed in the builder, no draft bin either.
   */
  const row = (line: TicketLineView, own: boolean) =>
    draft?.lineId === line.lineId ? (
      <DraftRow
        key={line.lineId}
        draft={draft}
        verb="Being changed"
        busy={busy}
        onRemove={own ? onRemoveDraft : undefined}
      />
    ) : (
      <li
        key={line.lineId}
        className={
          own && onRemoveLine !== undefined ? 'pos-ticket-entry pos-ticket-removable' : undefined
        }
      >
        <button
          type="button"
          className={
            selectedLineId === line.lineId
              ? 'pos-ticket-line pos-ticket-line-selected ui-target'
              : 'pos-ticket-line ui-target'
          }
          aria-current={selectedLineId === line.lineId ? 'true' : undefined}
          onClick={() => {
            onLine(line.lineId);
          }}
        >
          <span className="pos-ticket-qty">{line.quantity} ×</span>
          <span className="pos-ticket-name">
            {line.name}
            <LineDetail line={line} />
            <LineNote line={line} />
          </span>
          <span className="pos-ticket-cents">
            {line.priced === undefined ? (
              <span aria-label="price pending">—</span>
            ) : (
              money(line.priced.extendedCents)
            )}
          </span>
        </button>
        {own && onRemoveLine !== undefined && (
          <RemoveButton
            name={line.name}
            busy={busy}
            onRemove={() => {
              onRemoveLine(line.lineId, line.name);
            }}
          />
        )}
      </li>
    );
  return (
    <aside className="pos-ticket" aria-label="Ticket">
      <header className="pos-ticket-head">
        {/* One row at the ticket's narrowest width (wave 18): the buttons keep their size and
            the words about the order give way, cut short with an ellipsis, never wrapped. */}
        <div className="pos-ticket-head-row">
          {fulfillment.type === 'DELIVERY' && onDelivery && (
            <Button variant="ghost" onClick={onDelivery} aria-label="Delivery details">
              Delivery details
            </Button>
          )}
          <span className="pos-ticket-head-what">
            {fulfillment.type === 'DELIVERY' && onDelivery ? null : typeChosen || sent ? (
              <strong>{TYPE_LABEL[fulfillment.type]}</strong>
            ) : (
              <strong>New order</strong>
            )}
            {fulfillment.tableNumber !== undefined && (
              <span> · table {fulfillment.tableNumber}</span>
            )}
            {fulfillment.scheduledAt !== undefined && <span> · scheduled</span>}
            {sent && status !== undefined && (
              <span className="pos-ticket-sent">
                {' '}
                · {STATUS_WORD[status] ?? status.toLowerCase()}
              </span>
            )}
            {sent && payment !== undefined && PAYMENT_WORD[payment] !== undefined && (
              <span className={`pos-ticket-paid pos-ticket-paid-${payment.toLowerCase()}`}>
                {' '}
                · {PAYMENT_WORD[payment]}
              </span>
            )}
          </span>
          {(typeChosen || sent) &&
            fulfillment.type === 'PICKUP' &&
            fulfillment.scheduledAt === undefined &&
            onChangeToDelivery && (
              <Button
                variant="ghost"
                disabled={busy}
                aria-label="Change to delivery"
                onClick={onChangeToDelivery}
              >
                Delivery
              </Button>
            )}
          {/* Owner, 2026-11-13: "a comment button or something for people to leave notes". */}
          <Button
            variant="ghost"
            className="pos-ticket-note-open"
            onClick={onNote}
            aria-label="Order note"
            icon={<NotePicture />}
          >
            Order note
          </Button>
        </div>
        {/* Under the row, so it is never the part cut short. */}
        {order.queued > 0 && (
          <span className="pos-ticket-pending" role="status">
            {order.queued} {order.queued === 1 ? 'change' : 'changes'} waiting for the hub
          </span>
        )}
      </header>
      {/* Only the middle scrolls: the header, totals and Finish & pay always stay in view. */}
      <div className="pos-ticket-body" ref={body}>
        {notice}
        {onCustomer && (
          <div className="pos-ticket-customer">
            {/* D-5: the name and Order history side by side, the address on one line: a
                long name and a three-line address used to leave room for one item. */}
            <div className="pos-ticket-customer-row">
              <Button
                variant="secondary"
                disabled={busy}
                onClick={onCustomer}
                aria-label={
                  order.typedCustomer
                    ? `Customer: ${order.typedCustomer.name}`
                    : order.snapshot?.customer
                      ? `Customer: ${order.snapshot.customer.name}`
                      : 'Add customer'
                }
              >
                {/* Two lines at most: a very long name is cut with "…", whole in the sheet. */}
                <span className="pos-ticket-customer-name">
                  {order.typedCustomer?.name ?? order.snapshot?.customer?.name ?? 'Add customer'}
                </span>
              </Button>
              {onHistory && (
                <Button
                  variant="secondary"
                  disabled={busy || order.customerSelectionPending}
                  onClick={onHistory}
                >
                  Order history
                </Button>
              )}
            </div>
            {order.typedCustomer && (
              // Q-94: typed while the hub was away. No file is shown: there is none yet.
              <span className="pos-ticket-customer-line">
                {order.typedCustomer.phone} · typed, the hub finds or makes the file
              </span>
            )}
            {order.customerSelectionPending && (
              <p role="status">Customer change waiting for the hub</p>
            )}
            {order.snapshot?.customer && !order.typedCustomer && (
              <>
                {order.customerSelectionPending && <small>Last confirmed details:</small>}
                {order.snapshot.customer.phone && (
                  <span>{formatPhoneForDisplay(order.snapshot.customer.phone.number)}</span>
                )}
                {order.snapshot.customer.address && (
                  // One line each, cut with "…" when long; the whole address is in the
                  // customer sheet and on the delivery step.
                  <>
                    <span
                      className="pos-ticket-customer-line"
                      title={addressLine(order.snapshot.customer.address)}
                    >
                      {addressLine(order.snapshot.customer.address)}
                    </span>
                    {order.snapshot.customer.address.instructions && (
                      <small className="pos-ticket-customer-line">
                        {order.snapshot.customer.address.instructions}
                      </small>
                    )}
                  </>
                )}
                {order.snapshot.customer.flags.length > 0 && (
                  <strong className="pos-customer-flags">
                    {order.snapshot.customer.flags
                      .map((f) => (f === 'VIP' ? 'VIP' : 'No delivery'))
                      .join(' · ')}
                  </strong>
                )}
              </>
            )}
          </div>
        )}
        {confirmed && order.snapshot?.promise && (
          <p className="pos-ticket-note">
            {order.snapshot.promise.basis === 'SCHEDULED' ? 'Scheduled for:' : 'Estimated by:'}{' '}
            {formatShopDateTime(order.snapshot.promise.promisedAt, order.snapshot.promise.timeZone)}
          </p>
        )}
        {orderNote !== '' && (
          <button
            type="button"
            className="pos-ticket-note pos-ticket-note-saved ui-target"
            onClick={onNote}
          >
            <span className="pos-ticket-note-label">Order note:</span>{' '}
            <span className="pos-ticket-note-text">“{orderNote}”</span>
          </button>
        )}
        <ol className="pos-ticket-lines">
          {lines.length === 0 && draft === undefined && (
            <li className="pos-muted">Nothing on the ticket yet.</li>
          )}
          {lines.map((line) => {
            const special = specialOf.get(line.lineId);
            if (special === undefined) return row(line, true);
            // A special shows once, where its first line is: its name, its lines, its saving.
            if (special.lineIds[0] !== line.lineId) return null;
            const members = special.lineIds
              .map((id) => lines.find((l) => l.lineId === id))
              .filter((l): l is TicketLineView => l !== undefined);
            return (
              <li key={special.key} className="pos-ticket-special">
                <div
                  className="pos-ticket-special-head"
                  role="group"
                  aria-label={`Special: ${special.name}`}
                >
                  <span className="pos-ticket-special-name">{special.name}</span>
                  {onRemoveSpecial !== undefined && (
                    <RemoveButton
                      name={special.name}
                      busy={busy}
                      onRemove={() => {
                        onRemoveSpecial(special);
                      }}
                    />
                  )}
                </div>
                <ol className="pos-ticket-special-lines">{members.map((m) => row(m, false))}</ol>
                {confirmed && special.saving !== undefined && (
                  <p className="pos-ticket-special-saving">
                    <span>Special saving</span>
                    <span>{money(special.saving.cents)}</span>
                  </p>
                )}
              </li>
            );
          })}
          {draft !== undefined && !lines.some((line) => line.lineId === draft.lineId) && (
            <DraftRow draft={draft} verb="Being added" busy={busy} onRemove={onRemoveDraft} />
          )}
        </ol>
        {below > 0 && (
          // D-5: a small line at the foot of the list while there is more to scroll to. Not
          // a button: a touch on it scrolls the list under it.
          <p className="pos-ticket-more">{below} more below</p>
        )}
      </div>
      {confirmed && quote?.ok ? (
        <dl className="pos-ticket-totals">
          {quote.adjustments
            .filter((a) => !shownInGroup.has(a.id))
            .map((a) => (
              <div key={a.id} className="pos-ticket-row">
                <dt>{a.label}</dt>
                <dd>{money(a.cents)}</dd>
              </div>
            ))}
          {quote.complimentary.map((c) => (
            <div key={c.ruleId} className="pos-ticket-row">
              <dt>
                {c.declined
                  ? `No ${c.label.toLowerCase()}`
                  : `Free: ${String(c.quantity)} × ${c.label}`}
              </dt>
              <dd>
                <Button
                  variant="ghost"
                  onClick={() => {
                    onToggleComplimentary(c.ruleId, !c.declined);
                  }}
                >
                  {c.declined ? 'Add back' : `No ${c.label.toLowerCase()}`}
                </Button>
              </dd>
            </div>
          ))}
          <div className="pos-ticket-row">
            <dt>Subtotal</dt>
            <dd>{money(quote.subtotalCents - quote.discountCents)}</dd>
          </div>
          {quote.fees.map((f) => (
            <div key={f.label} className="pos-ticket-row">
              <dt>{f.label}</dt>
              <dd>{money(f.cents)}</dd>
            </div>
          ))}
          <div className="pos-ticket-row">
            <dt>Tax</dt>
            <dd>{money(quote.taxCents)}</dd>
          </div>
          <div className="pos-ticket-row pos-ticket-total">
            <dt>Total</dt>
            <dd>{money(quote.totalCents)}</dd>
          </div>
        </dl>
      ) : confirmed && quote && !quote.ok ? (
        <div className="pos-ticket-totals" role="alert">
          <strong>Price not ready</strong>
          {quote.errors.map((error, index) => (
            <p key={index}>{error.message}</p>
          ))}
        </div>
      ) : (
        <p className="pos-ticket-totals pos-muted" role="status">
          Totals come from the hub, which is not answering. The order is saved on this terminal and
          priced when the hub is back.
        </p>
      )}
      {!actionsInCorner && (
        <OrderActions
          busy={busy}
          sent={sent}
          canSend={lines.length > 0 && (quote === undefined || quote.ok || finishOpen)}
          onSend={onSend}
          onPayCard={onPayCard}
          recordsPayments={recordsPayments}
          onPaymentRecord={onPaymentRecord}
          onRefundCard={onRefundCard}
          onDone={onDone}
          onDiscard={onDiscard}
          onCancelOrder={onCancelOrder}
        />
      )}
    </aside>
  );
}

/** A printed ticket lists each change on its own line under the item ("no onions", "extra cheese (left)"). */
/** The pizza being built: a new one at the bottom, an edited one in its line's place. */
function DraftRow({
  draft,
  verb,
  busy,
  onRemove,
}: {
  draft: TicketLineView;
  verb: 'Being added' | 'Being changed';
  busy: boolean;
  onRemove?: (() => void) | undefined;
}) {
  // Keep it in sight as it changes: on a long ticket it would sit below the fold.
  const ref = useRef<HTMLLIElement>(null);
  const shown = `${String(draft.quantity)} ${draft.name} ${draft.modifiers}`;
  useEffect(() => {
    const row = ref.current;
    // jsdom has no scrollIntoView.
    if (row !== null && typeof row.scrollIntoView === 'function')
      row.scrollIntoView({ block: 'nearest' });
  }, [shown]);
  // A line being changed is the one open in the builder: marked as the current one.
  const changing = verb === 'Being changed';
  const classes = [
    'pos-ticket-draft',
    ...(changing ? ['pos-ticket-line-selected'] : []),
    ...(onRemove === undefined ? [] : ['pos-ticket-removable']),
  ].join(' ');
  return (
    <li
      ref={ref}
      className={classes}
      aria-label={`${verb}: ${draft.name}`}
      aria-current={changing ? 'true' : undefined}
    >
      <span className="pos-ticket-qty">{draft.quantity} ×</span>
      <span className="pos-ticket-name">
        {draft.name}
        <LineDetail line={draft} />
        <LineNote line={draft} />
      </span>
      <span className="pos-ticket-cents">
        {draft.priced === undefined ? (
          <span aria-label="price pending">—</span>
        ) : (
          money(draft.priced.extendedCents)
        )}
      </span>
      {onRemove !== undefined && <RemoveButton name={draft.name} busy={busy} onRemove={onRemove} />}
    </li>
  );
}

/**
 * The bin at the right end of a ticket row: one line off, nothing else. A sibling of the
 * row's own button (a button inside a button is not allowed), so a tap here never opens the
 * line; the propagation stop keeps it that way if the row ever listens on the list item.
 */
function RemoveButton({
  name,
  busy,
  onRemove,
}: {
  name: string;
  busy: boolean;
  onRemove: () => void;
}) {
  return (
    <button
      type="button"
      className="pos-ticket-remove ui-target"
      aria-label={`Remove ${name}`}
      title={`Remove ${name}`}
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation();
        onRemove();
      }}
    >
      <BinPicture />
    </button>
  );
}

/** A bin, drawn here like the note picture (no image file needed). */
function BinPicture() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 7h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M9 7V4h6v3" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M6 7l1 13h10l1-13" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** A pizza shows its recipe and changes; any other line keeps the kitchen words. */
function LineDetail({ line }: { line: TicketLineView }) {
  const blocks = line.detail;
  if (
    blocks === undefined ||
    blocks.every((b) => b.ingredients.length === 0 && b.changes.length === 0)
  )
    return <Mods text={line.modifiers} />;
  return (
    <small className="pos-ticket-detail">
      {blocks.map((b, i) => (
        <span key={`${String(i)}:${b.heading ?? ''}`} className="pos-ticket-block">
          {b.heading !== undefined && (
            <strong className="pos-ticket-block-head">{b.heading}</strong>
          )}
          {/* Owner, 2026-11-13: one ingredient per line, in recipe order, not a box of text. */}
          {b.ingredients.map((name, j) => (
            <span key={`${String(j)}:${name}`} className="pos-ticket-recipe">
              {name}
            </span>
          ))}
          {b.changes.map((c, j) => (
            <span key={`${String(j)}:${c.text}`} className="pos-ticket-change">
              {c.sign === '' ? c.text : `${c.sign} ${c.text}`}
              {c.cents !== undefined && ` ${money(c.cents)}`}
            </span>
          ))}
        </span>
      ))}
    </small>
  );
}

/** The line's note under its changes, as plain text (React escapes it; never markup). */
function LineNote({ line }: { line: TicketLineView }) {
  const note = line.note?.trim() ?? '';
  if (note === '') return null;
  return <small className="pos-ticket-line-note">Note: {note}</small>;
}

/** A note on a card, drawn here so the button reads at a glance (no image file needed). */
function NotePicture() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 3h10l4 4v14H5z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M8 11h8M8 15h8M8 7h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function Mods({ text }: { text: string }) {
  if (text === '') return null;
  return (
    <small className="pos-ticket-mods">
      {text.split(', ').map((mod, i) => (
        <span key={`${String(i)}:${mod}`}>{mod}</span>
      ))}
    </small>
  );
}
