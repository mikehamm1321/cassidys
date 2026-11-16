import type { DispatchOrder, DriverAssignment, PlannedRun } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { formatPhoneForDisplay, phoneDialString } from '@cassidys/domain';
import { amount, destination, navigation, number } from './format';

export const notReady = (run: PlannedRun | null) => run?.stops.filter((stop) => !stop.ready) ?? [];
/** Which orders, in which drop order: a lock or a version bump alone is not news to a driver. */
export const signature = (run: PlannedRun | null) =>
  run ? `${run.shiftId}:${run.stops.map((stop) => stop.order.id).join(',')}` : null;
const spoken = (order: DispatchOrder) =>
  order.displayNumber === null ? `Order ${order.id.slice(-6)}` : `Order ${order.displayNumber}`;
function wait(run: PlannedRun) {
  const late = notReady(run);
  const [only] = late;
  return only && late.length === 1
    ? `${spoken(only.order)} is about ${run.waitMinutes} min out`
    : `The food is about ${run.waitMinutes} min out`;
}

/** The "My run" tab while nothing is on the road: the run waiting, or the place in line. */
export function NextRun({
  run,
  line,
  disabled,
  unconfirmed,
  onStart,
}: {
  run: PlannedRun | null;
  line: DriverAssignment['line'];
  disabled: boolean;
  /** A start was sent and not confirmed: the next press resends that same start. */
  unconfirmed: boolean;
  onStart: () => void;
}) {
  if (!run) {
    if (line)
      return (
        <section className="driver-line">
          <h2>
            {line.number === 1
              ? 'You are next'
              : `You are number ${line.number} of ${line.of} in line`}
          </h2>
          <p>Your next run will show up here.</p>
        </section>
      );
    return (
      <section className="driver-line">
        <h2>No run for you yet</h2>
        <p>No active run assigned.</p>
      </section>
    );
  }
  return (
    <section aria-labelledby="driver-next-heading">
      <h2 id="driver-next-heading">Your next run</h2>
      <p className="driver-next-count">
        {run.stops.length === 1 ? '1 stop' : `${run.stops.length} stops`}
      </p>
      {run.waitMinutes > 0 && <p className="driver-next-wait">{wait(run)}</p>}
      <ol className="driver-stops">
        {run.stops.map(({ order, ready }, index) => (
          <li key={order.id} className="driver-stop">
            <h3>
              Stop {index + 1} · {number(order)}
            </h3>
            {!ready && <p className="driver-not-ready">Not marked ready: check the rack</p>}
            <p>{order.customer?.name ?? 'Delivery customer'}</p>
            {destination(order) && <p>{destination(order)}</p>}
            {order.customer?.address?.instructions && <p>{order.customer.address.instructions}</p>}
            <p className="driver-amount">{amount(order)}</p>
            {order.note && <p>{order.note}</p>}
            <div className="driver-actions">
              {destination(order) && (
                <a
                  className="driver-link"
                  href={navigation(order)}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                >
                  Navigate in Google Maps
                </a>
              )}
              {order.customer?.phone && (
                <a
                  className="driver-link"
                  href={`tel:${phoneDialString(order.customer.phone.number)}`}
                >
                  Call {formatPhoneForDisplay(order.customer.phone.number)}
                </a>
              )}
            </div>
          </li>
        ))}
      </ol>
      <div className="driver-start-bar">
        {unconfirmed && <p>Your start was not confirmed yet. Press Start run again to check.</p>}
        <Button variant="primary" size="lg" block disabled={disabled} onClick={onStart}>
          Start run
        </Button>
      </div>
    </section>
  );
}
