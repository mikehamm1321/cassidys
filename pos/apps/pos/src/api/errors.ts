import { ApiError } from './request';

/** One line staff can act on (BLUEPRINT §13.1 #5), never a raw status code. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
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
