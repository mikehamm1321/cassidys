/**
 * Whether the phone can reach the shop hub right now. Phones reach the hub only on the shop's
 * Wi-Fi (ADR-0015), so "away" means the last request failed on the network or timed out: it
 * never means the hub said no. Any answer from the hub, even a refusal, means "back".
 * The idle lock reads this: signing in needs the hub, so the phone is not locked while away.
 */
let away = false;
const listeners = new Set<() => void>();
export const hubAway = () => away;
export function markHub(reached: boolean) {
  if (away === !reached) return;
  away = !reached;
  for (const listener of listeners) listener();
}
export function onHubChange(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
