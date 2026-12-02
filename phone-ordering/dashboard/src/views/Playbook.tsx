// "How the assistant talks": the admin edits a draft of the phone assistant's playbook, compares it
// with what is live, publishes it, and can go back to an older version. The safety rules are separate
// and are not editable here.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { diffCounts, diffLines, type DiffOp } from "../diff";
import { errMsg, fmtTime } from "../util";

interface Published { version: number; text: string; published_at: string | null; published_by: string; note: string; is_default: boolean }
interface DraftInfo { text: string; updated_at: string; updated_by: string }
interface HistoryRow { version: number; published_at: string | null; published_by: string; note: string; chars: number }
interface PlaybookData {
  published: Published; draft: DraftInfo | null; history: HistoryRow[];
  limits: { min_chars: number; max_chars: number };
}
interface VersionText { version: number; text: string; published_at: string | null; published_by: string; note: string }

/** Problems from a 422 body ({detail: {problems: [...]}}), if any. */
function problemsOf(e: unknown): string[] | null {
  if (!(e instanceof ApiError) || e.status !== 422) return null;
  const d = (e.data as { detail?: { problems?: unknown } } | null)?.detail;
  return Array.isArray(d?.problems) ? d!.problems.map(String) : null;
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** A confirm dialog: keeps keyboard focus inside and closes on Escape. The screen puts focus back
 *  once it is done (the button that opened it may be disabled while work finishes). */
function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const box = ref.current!;
    const first = box.querySelector<HTMLElement>("[data-autofocus]") ?? box.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? box).focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") { e.preventDefault(); closeRef.current(); return; }
      if (e.key !== "Tab") return;
      const items = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (items.length === 0) { e.preventDefault(); return; }
      const a = items[0], z = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === a || !box.contains(document.activeElement))) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && (document.activeElement === z || !box.contains(document.activeElement))) { e.preventDefault(); a.focus(); }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="overlay" onClick={onClose}>
      <div ref={ref} className={"modal pb-dialog" + (wide ? " pb-wide" : "")} role="dialog" aria-modal="true" aria-labelledby={titleId}
        tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <div className="rowhead"><h2 id={titleId}>{title}</h2><button className="btn" onClick={onClose}>Close</button></div>
        {children}
      </div>
    </div>
  );
}

/** Before/after view. Long runs of unchanged lines are folded so the changes stand out. */
function DiffView({ ops, label }: { ops: DiffOp[]; label: string }) {
  const { added, removed } = diffCounts(ops);
  if (added === 0 && removed === 0) return <p className="muted">No differences: the text is the same.</p>;
  const keep = new Set<number>();
  ops.forEach((o, i) => { if (o.kind !== "same") for (let k = i - 2; k <= i + 2; k++) keep.add(k); });
  const rows: React.ReactNode[] = [];
  const line = (o: DiffOp, i: number) => (
    <li key={i} className={"pb-line " + o.kind}>
      <span className="pb-mark" aria-hidden="true">{o.kind === "added" ? "+" : o.kind === "removed" ? "-" : " "}</span>
      {o.kind !== "same" && <span className="sr-only">{o.kind === "added" ? "Added: " : "Removed: "}</span>}
      <span className="pb-text">{o.text || " "}</span>
    </li>
  );
  let run: number[] = []; // unchanged lines far from any change; folded when there are 3 or more
  const flush = () => {
    if (run.length >= 3) rows.push(<li key={"f" + run[0]} className="pb-fold">{run.length} unchanged lines</li>);
    else run.forEach((i) => rows.push(line(ops[i], i)));
    run = [];
  };
  ops.forEach((o, i) => {
    if (o.kind === "same" && !keep.has(i)) { run.push(i); return; }
    flush();
    rows.push(line(o, i));
  });
  flush();
  return (
    <div>
      <p className="small"><span className="pb-key added">{added} line{added === 1 ? "" : "s"} added</span>{" "}
        <span className="pb-key removed">{removed} line{removed === 1 ? "" : "s"} removed</span></p>
      <ol className="pb-diff" aria-label={label}>{rows}</ol>
    </div>
  );
}

function liveLabel(p: Published): string {
  return p.is_default ? "Built-in text (never changed)" : `Version ${p.version}`;
}

export default function Playbook({ onDirty }: { onDirty?: (dirty: boolean) => void }) {
  const [data, setData] = useState<PlaybookData | null>(null);
  const [loadErr, setLoadErr] = useState<ApiError | Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState("");
  const [baseline, setBaseline] = useState(""); // the text as last saved (draft) or live (no draft)
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState<"" | "save" | "discard" | "publish" | "rollback" | "view">("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [dialog, setDialog] = useState<
    | { kind: "discard" } | { kind: "publish" } | { kind: "compare" }
    | { kind: "view"; v: VersionText } | { kind: "rollback"; row: HistoryRow } | null
  >(null);
  const opener = useRef<HTMLElement | null>(null);
  const wantFocus = useRef(false);
  const closeDialog = useCallback(() => { setDialog(null); wantFocus.current = true; }, []);
  /** Remember the control that opened a dialog, to return focus to it afterwards. */
  const from = (e: React.MouseEvent<HTMLElement>) => { opener.current = e.currentTarget; };
  const dirty = data !== null && text !== baseline;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => { onDirty?.(dirty); }, [dirty, onDirty]);
  useEffect(() => {
    if (!wantFocus.current || dialog || busy) return;
    wantFocus.current = false;
    const o = opener.current as HTMLButtonElement | null;
    if (o && o.isConnected && !o.disabled) o.focus();
    else document.getElementById("pb-text")?.focus();
  }, [dialog, busy]);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  useEffect(() => {
    function warn(e: BeforeUnloadEvent) { if (dirtyRef.current) { e.preventDefault(); e.returnValue = ""; } }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  /** Load from the server. The editor text is only replaced when it has no unsaved changes. */
  const load = useCallback(async (opts: { force?: boolean } = {}) => {
    setLoading(true);
    try {
      const d = await api<PlaybookData>("/api/admin/playbook");
      const base = d.draft ? d.draft.text : d.published.text;
      setData(d); setLoadErr(null); setBaseline(base);
      if (opts.force || !dirtyRef.current) setText(base);
    } catch (e) {
      setLoadErr(e instanceof Error ? e : new Error(String(e)));
    }
    setLoading(false);
  }, []);
  useEffect(() => { void load({ force: true }); }, [load]);

  function clearNotes() { setErr(""); setMsg(""); }

  async function saveDraft(): Promise<string[] | null> {
    setBusy("save"); clearNotes();
    try {
      const r = await api<{ ok: true; draft: DraftInfo; problems: string[] }>("/api/admin/playbook/draft", { method: "PUT", body: { text } });
      const probs = r.problems ?? [];
      setProblems(probs);
      setBaseline(r.draft?.text ?? text);
      setData((d) => (d ? { ...d, draft: r.draft } : d));
      setMsg(probs.length ? "Draft saved, but it has problems to fix before you can publish." : "Draft saved. Callers do not hear it until you publish.");
      setBusy("");
      return probs;
    } catch (e) {
      setErr(`Could not save the draft: ${errMsg(e).replace(/[.!]?$/, ".")} Your text is still here; try again.`);
      setBusy("");
      return null;
    }
  }

  async function discard() {
    setBusy("discard"); clearNotes();
    try {
      await api("/api/admin/playbook/draft", { method: "DELETE" });
      closeDialog(); setProblems([]);
      await load({ force: true });
      setMsg("Draft thrown away. The editor shows the live text again.");
    } catch (e) { setErr(`Could not discard the draft: ${errMsg(e)}`); }
    setBusy("");
  }

  /** Publish button: save unsaved edits first; open the confirm only when the draft has no problems. */
  async function startPublish() {
    if (dirty || !data?.draft) {
      const probs = await saveDraft();
      if (probs === null || probs.length > 0) return;
    } else if (problems.length > 0) {
      clearNotes();
      setErr("Fix the problems listed above and save the draft again before publishing.");
      return;
    }
    clearNotes();
    setDialog({ kind: "publish" });
  }

  async function publish(note: string): Promise<string> {
    setBusy("publish");
    try {
      const r = await api<{ ok: true; version: number }>("/api/admin/playbook/publish", { method: "POST", body: { note } });
      closeDialog(); setProblems([]);
      await load({ force: true });
      setMsg(`Published as version ${r.version}. New calls will use it within 30 seconds.`);
      setBusy("");
      return "";
    } catch (e) {
      setBusy("");
      const probs = problemsOf(e);
      if (probs) {
        setProblems(probs);
        return probs.length ? `Not published. Fix these in the editor, save, and try again: ${probs.join(" · ")}` : "There is no saved draft to publish. Reload and try again.";
      }
      if (e instanceof ApiError && e.status === 409) return "Someone else changed the playbook just now. Close this, press Reload, and check the text again.";
      return `Could not publish: ${errMsg(e)}`;
    }
  }

  async function view(row: HistoryRow) {
    setBusy("view"); clearNotes();
    try {
      const v = await api<VersionText>(`/api/admin/playbook/versions/${row.version}`);
      setDialog({ kind: "view", v });
    } catch (e) { setErr(`Could not open version ${row.version}: ${errMsg(e)}`); }
    setBusy("");
  }

  async function rollback(row: HistoryRow, note: string): Promise<string> {
    setBusy("rollback");
    try {
      const r = await api<{ ok: true; version: number }>("/api/admin/playbook/rollback", { method: "POST", body: { version: row.version, note } });
      closeDialog();
      await load();
      setMsg(`Version ${row.version} is live again (saved as version ${r.version}). New calls will use it within 30 seconds.`);
      setBusy("");
      return "";
    } catch (e) {
      setBusy("");
      const probs = problemsOf(e);
      if (probs?.length) return `Could not go back: ${probs.join(" ")}`;
      return `Could not go back: ${errMsg(e)}`;
    }
  }

  // ---- states before there is data ----
  if (!data) {
    if (loadErr instanceof ApiError && loadErr.status === 403) {
      return <section className="card"><h2>How the assistant talks</h2>
        <p className="big">Only the owner (admin) can change how the assistant talks.</p>
        <p className="muted">You are signed in as staff. Ask the owner if something the assistant says needs to change.</p></section>;
    }
    if (loadErr) {
      return <section className="card"><h2>How the assistant talks</h2>
        <div className="err" role="alert">Could not load the assistant's text: {errMsg(loadErr)}</div>
        <button className="btn primary big" onClick={() => void load({ force: true })} disabled={loading}>{loading ? "Trying..." : "Try again"}</button></section>;
    }
    return <section className="card"><h2>How the assistant talks</h2><p role="status">Loading...</p></section>;
  }

  const p = data.published;
  const { min_chars, max_chars } = data.limits;
  const n = text.length;
  const countTone = n > max_chars || n < min_chars ? "bad" : n > max_chars * 0.9 ? "near" : "";
  const countHelp = n > max_chars ? ` Too long by ${(n - max_chars).toLocaleString()}.` : n < min_chars ? ` Too short: at least ${min_chars.toLocaleString()} needed.` : "";
  const changedFromLive = text !== p.text;
  const anyBusy = busy !== "";

  return (
    <section>
      <div className="rowhead">
        <h2>How the assistant talks <span className="small muted pb-sub">playbook</span></h2>
        <button className="btn" onClick={() => {
          if (dirty && !window.confirm("Reloading keeps your unsaved changes in the editor. Continue?")) return;
          void load();
        }} disabled={loading}>{loading ? "Loading..." : "Reload"}</button>
      </div>
      <p className="muted pb-safety">The safety rules are separate and cannot be changed here: prices only come from the shop's system, the assistant never says an order is "confirmed", and it never takes card numbers.</p>

      <div className="card pb-live">
        <h3>Live now: {liveLabel(p)}</h3>
        {p.is_default
          ? <p>Nothing has been published yet, so the assistant uses its built-in text.</p>
          : <p>Published {fmtTime(p.published_at)} by <b>{p.published_by || "-"}</b>{p.note ? <> · "{p.note}"</> : null}</p>}
        <p className="small muted">A new version is used by calls that start after you publish (within about 30 seconds). Calls already going keep the text they started with.</p>
      </div>

      {msg && <div className="ok" role="status">{msg}</div>}
      {err && <div className="err" role="alert">{err}</div>}
      {problems.length > 0 && (
        <div className="err pb-problems" role="alert">
          <b>Fix these before you can publish:</b>
          <ul>{problems.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </div>
      )}

      <div className="card">
        <div className="rowhead">
          <h3>{data.draft ? "Your draft" : "Edit a draft"}</h3>
          <span className="small muted" role="status">
            {dirty ? <b className="pb-unsaved">Not saved yet</b>
              : data.draft ? `Draft saved ${fmtTime(data.draft.updated_at)} by ${data.draft.updated_by || "-"}`
              : "Starts from the live text. Callers hear nothing new until you publish."}
          </span>
        </div>
        <label htmlFor="pb-text" className="sr-only">Assistant text (draft)</label>
        <textarea id="pb-text" className="pb-editor" value={text} spellCheck
          aria-describedby="pb-count" disabled={busy === "save" || busy === "publish"}
          onChange={(e) => { setText(e.target.value); setMsg(""); }} />
        <div id="pb-count" className={"small pb-count " + countTone} aria-live="polite">
          {n.toLocaleString()} characters (allowed {min_chars.toLocaleString()} to {max_chars.toLocaleString()}).{countHelp}
        </div>
        <div className="actions">
          <button className="btn primary big" onClick={() => void saveDraft()} disabled={anyBusy || !dirty}>
            {busy === "save" ? "Saving..." : "Save draft"}</button>
          <button className="btn big" onClick={(e) => { from(e); clearNotes(); setDialog({ kind: "compare" }); }} disabled={anyBusy || !changedFromLive}>
            Compare with live</button>
          <button className="btn big pb-publish" onClick={(e) => { from(e); void startPublish(); }} disabled={anyBusy || !changedFromLive}>
            {busy === "publish" ? "Publishing..." : "Publish..."}</button>
          <button className="btn danger big" onClick={(e) => { from(e); clearNotes(); setDialog({ kind: "discard" }); }} disabled={anyBusy || (!data.draft && !dirty)}>
            Discard draft</button>
        </div>
        {!changedFromLive && <p className="small muted">This is the same as the live text. Make a change to publish.</p>}
      </div>

      <div className="card">
        <h3>Earlier versions</h3>
        {data.history.length === 0 ? <p className="muted">Nothing published yet.</p> : (
          <ul className="pb-history">
            {data.history.map((h) => {
              const isLive = !p.is_default && h.version === p.version;
              return (
                <li key={h.version}>
                  <div className="pb-hinfo">
                    <b>Version {h.version}</b>{isLive && <span className="pill pb-livepill">Live now</span>}
                    <div className="small">{fmtTime(h.published_at)} by {h.published_by || "-"} · {h.chars.toLocaleString()} characters</div>
                    {h.note && <div className="small muted">"{h.note}"</div>}
                  </div>
                  <div className="pb-hact">
                    <button className="btn" onClick={(e) => { from(e); void view(h); }} disabled={anyBusy} aria-label={`View version ${h.version}`}>View</button>
                    {!isLive && <button className="btn" onClick={(e) => { from(e); clearNotes(); setDialog({ kind: "rollback", row: h }); }} disabled={anyBusy}
                      aria-label={`Go back to version ${h.version}`}>Go back to this version</button>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {dialog?.kind === "discard" && (
        <Dialog title="Throw away this draft?" onClose={() => closeDialog()}>
          <p>Your draft{dirty ? " and your unsaved changes" : ""} will be deleted. What callers hear does not change.</p>
          <div className="actions">
            <button className="btn danger big" onClick={() => void discard()} disabled={busy === "discard"}>{busy === "discard" ? "Discarding..." : "Yes, throw it away"}</button>
            <button className="btn big" data-autofocus onClick={() => closeDialog()}>Keep my draft</button>
          </div>
        </Dialog>
      )}
      {dialog?.kind === "compare" && (
        <Dialog title="Your text compared with live" onClose={() => closeDialog()} wide>
          <DiffView ops={diffLines(p.text, text)} label="Changes from the live text" />
        </Dialog>
      )}
      {dialog?.kind === "publish" && (
        <PublishDialog before={p.text} after={text} onClose={() => closeDialog()} onPublish={publish} busy={busy === "publish"} />
      )}
      {dialog?.kind === "view" && (
        <Dialog title={`Version ${dialog.v.version} (read only)`} onClose={() => closeDialog()} wide>
          <p className="small">Published {fmtTime(dialog.v.published_at)} by {dialog.v.published_by || "-"}{dialog.v.note ? ` · "${dialog.v.note}"` : ""}</p>
          <pre className="pb-readonly" tabIndex={0} aria-label={`Text of version ${dialog.v.version}`}>{dialog.v.text}</pre>
        </Dialog>
      )}
      {dialog?.kind === "rollback" && (
        <RollbackDialog row={dialog.row} onClose={() => closeDialog()} onGo={rollback} busy={busy === "rollback"} />
      )}
    </section>
  );
}

function PublishDialog({ before, after, onClose, onPublish, busy }: {
  before: string; after: string; onClose: () => void; onPublish: (note: string) => Promise<string>; busy: boolean;
}) {
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  return (
    <Dialog title="Publish this text?" onClose={onClose} wide>
      <p className="big">New calls will use this within 30 seconds.</p>
      <p className="small muted">Calls already going keep the old text.</p>
      <h3>What changes</h3>
      <DiffView ops={diffLines(before, after)} label="Changes from the live text" />
      <label>What did you change? (a short note, required)
        <input data-autofocus value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="For example: mention the Tuesday special" />
      </label>
      {err && <div className="err" role="alert">{err}</div>}
      <div className="actions">
        <button className="btn primary big" disabled={busy || !note.trim()} onClick={async () => { setErr(""); setErr(await onPublish(note.trim())); }}>
          {busy ? "Publishing..." : "Publish now"}</button>
        <button className="btn big" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  );
}

function RollbackDialog({ row, onClose, onGo, busy }: {
  row: HistoryRow; onClose: () => void; onGo: (row: HistoryRow, note: string) => Promise<string>; busy: boolean;
}) {
  const [note, setNote] = useState(`Went back to version ${row.version}`);
  const [err, setErr] = useState("");
  return (
    <Dialog title={`Go back to version ${row.version}?`} onClose={onClose}>
      <p>Version {row.version} becomes live again as a new version. New calls will use it within 30 seconds.</p>
      <label>Note
        <input data-autofocus value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
      </label>
      {err && <div className="err" role="alert">{err}</div>}
      <div className="actions">
        <button className="btn primary big" disabled={busy || !note.trim()} onClick={async () => { setErr(""); setErr(await onGo(row, note.trim())); }}>
          {busy ? "Working..." : "Go back to this version"}</button>
        <button className="btn big" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  );
}
