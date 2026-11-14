import { useRef, useState } from 'react';
import { Button, useToast } from '@cassidys/ui';
import { ApiError, describeError, idempotencyKey } from '../api';
import { noSale } from '../api/register';
import { approvalChallenge, OverrideSheet, overridable } from '../order/OverrideSheet';

export interface NoSaleButtonProps {
  disabled?: boolean | undefined;
  /** The hub says this terminal has no usable drawer any more: the screen checks again. */
  onUnavailable?: (() => void) | undefined;
}

/**
 * "No sale" (M6-T11): opens the register without a payment. It needs a manager (owner,
 * 2026-11-14, Q-73): a manager's own press opens it; anyone else gets the manager PIN sheet. The
 * hub logs who pressed it and asks the printer's drawer port to open, within seconds or not
 * at all. One approval is good for one opening.
 */
export function NoSaleButton({ disabled = false, onUnavailable }: NoSaleButtonProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState<{ challenge: string | undefined } | null>(null);
  // One press at a time, held outside the render cycle: a double tap is one opening.
  const sending = useRef(false);

  const press = async (overrideId?: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      await noSale(overrideId === undefined ? {} : { overrideId }, idempotencyKey());
      toast.show({
        kind: 'success',
        id: 'no-sale',
        title: 'No sale logged',
        message:
          'The register should open now. If it stays shut, check its printer or use the key.',
      });
    } catch (error) {
      if (overridable(error) === 'NO_SALE') {
        setApproval({ challenge: approvalChallenge(error) });
        return;
      }
      const refused = error instanceof ApiError && error.code.startsWith('REGISTER_');
      if (error instanceof ApiError && error.code === 'REGISTER_NO_DRAWER') onUnavailable?.();
      toast.show({
        kind: 'error',
        id: 'no-sale',
        title: refused ? 'The register did not open' : 'Check the register',
        message: refused
          ? describeError(error)
          : 'The hub could not confirm whether it opened. Check the drawer; if it is still shut, press No sale again or use the key.',
      });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        variant="secondary"
        disabled={disabled || busy}
        onClick={() => {
          void press();
        }}
      >
        No sale
      </Button>
      {approval !== null && (
        <OverrideSheet
          permission="NO_SALE"
          what="No sale at this terminal"
          challenge={approval.challenge}
          onApproved={(overrideId) => {
            setApproval(null);
            void press(overrideId);
          }}
          onClose={() => {
            setApproval(null);
          }}
        />
      )}
    </>
  );
}
