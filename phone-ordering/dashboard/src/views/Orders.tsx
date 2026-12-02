import { useEffect, useRef, useState } from "react";
import { api, type Order } from "../api";
import { usePoll } from "../usePoll";
import { errMsg, fmtTime } from "../util";
import { HubOrderCard, groupOf, needsPerson } from "./HubOrder";

type OrderTab = "needs" | "pending" | "abandoned" | "done";
const TAB_ORDER: OrderTab[] = ["needs", "pending", "abandoned", "done"];
const LABELS: Record<OrderTab, string> = {
  needs: "Check the POS", pending: "Handed to the POS", abandoned: "Abandoned / Transferred", done: "Done",
};

let audioCtx: AudioContext | null = null;
function beep() {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = audioCtx ?? new AC();
    void audioCtx.resume();
    const t = audioCtx.currentTime;
    for (let i = 0; i < 2; i++) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = i ? 1100 : 800;
      g.gain.setValueAtTime(0.25, t + i * 0.25);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.25 + 0.2);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(t + i * 0.25); o.stop(t + i * 0.25 + 0.22);
    }
  } catch { /* sound is optional */ }
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="rowhead"><h2>{title}</h2><button className="btn" onClick={onClose}>Close</button></div>
        {children}
      </div>
    </div>
  );
}

function ActionDialog({ o, action, onClose, onDone }: { o: Order; action: string; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const titles: Record<string, string> = { reject: "Reject order", entered_in_pos: "Mark as handled" };
  async function go() {
    setBusy(true); setErr("");
    try {
      const body: Record<string, unknown> = { action, version: o.version, note };
      await api(`/api/staff/orders/${o.id}/action`, { method: "POST", body });
      onDone();
    } catch (e) {
      setErr(errMsg(e));
      if (e instanceof Error && "code" in e && (e as { code: string }).code === "stale") setStale(true);
    }
    setBusy(false);
  }
  const canGo = action !== "reject" || note.trim().length > 0;
  return (
    <Modal title={`${titles[action] ?? action}: order for ${o.draft.customer.first_name.trim() || "the caller"}`} onClose={onClose}>
      {action === "entered_in_pos" && (
        <p>Use this once the order is dealt with on the POS: you found it there and sent it, or you entered it by hand.
          This only closes it on this screen. It does not send anything to the POS.</p>
      )}
      {action === "reject" && (
        <p>Use this when the order will not be made. This only closes it on this screen: if the POS has the order,
          cancel it there too.</p>
      )}
      <label>{action === "reject" ? "Reason (required)" : "Note (optional)"}
        <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
      </label>
      {err && <div className="err">{err}{stale && " Close this and reload the list."}</div>}
      <div className="actions">
        <button className={"btn big " + (action === "reject" ? "danger" : "primary")} disabled={busy || !canGo || stale} onClick={go}>
          {busy ? "Working..." : titles[action] ?? action}
        </button>
        {stale && <button className="btn big" onClick={onDone}>Reload</button>}
        <button className="btn big" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

function Detail({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, error } = usePoll(() => api<Order>(`/api/staff/orders/${id}`), 0);
  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="rowhead"><h2>Order history</h2><button className="btn" onClick={onClose}>Close</button></div>
        {error && <div className="err">{error}</div>}
        {!data && !error && <p>Loading...</p>}
        {data && <>
          <p>Status: <b>{data.status.replace(/_/g, " ")}</b> (version {data.version})</p>
          <table className="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead>
            <tbody>
              {(data.events ?? []).map((e, i) => (
                <tr key={i}>
                  <td>{fmtTime(e.at)}</td><td>{e.actor} ({e.role})</td>
                  <td>{e.action}{e.from || e.to ? ` (${e.from ?? "-"} to ${e.to ?? "-"})` : ""}
                    {typeof e.data === "object" && e.data !== null && Object.keys(e.data).length > 0
                      ? <div className="small muted">{JSON.stringify(e.data)}</div> : null}</td>
                </tr>
              ))}
            </tbody></table>
        </>}
      </aside>
    </div>
  );
}

export default function Orders({ onPending }: { onPending: (n: number) => void }) {
  const [tab, setTab] = useState<OrderTab>("pending");
  const [sound, setSound] = useState(false);
  const [detail, setDetail] = useState("");
  const [act, setAct] = useState<{ o: Order; action: string } | null>(null);
  const { data, error, reload } = usePoll(() => api<Order[]>("/api/staff/orders"), 4000);
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!data) return;
    // Orders a person must deal with from this screen. An order waiting on the POS is handled there
    // (the POS shows its own banner), so it does not count here; one the POS may have lost does.
    const pend = data.filter(needsPerson);
    onPending(pend.length);
    document.title = pend.length ? `(${pend.length}) Cassidy's Orders` : "Cassidy's Orders";
    if (seen.current === null) { seen.current = new Set(pend.map((o) => o.id)); return; }
    const added = pend.filter((o) => !seen.current!.has(o.id));
    if (added.length) {
      added.forEach((o) => seen.current!.add(o.id));
      setFresh((f) => new Set([...f, ...added.map((o) => o.id)]));
      if (sound) beep();
    }
  }, [data, sound, onPending]);

  const all = data ?? [];
  const counts = (t: OrderTab) => all.filter((o) => groupOf(o) === t).length;
  const shown = all.filter((o) => groupOf(o) === tab);
  const needs = counts("needs");
  return (
    <section>
      {needs > 0 && tab !== "needs" && (
        <button className="needsbar" onClick={() => setTab("needs")}>
          <span aria-hidden="true">&#9888;</span> {needs === 1 ? "1 phone order needs" : `${needs} phone orders need`} a check on the POS.
          <span className="needsbar-go">Show</span>
        </button>
      )}
      <div className="toolbar">
        <div className="tabs">
          {TAB_ORDER.map((t) => (
            <button key={t} className={"tab" + (tab === t ? " on" : "") + (t === "needs" && needs > 0 ? " attn" : "")}
              aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t === "needs" && needs > 0 && <span aria-hidden="true">&#9888; </span>}{LABELS[t]} ({counts(t)})
            </button>
          ))}
        </div>
        <label className="check"><input type="checkbox" checked={sound} onChange={(e) => { setSound(e.target.checked); if (e.target.checked) beep(); }} /> Sound alerts</label>
      </div>
      {error && <div className="err">Connection problem: {error}</div>}
      {data && shown.length === 0 && <p className="muted">Nothing here.</p>}
      <div className="cards">
        {shown.map((o) => (
          <div key={o.id} className={fresh.has(o.id) && needsPerson(o) ? "fresh" : ""} onMouseEnter={() => fresh.has(o.id) && setFresh((f) => { const n = new Set(f); n.delete(o.id); return n; })}>
            <HubOrderCard o={o} onOpen={() => setDetail(o.id)} onAct={(ord, a) => setAct({ o: ord, action: a })} />
          </div>
        ))}
      </div>
      {detail && <Detail id={detail} onClose={() => setDetail("")} />}
      {act && <ActionDialog o={act.o} action={act.action} onClose={() => setAct(null)} onDone={() => { setAct(null); reload(); }} />}
    </section>
  );
}
