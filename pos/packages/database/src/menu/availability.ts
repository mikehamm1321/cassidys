import type { SetItemAvailabilityResponse } from '@cassidys/contracts';
import type { Db } from '../db';

/**
 * M8-T08b seam (worker w17 fills this): mark one item of the published menu sold out, or
 * bring it back, as a new published version that differs from the latest one in that
 * item's `available` only. The rules are on card w17.
 */
export class ItemAvailabilityError extends Error {
  constructor(
    readonly kind: 'ITEM_NOT_FOUND' | 'MENU_NOT_PUBLISHED',
    message: string,
  ) {
    super(message);
    this.name = 'ItemAvailabilityError';
  }
}

export interface SetItemAvailabilityInput {
  itemId: string;
  available: boolean;
  /** The employee who tapped. */
  actorId: string;
  deviceId?: string;
}

export function setItemAvailability(
  _db: Db,
  _locationId: string,
  _input: SetItemAvailabilityInput,
): Promise<SetItemAvailabilityResponse> {
  return Promise.reject(new Error('setItemAvailability is not built yet (M8-T08b, w17)'));
}
