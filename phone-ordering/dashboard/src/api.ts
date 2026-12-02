const KEY = "cassidy_token";

export function getToken(): string {
  try { return sessionStorage.getItem(KEY) ?? ""; } catch { return ""; }
}
export function setToken(t: string): void {
  try { if (t) sessionStorage.setItem(KEY, t); else sessionStorage.removeItem(KEY); } catch { /* ignore */ }
}

export class ApiError extends Error {
  status: number;
  code: string;
  /** The parsed response body, when there was one (e.g. a 422 with detail.problems). */
  data: unknown;
  constructor(status: number, code: string, message: string, data: unknown = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void { onUnauthorized = fn; }

export async function api<T>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${getToken()}` };
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.body); }
  let res: Response;
  try {
    res = await fetch(path, { method: opts.method ?? "GET", headers, body });
  } catch {
    throw new ApiError(0, "network", "Cannot reach the server.");
  }
  let data: unknown = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (res.status === 401) { onUnauthorized(); throw new ApiError(401, "unauthorized", "Not signed in."); }
  if (!res.ok) {
    const d = (data ?? {}) as { message?: string; error?: string; detail?: unknown };
    let msg = d.message ?? (typeof d.detail === "string" ? d.detail : "") ?? "";
    if (!msg && Array.isArray(d.detail)) msg = "Invalid input.";
    if (res.status === 403) msg = "Admin only.";
    throw new ApiError(res.status, d.error ?? String(res.status), msg || `Error ${res.status}`, data);
  }
  return data as T;
}

// ---- types ----
export interface Me { name: string; role: "staff" | "admin" }
export interface OrderLine {
  line_id: string; description: string; size: string; specialty: string;
  toppings: { id: string; name: string; portion: string }[];
  remove_standard: string[];
}

export interface Customer {
  first_name: string; last_name: string; phone: string; email: string;
  address1: string; address2: string; city: string; state: string; zip: string;
}
export interface Fulfillment { order_type: "PICKUP" | "DELIVERY" | null; requested_time: string; tender: string | null }
// ---- Cassidy's POS ----
/** What the POS last answered. "" = never submitted; UNKNOWN = a create got no answer. */
export type HubStatus = "WAITING_FOR_STAFF" | "SENT" | "CANCELLED" | "UNKNOWN" | "NOT_SENT_TEST_CALL" | "";
export interface HubInfo { order_id: string; status: HubStatus | string; revision: number | null; free: string[] }
/** The agent's own record under draft.hub; only the fields the dashboard reads are typed. */
export interface DraftHub {
  external_id?: string; mismatch?: boolean; status?: string; order_id?: string; revision?: number | null;
  free?: string[]; lines?: { line_id: string; description: string }[];
  subtotal_cents?: number | null; tax_cents?: number | null; total_cents?: number | null;
}
export interface Draft {
  no_ranch?: boolean;
  hub?: DraftHub; hub_items?: unknown[];
  id: string; session_id: string; status: string; customer: Customer; fulfillment: Fulfillment;
  order_instructions: string; staff_notes: string; pos_order_id: string;
  confirmations: { phone_confirmed: boolean; address_confirmed: boolean; consent_utterance: string };
}
export interface Finding { code: string; message: string; blocking: boolean; line_id?: string; transfer?: boolean }
export interface Quote {
  status: string; subtotal: string | null; discounts: string | null; delivery: string | null; tax: string | null;
  gratuity: string | null; total: string | null; missing: string[]; unverified: string[]; lines: unknown[];
}
export interface OrderEvent { actor: string; role: string; action: string; from: string | null; to: string | null; data: unknown; at: string }
export interface Order {
  id: string; status: string; version: number; pos_order_id: string; created_at: string; updated_at: string;
  shadow: boolean; manual_entry_required: boolean; draft: Draft;
  lines: OrderLine[]; findings: Finding[]; quote: Quote | null; free_ranch: number;
  hub: HubInfo;
  events?: OrderEvent[];
}
