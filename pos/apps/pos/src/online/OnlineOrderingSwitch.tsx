import { useCallback, useEffect, useState } from 'react';
import { Button } from '@cassidys/ui';
import { describeError, request } from '../api';

export interface OnlineOrderingState {
  configured: boolean;
  paused: boolean;
  lastReachedAt: string | null;
  /** Delivery orders are taken from the website (M8-T06a). Older hubs do not say. */
  delivery?: boolean;
}

export const getOnlineOrdering = (): Promise<OnlineOrderingState> =>
  request<OnlineOrderingState>('GET', '/v1/online-ordering');
export const setOnlineOrderingPaused = (paused: boolean): Promise<OnlineOrderingState> =>
  request<OnlineOrderingState>('PUT', '/v1/online-ordering', { body: { paused } });
export const setOnlineDelivery = (delivery: boolean): Promise<OnlineOrderingState> =>
  request<OnlineOrderingState>('PUT', '/v1/online-ordering', { body: { delivery } });

/** The hub talks to the ordering site every few seconds: longer than this is "out of touch". */
const OUT_OF_TOUCH_MS = 60_000;
const POLL_MS = 15_000;

/**
 * M8-T02b: whether the shop's website is taking orders, with a Pause for a rush or an oven
 * down. Pausing takes effect on the website within seconds and stays until someone resumes
 * (also after the hub restarts). Shown only on a hub that takes online orders.
 */
export function OnlineOrderingSwitch({
  canChange,
  canChangeDelivery = false,
  compact = false,
}: {
  /** DELIVERY_RUN_MANAGE: the hub lets only a manager switch website delivery. */
  canChangeDelivery?: boolean;
  /** ORDER_EDIT: whoever takes orders may pause and resume. */
  canChange: boolean;
  /** On the start screen: say something only when the website is not taking orders. */
  compact?: boolean;
}) {
  const [state, setState] = useState<OnlineOrderingState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setState(await getOnlineOrdering());
    } catch {
      // Keep what was known: the hub may be away for a moment.
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [load]);

  if (!state?.configured) return null;
  const reached =
    state.lastReachedAt !== null && Date.now() - Date.parse(state.lastReachedAt) <= OUT_OF_TOUCH_MS;
  if (compact && !state.paused && reached) return null;

  const change = async (paused: boolean | null, delivery?: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setState(
        paused === null
          ? await setOnlineDelivery(delivery === true)
          : await setOnlineOrderingPaused(paused),
      );
    } catch (cause) {
      setError(`The website setting was not changed. ${describeError(cause)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <p
      className={`pos-banner ${state.paused || !reached ? 'pos-banner-warning' : 'pos-banner-info'} pos-online-switch`}
      role="status"
    >
      <span>
        {state.paused
          ? 'Website orders are PAUSED. The website tells customers to call.'
          : reached
            ? 'The website is taking orders.'
            : 'The hub cannot reach the ordering website right now. Customers are told to call.'}
      </span>{' '}
      {canChange && (
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => {
            void change(!state.paused);
          }}
        >
          {state.paused ? 'Resume website orders' : 'Pause website orders'}
        </Button>
      )}
      {!compact && state.delivery !== undefined && (
        <>
          <br />
          <span>
            {state.delivery
              ? 'Delivery orders from the website: ON.'
              : 'Delivery orders from the website: off (pickup only).'}
          </span>{' '}
          {canChangeDelivery && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                void change(null, state.delivery !== true);
              }}
            >
              {state.delivery ? 'Stop website delivery' : 'Take website delivery'}
            </Button>
          )}
        </>
      )}
      {error !== null && <span role="alert"> {error}</span>}
    </p>
  );
}
