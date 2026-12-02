import { useEffect, useState } from 'react';
import type { AiOrderRequestView } from '@cassidys/contracts';
import { formatPhoneForDisplay } from '@cassidys/domain';
import { money } from './menuView';
import { ApiError, request } from '../api';

/**
 * Who called, for the person checking an AI phone order before sending it (M7-T05). The
 * phone is private (never printed); the hub shows it only to staff with customer access.
 */
export function AiCallerCard({
  orderId,
  sent = false,
  source = 'AI_PHONE',
  totalCents,
}: {
  /** The order's total now, when it has one: compared with what the website quoted. */
  totalCents?: number;
  orderId: string;
  sent?: boolean;
  /** WEB: an order from the shop's website (M8-T02b); the same card, its own words. */
  source?: 'AI_PHONE' | 'WEB';
}) {
  const web = source === 'WEB';
  const [view, setView] = useState<AiOrderRequestView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    request<AiOrderRequestView>('GET', `/v1/orders/${encodeURIComponent(orderId)}/ai-request`).then(
      (v) => {
        if (!cancelled) setView(v);
      },
      (error: unknown) => {
        // No AI request (not an AI order): show nothing; anything else: say so.
        if (!cancelled && !(error instanceof ApiError && error.status === 404)) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  if (failed)
    return (
      <p className="pos-banner pos-banner-warning" role="status">
        {web
          ? 'Web order: customer details unavailable right now.'
          : 'AI phone order: caller details unavailable. Check the order with the caller before sending.'}
      </p>
    );
  if (view === null) return null;
  const who = [
    view.callerName,
    view.callerPhone === null ? null : formatPhoneForDisplay(view.callerPhone),
  ].filter((s): s is string => s !== null);
  // A delivery ordered on the website: the address as the customer typed it. It is not on
  // the order until a person attaches the customer and a saved address (the hub then checks
  // the delivery area), so the order cannot be sent before that.
  const to = view.deliveryAddress ?? null;
  const street =
    to === null
      ? ''
      : [to.line1, to.line2, `${to.city}, ${to.region} ${to.postalCode}`]
          .filter((part) => part.trim() !== '')
          .join(', ');
  const pays = to !== null ? 'They pay the driver.' : 'They pay at pickup.';
  const quoted = view.quotedTotalCents;
  // The customer agreed to a total. If the shop's is higher now (a delivery fee they did not
  // pick, a price that changed), a person tells them before it is sent.
  const dearer =
    web && !sent && quoted !== undefined && totalCents !== undefined && totalCents > quoted;
  return (
    <section
      className="pos-banner pos-banner-info pos-ai-caller"
      aria-label={web ? 'Web order customer' : 'AI phone order caller'}
    >
      <strong>
        {web
          ? to !== null
            ? 'Web order · DELIVERY · NOT PAID'
            : 'Web order · NOT PAID'
          : 'AI phone order'}
      </strong>
      {who.length > 0 && <span> · {who.join(' · ')}</span>}
      {dearer && (
        <>
          <br />
          <strong role="alert">
            The website quoted {money(quoted)}. The total is now {money(totalCents)}: call the
            customer before sending.
          </strong>
        </>
      )}
      {to !== null && (
        <>
          <br />
          <span>
            Deliver to: <strong>{street}</strong>
            {to.instructions.trim() !== '' && ` (${to.instructions.trim()})`}
          </span>
          {!sent && (
            <>
              <br />
              <span>
                Before sending: Add customer, choose or add this address, and check the delivery fee
                with them if the total differs from what the website quoted.
              </span>
            </>
          )}
        </>
      )}
      {view.customerMatch.status === 'ATTACHED' && (
        <>
          <br />
          <span>Customer on file: {view.customerMatch.names[0]} (attached)</span>
        </>
      )}
      {view.customerMatch.status === 'POSSIBLE' && (
        <>
          <br />
          <span>
            Possible customer on file: {view.customerMatch.names[0]}. Not attached: check the name
            with the caller, then attach it with Add customer.
          </span>
        </>
      )}
      {view.customerMatch.status === 'SEVERAL' && (
        <>
          <br />
          <span>
            Several customers have this phone ({view.customerMatch.names.join(', ')}). Ask which
            one, then attach it with Add customer.
          </span>
        </>
      )}
      <br />
      <small>
        {web
          ? sent
            ? `Sent to the kitchen; the website told the customer it was accepted. ${pays}`
            : `Send it to the kitchen to accept it (the website then tells the customer), or cancel it (the website tells them to call). ${pays}`
          : sent
            ? 'Sent to the kitchen after a staff check.'
            : 'Check the items and time with the caller, then send it to the kitchen.'}
      </small>
    </section>
  );
}
