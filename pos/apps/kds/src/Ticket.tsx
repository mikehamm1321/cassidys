import type { KitchenTicket } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { age, LATE_MINUTES, WARN_MINUTES } from './age';
import { useScrolls } from './useScrolls';
import {
  ageText,
  CHANGE_WORDS,
  FULFILLMENT_WORDS,
  MODIFIER_ACTION_DRAWN_AS_REMOVAL,
  modifierText,
  TICKET_KIND_WORDS,
  TICKET_STATUS_WORDS,
} from './wording';

/** R-08: a change after the kitchen started is acknowledged ("Got it") before bumping. */
export const needsAck = (t: Pick<KitchenTicket, 'kind' | 'status'>): boolean =>
  t.kind === 'MODIFIED' && t.status === 'QUEUED';

/** A3-07: a cancelled ticket no cook has acknowledged yet stays in place and says STOP. */
export const cancelUnseen = (t: Pick<KitchenTicket, 'status' | 'acknowledgedAt'>): boolean =>
  t.status === 'CANCELLED' && !t.acknowledgedAt;

/** A3-01: when the order first reached this station; an older hub sends only firedAt. */
export const firstFired = (t: Pick<KitchenTicket, 'firedAt' | 'firstFiredAt'>): string =>
  t.firstFiredAt ?? t.firedAt;

const clock = (at: string, timeZone?: string) =>
  new Date(at).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  });

function Instructions({
  kitchen,
}: {
  kitchen: KitchenTicket['order']['lines'][number]['kitchen'];
}) {
  return (
    <>
      <ul>
        {kitchen.modifiers.map((m, i) => (
          <li key={i} className={MODIFIER_ACTION_DRAWN_AS_REMOVAL[m.action] ? 'kds-critical' : ''}>
            {/* The hub's label already says NO / XTRA / SUB, as the printed ticket does. */}
            {modifierText(m.portion, m.label)}
          </li>
        ))}
      </ul>
      {kitchen.note && <p className="kds-critical">{kitchen.note}</p>}
    </>
  );
}
export function Ticket({
  ticket: t,
  now,
  selected,
  disabled,
  allowed,
  select,
  action,
}: {
  ticket: KitchenTicket;
  now: number;
  selected: boolean;
  disabled: boolean;
  allowed: boolean;
  select: () => void;
  action: (name: 'START' | 'BUMP' | 'RECALL') => void;
}) {
  const [details, scrolls] = useScrolls<HTMLDivElement>();
  // An edited order keeps its real age: aged from its first send, not from the change.
  const aging = age(Date.parse(firstFired(t)), now, WARN_MINUTES, LATE_MINUTES);
  const terminal = t.status === 'DONE' || t.status === 'CANCELLED';
  const stop = cancelUnseen(t);
  return (
    <article
      className={`kds-ticket ${stop ? 'kds-cancelled' : terminal ? 'kds-finished' : `kds-${aging.tone}`} ${selected ? 'kds-selected' : ''}`}
      aria-label={`Order #${t.order.displayNumber}`}
      id={`kds-${t.id}`}
      tabIndex={-1}
    >
      <h2 aria-label={`Order #${t.order.displayNumber}`}>
        <Button
          variant={selected ? 'primary' : 'secondary'}
          onClick={select}
          aria-pressed={selected}
          aria-label={`Select #${t.order.displayNumber}`}
        >
          Order #{t.order.displayNumber}
        </Button>
      </h2>
      {/* Outside the scrolling part: always seen from across the room. */}
      <div className="kds-flags">
        {stop && <strong className="kds-badge kds-badge-stop">STOP — CANCELLED</strong>}
        {TICKET_KIND_WORDS[t.kind] !== '' && t.status !== 'CANCELLED' && (
          <strong className="kds-badge kds-badge-changed">{TICKET_KIND_WORDS[t.kind]}</strong>
        )}
        <strong className={`kds-badge ${terminal ? '' : `kds-badge-${aging.tone}`}`}>
          {terminal
            ? TICKET_STATUS_WORDS[t.status]
            : `${aging.tone === 'late' ? '⚠ ' : ''}${aging.label} · ${ageText(aging.minutes)}`}
        </strong>
      </div>
      <div
        ref={details}
        className="kds-details"
        role="region"
        aria-label={`Ticket details #${t.order.displayNumber}`}
        tabIndex={0}
      >
        <p>
          {FULFILLMENT_WORDS[t.order.fulfillment.type]}
          {t.order.fulfillment.tableNumber ? ` · Table ${t.order.fulfillment.tableNumber}` : ''}
        </p>
        {t.status === 'IN_PROGRESS' && <p>{TICKET_STATUS_WORDS.IN_PROGRESS}</p>}
        {t.promisedAt && <p>Promised {clock(t.promisedAt, t.timeZone)}</p>}
        {t.kind === 'MODIFIED' && firstFired(t) !== t.firedAt && (
          <p>Changed at {clock(t.firedAt, t.timeZone)}</p>
        )}
        {t.order.fulfillment.note && <p className="kds-critical">{t.order.fulfillment.note}</p>}
        {t.kind === 'MODIFIED' && (
          <section aria-label="Changes">
            <h3>Changes</h3>
            {t.changes.length === 0 && (
              <p>Note or complimentary items changed. Check current instructions below.</p>
            )}
            {t.changes.map((line) => (
              <div key={line.lineId}>
                <p className="kds-critical">
                  {CHANGE_WORDS[line.action]} · {line.quantity} × {line.kitchen.name}
                </p>
                <Instructions kitchen={line.kitchen} />
              </div>
            ))}
          </section>
        )}
        <section aria-label="Current instructions">
          <h3>{t.status === 'CANCELLED' ? 'Stop making' : 'Current instructions'}</h3>
          {t.order.lines.map((line) => (
            <div key={line.lineId}>
              {/* D-11: what to make reads from across the kitchen, as large as the number. */}
              <h3 className="kds-food">
                {line.quantity} × {line.kitchen.name}
              </h3>
              <Instructions kitchen={line.kitchen} />
            </div>
          ))}
          {t.order.lines.length === 0 && <p>No items remain for this station.</p>}
          {t.order.complimentary.map((line) => (
            <p key={line.ruleId}>
              {line.declined ? 'NO ' : ''}
              {line.quantity} × {line.label} (free with the order)
            </p>
          ))}
        </section>
      </div>
      {scrolls && <small>Scroll ticket for full instructions</small>}
      {allowed && stop && (
        <div className="kds-actions">
          <p className="kds-critical">Stop making it, then tap Got it</p>
          <Button
            variant="primary"
            disabled={disabled}
            onClick={() => {
              action('START');
            }}
            aria-label={`Got it #${t.order.displayNumber}`}
          >
            Got it
          </Button>
        </div>
      )}
      {allowed && t.status !== 'CANCELLED' && (
        <div className="kds-actions">
          {t.status === 'QUEUED' && (
            <Button
              disabled={disabled}
              onClick={() => {
                action('START');
              }}
              aria-label={`${needsAck(t) ? 'Got it' : 'Start'} #${t.order.displayNumber}`}
            >
              {needsAck(t) ? 'Got it' : 'Start'}
            </Button>
          )}
          {needsAck(t) && <p className="kds-critical">Read the changes, then tap Got it</p>}
          <Button
            variant="primary"
            disabled={disabled || needsAck(t)}
            onClick={() => {
              action(t.status === 'DONE' ? 'RECALL' : 'BUMP');
            }}
            aria-label={`${t.status === 'DONE' ? 'Recall' : 'Bump'} #${t.order.displayNumber}`}
          >
            {t.status === 'DONE' ? 'Recall' : 'Bump'}
          </Button>
        </div>
      )}
    </article>
  );
}
