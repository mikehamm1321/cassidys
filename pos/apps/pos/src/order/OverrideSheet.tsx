import { useState } from 'react';
import type { Permission } from '@cassidys/contracts';
import { PinPad, Sheet } from '@cassidys/ui';
import { ApiError, describeError, managerOverride } from '../api';

export interface OverrideSheetProps {
  /** The permission the hub asked for (its 403 names it). */
  permission: Permission;
  /** What is being approved, in the cashier's words; recorded as the reason. */
  what: string;
  /**
   * What the manager reads on the sheet, when it should say more than the recorded `what`
   * ("$12.00 credit for Dana R."): a customer's name is shown here and never recorded, since
   * the approval's record outlives the customer's erasure (ADR-0019). Absent: `what` is shown.
   */
  shown?: string | undefined;
  /** Said above the PIN pad when a first approval could not be used (it ran out). */
  note?: string | undefined;
  onApproved: (overrideId: string) => void;
  /** The change the hub asked approval for (M6-T10d); the approval is good only for it. */
  challenge?: string | undefined;
  onClose: () => void;
}

const PERMISSION_LABEL: Partial<Record<Permission, string>> = {
  ORDER_VOID_SENT: 'remove an item the kitchen already has',
  ORDER_EDIT_SENT: 'change an order the kitchen already has',
  ORDER_CANCEL: 'cancel an order that was sent',
  DISCOUNT_OVER_LIMIT: 'apply this discount',
  REFUND: 'refund',
  NO_SALE: 'open the register',
  MENU_PUBLISH: 'mark this sold out or back in stock',
  CUSTOMER_CREDIT: 'approve customer credit',
};

/**
 * Manager override (BLUEPRINT §14, Q-07): a second PIN approves one action.
 * The hub checks the PIN against every active employee, requires the
 * approver to hold the permission, records who approved what and why, and
 * answers an override id good for one call. The PIN never leaves the pad
 * except in that one request.
 */
export function OverrideSheet({
  permission,
  what,
  shown,
  note,
  challenge,
  onApproved,
  onClose,
}: OverrideSheetProps) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const label = PERMISSION_LABEL[permission] ?? 'do this';

  const submit = async (pin: string) => {
    setBusy(true);
    setError(null);
    try {
      const approval = await managerOverride(pin, permission, what, challenge);
      onApproved(approval.overrideId);
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === 'OVERRIDE_DENIED'
          ? `${e.message}. Ask a manager.`
          : describeError(e),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open onClose={onClose} title="Manager approval needed" side="right">
      {note !== undefined && (
        <p className="pos-banner pos-banner-warning" role="alert">
          {note}
        </p>
      )}
      {shown === undefined ? (
        <p className="pos-override-what">
          A manager's PIN is needed to {label}: <strong>{what}</strong>.
        </p>
      ) : (
        <p className="pos-override-what">
          A manager's PIN is needed to {label}: <strong>{shown}</strong>
          {shown.endsWith('.') ? '' : '.'}
        </p>
      )}
      <PinPad
        label="Manager PIN"
        submitLabel="Approve"
        autoFocus
        error={error}
        disabled={busy}
        onSubmit={(pin) => {
          void submit(pin);
        }}
      />
    </Sheet>
  );
}

/** The change a refusal asks a manager to approve (M6-T10d), when it names one. */
export function approvalChallenge(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const challenge = (error.details as { challenge?: unknown } | undefined)?.challenge;
  return typeof challenge === 'string' ? challenge : undefined;
}

/** The permission a hub refusal can be overridden with, when it can. */
export function overridable(error: unknown): Permission | undefined {
  if (!(error instanceof ApiError) || error.status !== 403 || error.code !== 'PERMISSION_DENIED') {
    return undefined;
  }
  const details = error.details as { permission?: unknown; overridable?: unknown } | undefined;
  return details?.overridable === true && typeof details.permission === 'string'
    ? (details.permission as Permission)
    : undefined;
}
