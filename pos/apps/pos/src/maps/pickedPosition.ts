import { useSyncExternalStore } from 'react';
import type { Coordinates } from './types';

/**
 * The position of the street suggestion the cashier just picked, so the delivery step can
 * show a pin before the hub has located the saved address. Memory only: never saved, never
 * sent to the hub, and one at a time. A hand edit of that address forgets it, and it is
 * used only while the order's address still reads exactly as the picked one did.
 */
interface AddressText {
  line1: string;
  city: string;
  region: string;
  postalCode: string;
}
interface Picked {
  addressId: string;
  text: string;
  coordinates: Coordinates;
}

let picked: Picked | undefined;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

const normal = (address: AddressText) =>
  [address.line1, address.city, address.region, address.postalCode]
    .map((part) => part.trim().replace(/\s+/g, ' ').toLowerCase())
    .join('|');

export function rememberPickedPosition(
  addressId: string,
  address: AddressText,
  coordinates: Coordinates | undefined,
) {
  picked = coordinates ? { addressId, text: normal(address), coordinates } : undefined;
  notify();
}

/** Forget the picked position (for one address, or any). */
export function forgetPickedPosition(addressId?: string) {
  if (picked === undefined || (addressId !== undefined && picked.addressId !== addressId)) return;
  picked = undefined;
  notify();
}

export function pickedPositionFor(
  address: (AddressText & { id: string }) | undefined,
): Coordinates | undefined {
  if (!address || !picked) return undefined;
  return picked.addressId === address.id && picked.text === normal(address)
    ? picked.coordinates
    : undefined;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const snapshot = () => picked;

export function usePickedPosition(address: (AddressText & { id: string }) | undefined) {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return pickedPositionFor(address);
}
