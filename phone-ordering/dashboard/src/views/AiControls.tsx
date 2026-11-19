import { useState } from "react";
import { api } from "../api";
import { usePoll } from "../usePoll";
import { errMsg } from "../util";

interface Settings { ai_mode: string; greeting: string; greeting_owner_approved: boolean; modes: string[] }
const MODE_HELP: Record<string, string> = {
  disabled: "AI is OFF. Every call goes to staff.",
  test_only: "Only test calls from the simulator. Real callers are not answered by AI.",
  shadow: "AI answers consented test calls only; its orders are marked SHADOW. Do not make them. It never listens to staff calls.",
  human_first_overflow: "Staff answer first. AI only takes calls when staff are busy or do not pick up.",
  ai_first_with_transfer: "AI answers every call and hands off to staff when asked or when stuck.",
};
const yn = (b: boolean) => (b ? "Yes" : "No");

export default function AiControls({ admin }: { admin: boolean }) {
  const { data: s, error, reload } = usePoll(() => api<Settings>("/api/admin/settings"), 10000);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [pick, setPick] = useState("");

  async function kill() {
    if (!window.confirm("Turn the AI OFF now? All new calls will go to staff.")) return;
    setErr(""); setMsg("");
    try { await api("/api/staff/kill-switch", { method: "POST" }); setMsg("AI is OFF."); reload(); }
    catch (e) { setErr(errMsg(e)); }
  }
  async function setMode() {
    if (!pick || !window.confirm(`Change AI mode to "${pick}"?`)) return;
    setErr(""); setMsg("");
    try { await api("/api/admin/settings", { method: "PUT", body: { key: "ai_mode", value: pick } }); setMsg(`Mode set to ${pick}.`); setPick(""); reload(); }
    catch (e) { setErr(errMsg(e)); }
  }
  return (
    <section>
      <button className="killbtn" onClick={kill}>Turn AI OFF now</button>
      {msg && <div className="ok">{msg}</div>}
      {(err || error) && <div className="err">{err || error}</div>}
      {s && <>
        <div className="card">
          <h2>Current mode: {s.ai_mode}</h2>
          <p>{MODE_HELP[s.ai_mode] ?? ""}</p>
          <p className="warn">Changing the mode here does NOT change phone forwarding. Forwarding is set at the phone carrier.</p>
          {admin ? (
            <div className="modes">
              {s.modes.map((m) => (
                <label key={m} className={"mode" + (pick === m ? " on" : "")}>
                  <input type="radio" name="mode" checked={(pick || s.ai_mode) === m} onChange={() => setPick(m)} />
                  <span><b>{m}</b><br /><span className="small">{MODE_HELP[m]}</span></span>
                </label>
              ))}
              <button className="btn primary big" disabled={!pick || pick === s.ai_mode} onClick={setMode}>Save mode</button>
            </div>
          ) : <p className="muted">Only an admin can turn AI back on or change the mode.</p>}
        </div>
        <div className="card">
          <h3>Settings</h3>
          <table className="tbl"><tbody>
            <tr><td>Orders go to</td><td><b>Cassidy's POS</b>, where staff check and send them.</td></tr>
            <tr><td>Greeting</td><td>"{s.greeting}" <br />Owner approved: <b>{yn(s.greeting_owner_approved)}</b></td></tr>
            <tr><td>Order types</td><td>Carryout only, paid at pickup.</td></tr>
            <tr><td>Prices and tax</td><td>Set in the POS back office.</td></tr>
          </tbody></table>
        </div>
      </>}
    </section>
  );
}
