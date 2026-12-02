import { useEffect, useState } from "react";
import { getOpenStatus, pacificNow, type OpenStatus } from "./hours";

/**
 * Live open/closed status for Cassidy's (Pacific time), refreshed every minute.
 *
 * Returns `null` on the server/prerender AND on the first client render, so the
 * hydrated markup matches the prerendered HTML (the app uses hydrateRoot).
 * Render the static hours copy while it is null; the status appears after mount.
 */
export function useOpenStatus(): OpenStatus | null {
  const [status, setStatus] = useState<OpenStatus | null>(null);

  useEffect(() => {
    const update = () => setStatus(getOpenStatus(pacificNow()));
    update();
    const id = window.setInterval(update, 60_000);
    return () => window.clearInterval(id);
  }, []);

  return status;
}
