import { useCallback, useEffect, useRef, useState } from "react";
import { api, getToken, setToken, setUnauthorizedHandler, type Me } from "./api";
import { errMsg } from "./util";
import Orders from "./views/Orders";
import Live from "./views/Live";
import AiControls from "./views/AiControls";
import Audit from "./views/Audit";
import Playbook from "./views/Playbook";

type Tab = "orders" | "live" | "ai" | "playbook" | "menu" | "audit";

function Login({ onDone }: { onDone: (m: Me) => void }) {
  const [token, setTok] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr("");
    setToken(token.trim());
    try { onDone(await api<Me>("/api/me")); }
    catch (x) { setToken(""); setErr(errMsg(x) === "Not signed in." ? "That token is not valid." : errMsg(x)); }
    setBusy(false);
  }
  return (
    <div className="login">
      <form onSubmit={submit} className="card">
        <h1>Cassidy's Orders</h1>
        <label>Access token
          <input type="password" value={token} onChange={(e) => setTok(e.target.value)} autoFocus autoComplete="off" />
        </label>
        {err && <div className="err">{err}</div>}
        <button className="btn primary big" disabled={busy || !token.trim()}>Sign in</button>
      </form>
    </div>
  );
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [checking, setChecking] = useState(!!getToken());
  const [tab, setTab] = useState<Tab>("orders");
  const [pending, setPending] = useState(0);
  // The playbook editor reports unsaved changes so leaving it (tab or log out) can ask first.
  const unsaved = useRef(false);
  const onDirty = useCallback((d: boolean) => { unsaved.current = d; }, []);
  const okToLeave = () => !unsaved.current || window.confirm("Your changes to how the assistant talks are not saved. Leave without saving?");

  const logout = useCallback(() => { setToken(""); setMe(null); document.title = "Cassidy's Orders"; }, []);
  useEffect(() => { setUnauthorizedHandler(logout); }, [logout]);
  useEffect(() => {
    if (!getToken()) return;
    api<Me>("/api/me").then(setMe).catch(() => setToken("")).finally(() => setChecking(false));
  }, []);

  if (checking) return <div className="login"><p>Loading...</p></div>;
  if (!me) return <Login onDone={setMe} />;

  const admin = me.role === "admin";
  const tabs: [Tab, string, boolean][] = [
    ["orders", "Orders", true], ["live", "Live", true], ["ai", "AI controls", true],
    ["playbook", "How the assistant talks", admin], ["menu", "Menu", true],
    ["audit", "Audit", admin],
  ];
  return (
    <div className="app">
      <header className="top">
        <strong className="brand">Cassidy's</strong>
        <nav>
          {tabs.filter((t) => t[2]).map(([k, label]) => (
            <button key={k} className={"navbtn" + (tab === k ? " on" : "")} aria-current={tab === k ? "page" : undefined} onClick={() => { if (k !== tab && okToLeave()) setTab(k); }}>
              {label}{k === "orders" && pending > 0 ? <span className="badge">{pending}</span> : null}
            </button>
          ))}
        </nav>
        <span className="who">{me.name} ({me.role})</span>
        <button className="btn" onClick={() => { if (okToLeave()) logout(); }}>Log out</button>
      </header>
      <main>
        {/* Orders stays mounted so polling and the alert sound keep working on other tabs. */}
        <div hidden={tab !== "orders"}><Orders onPending={setPending} /></div>
        {tab === "live" && <Live />}
        {tab === "ai" && <AiControls admin={admin} />}
        {tab === "menu" && (
          <section className="card">
            <h2>Menu</h2>
            <p className="big">The menu, prices and sold-out items are managed in the POS back office.</p>
            <p className="muted">The phone agent reads the menu from Cassidy's POS, so there is nothing to upload or mark sold out here.</p>
          </section>
        )}
        {tab === "playbook" && admin && <Playbook onDirty={onDirty} />}
        {tab === "audit" && admin && <Audit />}
      </main>
    </div>
  );
}
