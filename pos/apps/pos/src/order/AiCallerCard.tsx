import { useEffect, useState } from 'react';
import type { AiOrderRequestView } from '@cassidys/contracts';
import { ApiError, request } from '../api';

/**
 * Who called, for the person checking an AI phone order before sending it (M7-T05). The
 * phone is private (never printed); the hub shows it only to staff with customer access.
 */
export function AiCallerCard({
  orderId,
  sent = false,
  source = 'AI_PHONE',
}: {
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
  const who = [view.callerName, view.callerPhone].filter((s): s is string => s !== null);
  return (
    <section
      className="pos-banner pos-banner-info pos-ai-caller"
      aria-label={web ? 'Web order customer' : 'AI phone order caller'}
    >
      <strong>{web ? 'Web order · NOT PAID' : 'AI phone order'}</strong>
      {who.length > 0 && <span> · {who.join(' · ')}</span>}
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
            ? 'Sent to the kitchen; the website told the customer it was accepted. They pay at pickup.'
            : 'Send it to the kitchen to accept it (the website then tells the customer), or cancel it (the website tells them to call). They pay at pickup.'
          : sent
            ? 'Sent to the kitchen after a staff check.'
            : 'Check the items and time with the caller, then send it to the kitchen.'}
      </small>
    </section>
  );
}
