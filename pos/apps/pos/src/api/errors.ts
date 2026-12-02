import { money } from '../order/menuView';
import { ApiError } from './request';

/** One line staff can act on (BLUEPRINT §13.1 #5), never a raw status code. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    const credit = describeCreditError(error);
    if (credit !== undefined) return credit;
    switch (error.code) {
      case 'DEVICE_LOCKED':
      case 'EMPLOYEE_LOCKED': {
        const seconds = error.retryAfterSeconds;
        return seconds === undefined || seconds <= 0
          ? 'Too many wrong PINs. Wait a few minutes and try again.'
          : `Too many wrong PINs. Try again in ${seconds} seconds.`;
      }
      case 'PIN_INVALID':
        return 'Wrong PIN. Try again.';
      case 'PAIRING_CODE_INVALID':
        return 'That pairing code is wrong, used or expired. Ask for a new one.';
      case 'NETWORK':
        return 'Cannot reach the hub. Check the network and try again.';
      default:
        return error.message;
    }
  }
  return 'Something went wrong. Try again.';
}

const centsDetail = (error: ApiError, key: string): number | undefined => {
  const value = (error.details as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
};

/**
 * The hub's refusals of a grant or a removal of customer credit (ADR-0019), in words.
 * `customer` is the customer's name as the screen shows it, when the screen knows it.
 * Undefined for any other error.
 */
export function describeCreditError(error: unknown, customer?: string): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const who = customer !== undefined && customer.trim() !== '' ? customer.trim() : undefined;
  switch (error.code) {
    case 'CUSTOMER_CREDIT_OVER_LIMIT': {
      const max = centsDetail(error, 'maxGrantCents');
      return max === undefined
        ? 'That is more than one credit can be. Enter a smaller amount.'
        : `One credit can be at most ${money(max)}. Enter a smaller amount.`;
    }
    case 'CUSTOMER_CREDIT_SHORT': {
      const left = centsDetail(error, 'balanceCents');
      if (left === undefined) return `${who ?? 'The customer'} does not have that much credit.`;
      return `${who ?? 'The customer'} has ${money(left)} credit left.`;
    }
    default:
      return undefined;
  }
}
