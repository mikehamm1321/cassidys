import { useState } from 'react';
import type { FulfillmentStatus, OrderSnapshot, Permission } from '@cassidys/contracts';
import { useToast } from '@cassidys/ui';
import { describeError, request } from '../api';
import { approvalChallenge, OverrideSheet, overridable } from '../order/OverrideSheet';
import { ReasonSheet } from '../order/ReasonSheet';
import { snapshotOrderLabel } from './orderName';

/** Statuses an order may be cancelled from by a manager once its food left (Q-81). */
export const CANCEL_AFTER_SALE_FROM: readonly FulfillmentStatus[] = [
  'PICKED_UP',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
];

const REASONS = [
  'Customer complaint',
  'Wrong order',
  'Never delivered',
  'Entered by mistake',
] as const;

/** POST /v1/orders/:id/cancel-after-sale: the hub checks the day, the run and the money. */
export function cancelAfterSale(
  id: string,
  expectedRevision: number,
  reason: string,
  overrideId?: string,
): Promise<OrderSnapshot> {
  return request<OrderSnapshot>('POST', `/v1/orders/${encodeURIComponent(id)}/cancel-after-sale`, {
    idempotent: true,
    body: { expectedRevision, reason, ...(overrideId === undefined ? {} : { overrideId }) },
  });
}

export interface CancelAfterSaleProps {
  order: OrderSnapshot;
  /** The hub cancelled it: the snapshot it answered with. */
  onCancelled: (cancelled: OrderSnapshot) => void;
  onClose: () => void;
}

/**
 * Q-81 (owner, 2026-11-22): "Cancel order (manager)" on an order that has left or is done.
 * The reason first, then a manager's PIN when the person signed in is not one (the hub's
 * refusal names the exact change to approve). Nothing here moves money.
 */
export function CancelAfterSale({ order, onCancelled, onClose }: CancelAfterSaleProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState<{
    permission: Permission;
    reason: string;
    challenge: string | undefined;
  } | null>(null);
  const label = snapshotOrderLabel(order);

  const send = async (reason: string, overrideId?: string) => {
    setBusy(true);
    try {
      const cancelled = await cancelAfterSale(order.id, order.revision, reason, overrideId);
      onCancelled(cancelled);
    } catch (error) {
      setBusy(false);
      const permission = overridable(error);
      if (permission !== undefined && overrideId === undefined) {
        setApproval({ permission, reason, challenge: approvalChallenge(error) });
        return;
      }
      toast.show({
        kind: 'error',
        title: `Could not cancel order ${label}`,
        message: describeError(error),
        durationMs: 0,
      });
      onClose();
    }
  };

  if (approval !== null)
    return (
      <OverrideSheet
        permission={approval.permission}
        what={`cancel order ${label} after it was finished: ${approval.reason}`}
        challenge={approval.challenge}
        onApproved={(id) => {
          const reason = approval.reason;
          setApproval(null);
          void send(reason, id);
        }}
        onClose={onClose}
      />
    );
  return (
    <ReasonSheet
      title={`Cancel order ${label} after it was finished?`}
      commitLabel="Cancel order"
      quickReasons={REASONS}
      busy={busy}
      onCommit={(reason) => {
        void send(reason);
      }}
      onClose={onClose}
    />
  );
}
