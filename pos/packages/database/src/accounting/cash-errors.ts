export class CashError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'CONFLICT'
      | 'CLOSED'
      | 'SETTLED'
      | 'DRAWER_UNAVAILABLE'
      | 'INSUFFICIENT_CASH'
      | 'DRIVER_UNAVAILABLE'
      | 'ORDER_UNAVAILABLE'
      | 'AMOUNT_EXCEEDS_DUE'
      | 'ACTIVE_RUN'
      | 'UNPAID_ORDERS'
      | 'TIPS_OWED'
      | 'TIP_ALLOCATION_INVALID',
  ) {
    super(
      {
        FORBIDDEN: 'A manager must confirm this cash movement',
        NOT_FOUND: 'Cash record not found',
        KEY_REUSED: 'Cash request key already used with different content',
        CONFLICT: 'Cash records changed; refresh before confirming',
        CLOSED: 'Driver shift is closed',
        SETTLED: 'Driver cash has already been settled',
        DRAWER_UNAVAILABLE: 'Choose an active drawer at this location',
        INSUFFICIENT_CASH: 'The drawer has insufficient recorded cash',
        DRIVER_UNAVAILABLE: 'This driver is not available for a bank issue',
        ORDER_UNAVAILABLE: 'This order is not available for collection on this shift',
        AMOUNT_EXCEEDS_DUE: 'The amount exceeds the remaining order balance',
        ACTIVE_RUN: 'Return all delivery runs before settlement',
        UNPAID_ORDERS: 'Collect payment for delivered orders before settlement',
        TIPS_OWED: 'Pay the outstanding captured card tips before settlement',
        TIP_ALLOCATION_INVALID:
          'Choose unpaid captured tips and amounts within their remaining balances',
      }[kind],
    );
  }
}
