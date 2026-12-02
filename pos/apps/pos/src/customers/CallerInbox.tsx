import { useCallback, useEffect, useRef, useState } from 'react';
import type { IncomingCall, IncomingCallDetails } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { formatShopTime } from '../shell/shopTime';
import { formatPhoneForDisplay } from '@cassidys/domain';
import { getIncomingCall, recentCalls } from '../api/caller-id';
import { openCallsFeed } from '../api/realtime';
import { ApiError } from '../api/request';

const denied = (error: unknown) =>
  error instanceof ApiError && (error.status === 401 || error.status === 403);

export interface CallerChoice {
  customerId?: string | undefined;
  phone?: string | undefined;
}
export interface CallerReviewRequest extends CallerChoice {
  orderId: string;
  nonce: string;
}
const presentation = (call: IncomingCall) =>
  call.caller.kind === 'NUMBER'
    ? formatPhoneForDisplay(call.caller.phone)
    : call.caller.kind === 'WITHHELD'
      ? 'Number withheld'
      : 'Number unavailable';

/** A quiet notice; incoming events never open a modal or alter an order. */
export function CallerInbox({
  locationId,
  onChoose,
  disabled = false,
  quietWhenEmpty = false,
}: {
  locationId: string;
  onChoose?: ((choice: CallerChoice) => void) | undefined;
  disabled?: boolean;
  /** On the order screen the bar takes no room until a call comes in (POS_LAYOUT.md). */
  quietWhenEmpty?: boolean;
}) {
  const [calls, setCalls] = useState<IncomingCall[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState(false);
  const [connected, setConnected] = useState(false);
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<IncomingCallDetails>();
  const [loading, setLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [now, setNow] = useState(Date.now);
  const alive = useRef(false);
  const detailVersion = useRef(0);
  const readEpoch = useRef(0);
  const purge = useCallback(() => {
    readEpoch.current++;
    detailVersion.current++;
    setCalls([]);
    setDetails(undefined);
    setError(true);
    setLoading(false);
  }, []);
  const refreshRef = useRef(() => {
    /* Replaced when the location feed mounts. */
  });
  useEffect(() => {
    alive.current = true;
    let active = true,
      version = 0;
    const refresh = () => {
      const expected = ++version;
      const epoch = readEpoch.current;
      void recentCalls()
        .then((result) => {
          if (!active || expected !== version || epoch !== readEpoch.current) return;
          setCalls(result.calls);
          setTruncated(result.truncated);
          setError(false);
          setNow(Date.now());
        })
        .catch((failure: unknown) => {
          // A known authorization denial belongs to this staff session even if a newer
          // view/request superseded it. Invalidate both streams before any late reply.
          if (active && denied(failure)) {
            purge();
            return;
          }
          if (!active || expected !== version || epoch !== readEpoch.current) return;
          purge();
        });
    };
    refreshRef.current = refresh;
    refresh();
    const feed = openCallsFeed({
      locationId,
      onRefresh: refresh,
      onStatus: (status) => {
        if (active) setConnected(status === 'open');
      },
    });
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => {
      active = false;
      alive.current = false;
      detailVersion.current++;
      feed.close();
      clearInterval(timer);
    };
  }, [locationId, purge]);
  const recent = calls.filter((call) => Date.parse(call.occurredAt) > now - 300_000);
  const review = (id: string) => {
    const expected = ++detailVersion.current;
    setLoading(true);
    setDetails(undefined);
    setDetailError(false);
    void getIncomingCall(id)
      .then((result) => {
        if (alive.current && expected === detailVersion.current) setDetails(result);
      })
      .catch((failure: unknown) => {
        if (alive.current && denied(failure)) {
          purge();
          setDetailError(true);
          return;
        }
        if (alive.current && expected === detailVersion.current) {
          purge();
          setDetailError(true);
        }
      })
      .finally(() => {
        if (alive.current && expected === detailVersion.current) setLoading(false);
      });
  };
  const dismiss = () => {
    setOpen(false);
    setDetails(undefined);
    setLoading(false);
    detailVersion.current++;
  };
  const choose = (choice: CallerChoice) => {
    if (!onChoose) return;
    dismiss();
    onChoose(choice);
  };
  if (quietWhenEmpty && recent.length === 0 && !error && !open) return null;
  return (
    <>
      <div className="pos-caller-notice">
        <Button
          variant="secondary"
          disabled={disabled}
          onClick={() => {
            setOpen(true);
            refreshRef.current();
          }}
        >
          {error ? 'Incoming calls unavailable' : `Incoming calls (${recent.length})`}
        </Button>
        <span role="status" aria-live="polite">
          {recent[0] ? `${recent[0].lineLabel}: ${presentation(recent[0])}` : ''}
        </span>
      </div>
      {open && (
        <Sheet
          open
          title="Incoming calls"
          onClose={dismiss}
          size="lg"
          actions={
            <Button variant="secondary" onClick={dismiss}>
              Close
            </Button>
          }
        >
          {!connected && (
            <p role="status">
              Call updates are reconnecting. Check the phone if the hub is offline.
            </p>
          )}
          {error && (
            <p role="alert">
              Calls could not be loaded. Check your connection and customer access.
            </p>
          )}
          <Button
            variant="secondary"
            onClick={() => {
              refreshRef.current();
            }}
          >
            Refresh calls
          </Button>
          {truncated && (
            <p role="status">Showing the newest 20 calls. More calls arrived during this window.</p>
          )}
          {!error && recent.length === 0 && <p>No calls in the last five minutes.</p>}
          <div className="pos-call-list">
            {recent.map((call) => (
              <Button
                key={call.id}
                variant="secondary"
                onClick={() => {
                  review(call.id);
                }}
              >
                {call.lineLabel} · {presentation(call)} · {formatShopTime(call.occurredAt)}
              </Button>
            ))}
          </div>
          {loading && <p role="status">Checking current customer matches…</p>}
          {detailError && (
            <p role="alert">Call details could not be loaded. Choose the call to try again.</p>
          )}
          {details && (
            <section aria-label="Caller matches">
              <h3>{presentation(details.call)}</h3>
              <p>Confirm who is calling. A phone number may belong to more than one customer.</p>
              {!onChoose && <p>Open an order to attach a caller to its ticket.</p>}
              {details.matches.customers.length === 0 && <p>No exact customer match.</p>}
              <div className="pos-call-list">
                {details.matches.customers.map((customer) => (
                  <Button
                    key={customer.id}
                    disabled={!onChoose}
                    onClick={() => {
                      choose({
                        customerId: customer.id,
                        phone:
                          details.call.caller.kind === 'NUMBER'
                            ? details.call.caller.phone
                            : undefined,
                      });
                    }}
                  >
                    Review {customer.name}
                  </Button>
                ))}
              </div>
              {details.matches.truncated && (
                <p role="status">
                  More than 20 matching customers. Confirm the customer using the ticket’s customer
                  lookup.
                </p>
              )}
              {details.call.caller.kind === 'NUMBER' && details.matches.customers.length === 0 && (
                <Button
                  disabled={!onChoose}
                  onClick={() => {
                    choose({
                      phone:
                        details.call.caller.kind === 'NUMBER'
                          ? details.call.caller.phone
                          : undefined,
                    });
                  }}
                >
                  Find or create customer
                </Button>
              )}
            </section>
          )}
        </Sheet>
      )}
    </>
  );
}
