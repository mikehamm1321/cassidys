import type { KitchenTicket } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { age, LATE_MINUTES, WARN_MINUTES } from './age';

/** R-08: a change after the kitchen started is acknowledged ("Got it") before bumping. */
export const needsAck = (t: Pick<KitchenTicket, 'kind' | 'status'>): boolean =>
  t.kind === 'MODIFIED' && t.status === 'QUEUED';

function Instructions({
  kitchen,
}: {
  kitchen: KitchenTicket['order']['lines'][number]['kitchen'];
}) {
  return (
    <>
      <ul>
        {kitchen.modifiers.map((m, i) => (
          <li key={i} className={m.action === 'REMOVE' ? 'kds-critical' : ''}>
            {/* The hub's label already says NO / XTRA / SUB, as the printed ticket does. */}
            {`${m.portion} · ${m.label}`}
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
  const aging = age(Date.parse(t.firedAt), now, WARN_MINUTES, LATE_MINUTES);
  const terminal = t.status === 'DONE' || t.status === 'CANCELLED';
  return (
    <article
      className={`kds-ticket ${terminal ? 'kds-finished' : `kds-${aging.tone}`} ${selected ? 'kds-selected' : ''}`}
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
      <div
        className="kds-details"
        role="region"
        aria-label={`Ticket details #${t.order.displayNumber}`}
        tabIndex={0}
      >
        <p className={t.kind !== 'ORIGINAL' ? 'kds-critical' : ''}>
          {t.kind} · revision {t.revision}
        </p>
        <p>
          {t.order.fulfillment.type.replaceAll('_', ' ')}
          {t.order.fulfillment.tableNumber ? ` · Table ${t.order.fulfillment.tableNumber}` : ''}
        </p>
        <strong>{terminal ? t.status : `${aging.label} · ${aging.minutes} min`}</strong>
        {t.status === 'IN_PROGRESS' && <p>In progress</p>}
        {t.promisedAt && (
          <p>
            Promised{' '}
            {new Date(t.promisedAt).toLocaleTimeString([], {
              hour: 'numeric',
              minute: '2-digit',
              ...(t.timeZone ? { timeZone: t.timeZone } : {}),
            })}
          </p>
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
                  {line.action} · {line.quantity} × {line.kitchen.name}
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
              <h3>
                {line.quantity} × {line.kitchen.name}
              </h3>
              <Instructions kitchen={line.kitchen} />
            </div>
          ))}
          {t.order.lines.length === 0 && <p>No items remain for this station.</p>}
          {t.order.complimentary.map((line) => (
            <p key={line.ruleId}>
              {line.declined ? 'NO ' : ''}
              {line.quantity} × {line.label} · order context
            </p>
          ))}
        </section>
      </div>
      <small>Scroll ticket for full instructions</small>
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
