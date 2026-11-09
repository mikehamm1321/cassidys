import { randomUUID } from 'node:crypto';
import { createStripeSandboxClient, stripeFailure, StripeBoundaryError } from './stripe-boundary';

/**
 * TEST-SANDBOX ONLY (M6-T03a2b5c guarded smoke): ask Stripe's simulated reader to
 * present its documented default successful test card for the action already on the
 * reader. The request body is empty on purpose: no card number, expiry or other card
 * data ever exists in our code (pci-terminal-isolation). Only restricted TEST keys are
 * accepted (createStripeSandboxClient), and the reply must be a test-mode reader.
 *
 * Never used by the hub at runtime; a real customer taps a real reader instead.
 */
export async function presentSandboxTestCard(
  key: string,
  readerId: string,
): Promise<{ readerId: string; actionStatus: string | null }> {
  if (!/^tmr_[A-Za-z0-9]+$/.test(readerId)) throw new StripeBoundaryError('INVALID_INPUT');
  const client = createStripeSandboxClient(key);
  let reader: unknown;
  try {
    reader = await client.testHelpers.terminal.readers.presentPaymentMethod(
      readerId,
      {},
      { idempotencyKey: `sandbox-present:${randomUUID()}` },
    );
  } catch (error) {
    throw stripeFailure(error);
  }
  const value = (reader ?? {}) as { id?: unknown; livemode?: unknown; action?: unknown };
  if (value.id !== readerId || value.livemode !== false)
    throw new StripeBoundaryError('RESPONSE_MISMATCH');
  const status = (value.action as { status?: unknown } | null | undefined)?.status;
  return { readerId, actionStatus: typeof status === 'string' ? status : null };
}
