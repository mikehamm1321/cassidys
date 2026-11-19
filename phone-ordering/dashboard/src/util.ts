export function fmtPhone(p: string): string {
  const d = (p || "").replace(/\D/g, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p || "-";
}
export function fmtTime(iso: string | undefined | null): string {
  if (!iso) return "-";
  const s = /[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + "Z";
  const d = new Date(s);
  return isNaN(d.getTime()) ? iso : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
export function money(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return "-";
  const n = Number(v);
  return isNaN(n) ? String(v) : `$${n.toFixed(2)}`;
}
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
