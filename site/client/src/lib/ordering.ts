// Online ordering link. The address is a BUILD setting (VITE_ORDER_URL), inlined
// by Vite in both the browser and SSR builds, so the prerendered HTML and the
// browser render agree. Unset or invalid => null => no ordering buttons render.

export function parseOrderUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || /\s/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const localHttp =
    url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !localHttp) return null;
  if (!url.hostname || url.username || url.password) return null;
  return value.replace(/\/+$/, "");
}

export const ORDER_URL: string | null = parseOrderUrl(import.meta.env.VITE_ORDER_URL);
