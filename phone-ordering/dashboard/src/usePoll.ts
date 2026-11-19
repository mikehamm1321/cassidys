import { useCallback, useEffect, useRef, useState } from "react";

export function usePoll<T>(fn: () => Promise<T>, ms: number): { data: T | null; error: string; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async () => {
    try { setData(await fnRef.current()); setError(""); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => {
    let alive = true;
    const tick = () => { if (alive) void run(); };
    tick();
    const id = ms > 0 ? window.setInterval(tick, ms) : 0;
    return () => { alive = false; if (id) window.clearInterval(id); };
  }, [run, ms]);
  return { data, error, reload: () => { void run(); } };
}
