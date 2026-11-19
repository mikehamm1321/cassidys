// A phone order. Staff check and send it on Cassidy's POS, so this card only says where the order is
// and what a person should do.
import type { Order } from "../api";
import { fmtPhone, fmtTime, money } from "../util";

export type HubState = "waiting" | "unknown" | "mismatch" | "test" | "not_sent" | "sent" | "cancelled" | "closed" | "unsent";
export type OrderGroup = "needs" | "pending" | "abandoned" | "done";

export function hubState(o: Order): HubState {
  const hs = o.hub?.status ?? "";
  if (o.status === "rejected" || o.status === "entered_in_pos" || o.status === "pos_confirmed") return "closed";
  if (o.draft.hub?.mismatch) return "mismatch";
  if (o.status === "pos_uncertain" || hs === "UNKNOWN") return "unknown";
  if (o.status === "abandoned" || o.status === "transferred") return "not_sent";
  if (hs === "SENT") return "sent";
  if (hs === "CANCELLED") return "cancelled";
  if (hs === "NOT_SENT_TEST_CALL") return "test";
  if (hs === "WAITING_FOR_STAFF") return "waiting";
  return "unsent";
}

export function groupOf(o: Order): OrderGroup {
  const st = hubState(o);
  if (st === "unknown" || st === "mismatch" || st === "unsent") return "needs";
  if (st === "sent" || st === "cancelled" || st === "closed") return "done";
  if (st === "not_sent") return "abandoned";
  return "pending";
}
/** Does a person have to do something about this order from this screen? */
export const needsPerson = (o: Order): boolean => groupOf(o) === "needs";

type IconName = "clock" | "alert" | "test" | "hangup" | "check" | "cross";
function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, React.ReactNode> = {
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    alert: <><path d="M12 3 2 20h20L12 3z" /><path d="M12 10v4.5M12 17.2v.3" /></>,
    test: <><path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 18l-5-9V3" /><path d="M7.5 15h9" /></>,
    hangup: <><path d="M3 15c5-5 13-5 18 0l-2.5 2.5-3-1.5v-2.5c-2.3-.7-4.7-.7-7 0V16l-3 1.5L3 15z" /><path d="M5 5l14 14" /></>,
    check: <><circle cx="12" cy="12" r="9" /><path d="M8 12.5l3 3 5-6" /></>,
    cross: <><circle cx="12" cy="12" r="9" /><path d="M9 9l6 6M15 9l-6 6" /></>,
  };
  return (
    <svg className="hubicon" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{paths[name]}</svg>
  );
}

interface StateText { tone: "wait" | "alert" | "quiet" | "done"; icon: IconName; label: string; title: string; body: string }

function stateText(o: Order, st: HubState, name: string): StateText {
  const ref = o.draft.hub?.external_id ?? "";
  const refText = ref ? ` (reference ${ref})` : "";
  switch (st) {
    case "waiting": return {
      tone: "wait", icon: "clock", label: "On the POS", title: "On the POS, waiting for a check.",
      body: "Open AI orders on the POS, check it with the caller's details and send it to the kitchen.",
    };
    case "unknown": return {
      tone: "alert", icon: "alert", label: "Check the POS", title: "The POS may or may not have this order.",
      body: `Look for an AI phone order for ${name} on the POS${refText}. If it is there, check and send it there. If not, enter it by hand.`,
    };
    case "mismatch": return {
      tone: "alert", icon: "alert", label: "Check the POS",
      title: "The POS has an order from this call that differs from what the caller agreed to.",
      body: `Check it on the POS with the caller before sending it${refText}.`,
    };
    case "test": return {
      tone: "quiet", icon: "test", label: "Test call", title: "Test call: nothing was sent to the shop.", body: "",
    };
    case "not_sent": return {
      tone: "quiet", icon: "hangup", label: o.status === "transferred" ? "Transferred" : "Hung up",
      title: o.status === "transferred"
        ? "The caller was transferred before agreeing. Nothing was sent to the POS."
        : "The caller hung up before agreeing. Nothing was sent to the POS.",
      body: "",
    };
    case "sent": return { tone: "done", icon: "check", label: "Sent", title: "Finished: sent to the kitchen from the POS.", body: "" };
    case "cancelled": return { tone: "done", icon: "cross", label: "Cancelled", title: "Finished: cancelled on the POS.", body: "" };
    case "closed": return o.status === "rejected"
      ? { tone: "done", icon: "cross", label: "Rejected", title: "Closed here: rejected.", body: "" }
      : { tone: "done", icon: "check", label: "Handled", title: "Closed here: marked as handled.", body: "" };
    default: return {
      tone: "alert", icon: "alert", label: "Not on the POS", title: "This order was not sent to the POS.",
      body: `If ${name} still wants it, enter it on the POS by hand, then close it here.`,
    };
  }
}

export function HubOrderCard({ o, onOpen, onAct }: { o: Order; onOpen: () => void; onAct: (o: Order, a: string) => void }) {
  const d = o.draft, c = d.customer, f = d.fulfillment;
  const st = hubState(o);
  const name = c.first_name.trim() || "the caller";
  const t = stateText(o, st, name);
  const last4 = (c.phone || "").replace(/\D/g, "").slice(-4);
  const free = o.hub?.free ?? [];
  const q = o.quote;
  // Only an order the POS may hold, or one that never got there, is closed from this screen.
  // (staff_action allows entered_in_pos and reject from pos_uncertain and from pending_review.)
  const canClose = ((st === "unknown" || st === "mismatch") && o.status === "pos_uncertain")
    || (st === "unsent" && (o.status === "pending_review" || o.status === "accepted"));
  const callBack = canClose || o.status === "abandoned" || o.status === "transferred";
  const delivery = f.order_type === "DELIVERY";
  const addr = [c.address1, c.address2, c.city, c.state, c.zip].filter(Boolean).join(", ");
  return (
    <article className={"card order hubcard hub-" + t.tone}>
      <div className={"hubstate " + t.tone} role={t.tone === "alert" ? "alert" : "status"}>
        <Icon name={t.icon} />
        <div>
          <div className="hubstate-title">{t.title}</div>
          {t.body && <div className="hubstate-body">{t.body}</div>}
        </div>
      </div>
      <div className="rowhead">
        <h3>AI phone order <span className={"pill hubpill " + t.tone}>{t.label}</span>
          {o.shadow && st !== "test" && <span className="pill hubpill quiet">Test call</span>}</h3>
        <span className="muted">{fmtTime(o.created_at)}</span>
      </div>
      <div className="grid2">
        <div>
          <div className="big">{c.first_name.trim() || "(no name)"}</div>
          {/* Staff may have to call back when the order needs a person or never reached the POS. */}
          {callBack && c.phone
            ? <div>Callback number <b>{fmtPhone(c.phone)}</b></div>
            : <div>Callback number ends in <b>{last4 || "????"}</b></div>}
          <div><b>{f.order_type ?? "?"}</b>{delivery && addr ? ` - ${addr}` : ""}{f.requested_time ? <> · Time: <b>{f.requested_time}</b></> : null}</div>
          {d.hub?.external_id && <div className="small muted hubref">Reference: {d.hub.external_id}</div>}
        </div>
        <div className="quote hubquote">
          <div className="small">{st === "mismatch" ? "Price the caller agreed to (quoted by the POS)" : "Price from the POS"}</div>
          {q && q.total !== null ? <>
            {q.subtotal !== null && <div className="qrow"><span>Subtotal</span><span>{money(q.subtotal)}</span></div>}
            {q.tax !== null && <div className="qrow"><span>Tax</span><span>{money(q.tax)}</span></div>}
            <div className="qrow big"><span>POS total</span><span>{money(q.total)}</span></div>
          </> : <div className="muted">The POS has not priced this order.</div>}
        </div>
      </div>
      <ul className="lines">
        {o.lines.map((l, i) => <li key={l.line_id || i}><div className="big hubline">{l.description || "(no description)"}</div></li>)}
        {o.lines.length === 0 && <li className="muted">No items.</li>}
      </ul>
      {free.length > 0 && <div className="hubfree"><b>Free with this order:</b> {free.join(", ")}</div>}
      {d.order_instructions && <div className="note">Order note: {d.order_instructions}</div>}
      {d.staff_notes && <pre className="staffnotes">{d.staff_notes}</pre>}
      {d.confirmations.consent_utterance && <div className="small muted">Caller said: "{d.confirmations.consent_utterance}"</div>}
      <div className="actions hubactions">
        {canClose && <>
          <button className="btn primary" onClick={() => onAct(o, "entered_in_pos")}>Mark as handled</button>
          <button className="btn danger" onClick={() => onAct(o, "reject")}>Reject</button>
        </>}
        <button className="btn" onClick={onOpen}>Details</button>
      </div>
    </article>
  );
}
