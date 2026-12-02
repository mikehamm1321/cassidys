import { api } from "../api";
import { usePoll } from "../usePoll";
import { fmtTime } from "../util";

interface Metrics {
  active_calls: { session_id: string; caller_last4: string; mode: string; started_at: string }[];
  sessions_total: number; outcomes: Record<string, number>; orders_by_status: Record<string, number>;
  transfer_rate: number; abandon_rate: number; transfer_failures: number; staff_edits: number;
  avg_tool_latency_ms: number; median_call_seconds: number | null; pending_review: number;
  cost_per_call: number | null; cost_note?: string;
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

export default function Live() {
  const { data: m, error } = usePoll(() => api<Metrics>("/api/staff/metrics"), 5000);
  if (error && !m) return <div className="err">{error}</div>;
  if (!m) return <p>Loading...</p>;
  const kpis: [string, string][] = [
    ["Handed to the POS", String(m.pending_review)],
    ["Calls total", String(m.sessions_total)],
    ["Transfer rate", pct(m.transfer_rate)],
    ["Abandon rate", pct(m.abandon_rate)],
    ["Transfer failures", String(m.transfer_failures)],
    ["Staff edits", String(m.staff_edits)],
    ["Avg tool latency", `${m.avg_tool_latency_ms} ms`],
    ["Median call", m.median_call_seconds === null ? "-" : `${Math.round(m.median_call_seconds)} s`],
    ["Cost per call", m.cost_per_call === null ? "not wired" : `$${m.cost_per_call.toFixed(2)}`],
  ];
  return (
    <section>
      {error && <div className="err">Connection problem: {error}</div>}
      <h2>Where orders go</h2>
      <p>Phone orders go to Cassidy's POS. Staff check each one there and send it to the kitchen.</p>
      {(m.orders_by_status.pos_uncertain ?? 0) > 0 && (
        <div className="warn"><b>&#9888; Check the POS:</b> {m.orders_by_status.pos_uncertain} phone order(s) could not be confirmed. See Orders.</div>
      )}
      <h2>Calls on now ({m.active_calls.length})</h2>
      {m.active_calls.length === 0 ? <p className="muted">No active calls.</p> : (
        <table className="tbl"><thead><tr><th>Caller</th><th>Mode</th><th>Started</th></tr></thead>
          <tbody>{m.active_calls.map((c) => (
            <tr key={c.session_id}><td>...{c.caller_last4 || "????"}</td><td>{c.mode}</td><td>{fmtTime(c.started_at)}</td></tr>
          ))}</tbody></table>
      )}
      <h2>Numbers</h2>
      <div className="kpis">{kpis.map(([k, v]) => <div key={k} className="kpi"><div className="muted">{k}</div><div className="kv">{v}</div></div>)}</div>
      <h2>Call outcomes</h2>
      <div className="kpis">{Object.entries(m.outcomes).map(([k, v]) => <div key={k} className="kpi"><div className="muted">{k}</div><div className="kv">{v}</div></div>)}</div>
    </section>
  );
}
