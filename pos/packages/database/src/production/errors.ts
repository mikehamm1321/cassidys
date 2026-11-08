export class PrintManagementError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'KEY_REUSED',
    message: string,
  ) {
    super(message);
  }
}
