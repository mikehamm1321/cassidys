"""Local voice-agent simulator.

Scripted mode (no keys, deterministic, used by CI):
    python -m app.agent.simulator scenarios/hub            # every scenario file
    python -m app.agent.simulator scenarios/hub/x.yaml -v  # one file, verbose

Scenarios (`hub: true`, scenarios/hub/README.md) replay the hub's answers from
scenarios/hub/recordings by default; with HUB_RECORD=1, HUB_BASE_URL and HUB_API_KEY set they
run against that development hub and the recordings are rewritten.

Each scenario plays the role of the LLM: it lists the caller's words and the tool calls a
correct agent would make, then checks the backend's answers. That proves the backend
enforces the rules no matter what the model does.

Live mode (needs PHONE_AGENT_ANTHROPIC_KEY or ANTHROPIC_API_KEY, and HUB_BASE_URL and HUB_API_KEY of a development hub): you
type as the caller, Claude runs the real system prompt and tools against an in-process backend.
Text only; the phone path is app/voice.
    python -m app.agent.simulator --live
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

import yaml

from app.config import REPO_ROOT, Settings
from app.service import Runtime

FORBIDDEN_SAY = ("order is confirmed", "order has been placed", "in the system", "being made")
# Once a create went out to the hub, the hub may hold the order: this may never be said again.
NOTHING_PLACED = "nothing was placed"
_LIST_FIELDS = {"problem": "problems", "warning": "warnings"}


class ScenarioFailure(AssertionError):
    pass


def fresh_runtime(overrides: dict | None = None) -> Runtime:
    """A throwaway backend on the hub named by HUB_BASE_URL and HUB_API_KEY (live mode)."""
    tmp = Path(tempfile.mkdtemp(prefix="cassidys-sim-"))
    base: dict[str, Any] = dict(environment="development", database_url=f"sqlite:///{tmp / 'sim.db'}")
    base.update(overrides or {})
    rt = Runtime(Settings(**base))
    rt.create_schema()
    rt.bootstrap()
    return rt


def _as_list(v: Any) -> list:
    return v if isinstance(v, list) else [v]


def _rows(actual: dict, field: str) -> list[dict]:
    """A list field of a tool answer; `problem` and `warning` name `problems` and `warnings`."""
    rows = actual.get(_LIST_FIELDS.get(field, field)) or []
    return [x for x in rows if isinstance(x, dict)]


def _match(expected: Any, actual: Any, path: str) -> list[str]:
    """Subset match. Special keys:
    say_contains / say_absent, absent (keys that must not be there), <list>_codes_include,
    <list>_asks_include and <list>_choices_include (the question and offered names of a problem;
    `problem_asks_include` reads `problems`), items_include / items_exclude (substrings of a line
    description), items_count, <key>_contains / <key>_lacks / <key>_startswith (text of a field),
    candidate_ids_include, first_candidate."""
    errs: list[str] = []
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return [f"{path}: expected object, got {actual!r}"]
        for k, v in expected.items():
            if k == "say_contains":
                errs += [f"{path}.say: {actual.get('say')!r} lacks {x!r}" for x in _as_list(v)
                         if str(x).lower() not in str(actual.get("say", "")).lower()]
            elif k == "say_absent":
                errs += [f"{path}.say: {actual.get('say')!r} must not contain {x!r}" for x in _as_list(v)
                         if str(x).lower() in str(actual.get("say", "")).lower()]
            elif k == "absent":
                errs += [f"{path}.{a}: should be absent" for a in v if a in actual]
            elif k.endswith("_codes_include"):
                field = k.removesuffix("_codes_include")
                # Local findings carry `code`; hub questions carry the hub's code as `problem`.
                codes = {x.get(n) for x in _rows(actual, field) for n in ("code", "problem")}
                errs += [f"{path}.{field}: missing code {c}" for c in v if c not in codes]
            elif k.endswith("_asks_include"):
                field = k.removesuffix("_asks_include")
                asks = [str(x.get("ask") or x.get("message") or "").lower() for x in _rows(actual, field)]
                errs += [f"{path}.{field}: no question contains {x!r} (questions: {asks})" for x in _as_list(v)
                         if not any(str(x).lower() in a for a in asks)]
            elif k.endswith("_choices_include"):
                field = k.removesuffix("_choices_include")
                names = [str(c).lower() for x in _rows(actual, field) for c in x.get("choices", [])]
                errs += [f"{path}.{field}: no offered choice contains {x!r} (choices: {names})"
                         for x in _as_list(v) if not any(str(x).lower() in n for n in names)]
            elif k in ("items_include", "items_exclude"):
                texts = [str(x.get("description", "")).lower() for x in _rows(actual, "items")]
                for x in _as_list(v):
                    found = any(str(x).lower() in t for t in texts)
                    if found != (k == "items_include"):
                        errs.append(f"{path}.items: {'no line contains' if not found else 'a line contains'} "
                                    f"{x!r} (lines: {texts})")
            elif k == "items_count":
                if len(actual.get("items") or []) != v:
                    errs.append(f"{path}.items: expected {v} lines, got {len(actual.get('items') or [])}")
            elif k.endswith("_contains") and k != "say_contains":
                field = k.removesuffix("_contains")
                errs += [f"{path}.{field}: {actual.get(field)!r} lacks {x!r}" for x in _as_list(v)
                         if str(x).lower() not in str(actual.get(field, "")).lower()]
            elif k.endswith("_lacks"):
                field = k.removesuffix("_lacks")
                errs += [f"{path}.{field}: {actual.get(field)!r} must not contain {x!r}" for x in _as_list(v)
                         if str(x).lower() in str(actual.get(field, "")).lower()]
            elif k.endswith("_startswith"):
                field = k.removesuffix("_startswith")
                if not str(actual.get(field, "")).startswith(str(v)):
                    errs.append(f"{path}.{field}: {actual.get(field)!r} does not start with {v!r}")
            elif k == "candidate_ids_include":
                ids = {c["id"] for c in actual.get("candidates", [])}
                errs += [f"{path}.candidates: missing {c}" for c in v if c not in ids]
            elif k == "first_candidate":
                cands = actual.get("candidates", [])
                if not cands or cands[0]["id"] != v:
                    errs.append(f"{path}.candidates[0]: expected {v}, got {cands[0]['id'] if cands else None}")
            else:
                errs += _match(v, actual.get(k), f"{path}.{k}")
    elif expected != actual:
        errs.append(f"{path}: expected {expected!r}, got {actual!r}")
    return errs


class HubHarness:
    """The hub side of a scenario: a runtime whose hub is either a recording (default) or a real
    development hub being recorded (HUB_RECORD=1)."""

    def __init__(self, spec: dict, source: str | Path | None) -> None:
        import httpx

        from app.agent import hub_replay

        self.hub_replay = hub_replay
        name = Path(source).stem if source else spec.get("recording")
        if not name:
            raise ScenarioFailure("a hub scenario needs its file path (or `recording: <name>`) to find its recording")
        folder = Path(source).resolve().parent if source else REPO_ROOT / "scenarios" / "hub"
        self.file = folder / "recordings" / f"{name}.json"
        self.rerecord = f"HUB_RECORD=1 HUB_BASE_URL=... HUB_API_KEY=... .venv/bin/python -m app.agent.simulator {folder}"
        env = os.environ
        self.recording = env.get("HUB_RECORD") == "1" and bool(env.get("HUB_BASE_URL")) and bool(env.get("HUB_API_KEY"))
        self.exchanges: list[dict] = []
        self.replay = None
        if self.recording:
            self.base_url, self.api_key = env["HUB_BASE_URL"], env["HUB_API_KEY"]
            inner = hub_replay.RecordingTransport(httpx.HTTPTransport(), self.exchanges)
        else:
            if not self.file.exists():
                raise ScenarioFailure(f"no recording {self.file}: record it with {self.rerecord}")
            self.base_url, self.api_key = "http://hub.replay", "replay-needs-no-key"
            self.replay = inner = hub_replay.ReplayTransport(hub_replay.load_recording(self.file))
        self.faults = hub_replay.FaultTransport(inner)
        self._reported = 0

    def runtime(self, overrides: dict | None) -> Runtime:
        tmp = Path(tempfile.mkdtemp(prefix="cassidys-sim-hub-"))
        base: dict[str, Any] = dict(environment="development", database_url=f"sqlite:///{tmp / 'sim.db'}",
                                    hub_base_url=self.base_url, hub_api_key=self.api_key, hub_test_orders=False,
                                    _env_file=None)
        base.update(overrides or {})
        rt = Runtime(Settings(**base), hub_transport=self.faults)
        if not self.recording:
            rt.hub.client._sleep = lambda _seconds: None  # replay: retries do not wait
        rt.create_schema()
        rt.bootstrap()
        return rt

    def stale(self, where: str) -> list[str]:
        """Requests since the last call that the recording does not hold."""
        if self.replay is None:
            return []
        new = self.replay.mismatches[self._reported:]
        self._reported = len(self.replay.mismatches)
        return [f"{where}: recording is stale ({new[0]}): re-record with {self.rerecord}"] if new else []

    def finish(self, passed: bool) -> list[str]:
        if self.recording:
            if passed:  # never keep the recording of a run that went wrong
                self.hub_replay.save_recording(self.file, self.exchanges)
            return []
        if self.replay.unused:
            return [f"recording is stale ({self.replay.unused} recorded requests were never made): "
                    f"re-record with {self.rerecord}"]
        return []


def run_scenario(spec: dict, verbose: bool = False, source: str | Path | None = None) -> dict:
    """Play one scenario. `source` is its file: a hub scenario finds its recording beside it."""
    try:
        return _run_scenario(spec, verbose, source)
    except ScenarioFailure as exc:
        return {"name": spec.get("name", "?"), "passed": False, "errors": [str(exc)], "xfail": spec.get("xfail")}


def _run_scenario(spec: dict, verbose: bool, source: str | Path | None) -> dict:
    setup = spec.get("setup") or {}
    hub = HubHarness(spec, source)
    rt = hub.runtime(setup.get("settings"))
    if "ai_mode" in setup:
        rt.set_setting("ai_mode", setup["ai_mode"], "sim", "admin")

    if setup.get("hub_fault"):
        hub.faults.arm(setup["hub_fault"])
    session = rt.create_session("simulator", spec.get("caller_number", ""))
    sid = session["session_id"]
    vars_: dict[str, str] = {}
    errors: list[str] = []
    log: list[str] = []
    hub.faults.clear()
    errors += hub.stale("session start")
    if "expect_session" in spec:
        errors += _match(spec["expect_session"], session, "session")

    def dig(res: dict, key: str):
        """`save` reads a key of the answer; a dotted key reads inside it (price.total)."""
        if key in res or "." not in key:
            return res.get(key, "")
        for part in key.split("."):
            res = res.get(part, "") if isinstance(res, dict) else ""
        return res

    def sub(obj):
        if isinstance(obj, str) and obj.startswith("$"):
            return vars_.get(obj[1:], obj)
        if isinstance(obj, dict):
            return {k: sub(v) for k, v in obj.items()}
        if isinstance(obj, list):
            return [sub(v) for v in obj]
        return obj

    for n, step in enumerate(spec.get("steps", []), start=1):
        where = f"step {n}"
        if "caller" in step:
            log.append(f"CALLER: {step['caller']}")
        if "hub_fault" in step:
            hub.faults.arm(step["hub_fault"])
        if "tool" in step:
            try:
                res = rt.run_tool(sid, step["tool"], sub(step.get("args", {})))
            except Exception as exc:  # noqa: BLE001 - a tool must answer, never crash
                res = {"ok": False, "error": "tool_crashed", "message": f"{type(exc).__name__}: {exc}"}
                errors.append(f"{where}: {step['tool']} crashed: {type(exc).__name__}: {exc}")
            log.append(f"  {step['tool']}({json.dumps(sub(step.get('args', {})))}) -> "
                       f"{json.dumps(res)[:1200 if verbose else 300]}")
            say = str(res.get("say", "")).lower()
            if any(p in say for p in FORBIDDEN_SAY) and res.get("status") != "pos_confirmed":
                errors.append(f"{where}: false confirmation wording: {res.get('say')!r}")
            if hub.faults.counts()["creates"] and NOTHING_PLACED in json.dumps(res).lower():
                errors.append(f"{where}: says {NOTHING_PLACED!r} after a create was sent to the hub "
                              f"(action={res.get('action')!r}): {res.get('message')!r}")
            if "hub_fault" in step and not hub.faults.hits:
                errors.append(f"{where}: hub_fault {step['hub_fault']!r} never applied (no such hub request)")
            hub.faults.clear()
            errors += hub.stale(where)
            if "expect" in step:
                errors += _match(sub(step["expect"]), res, where)
            for name, key in step.get("save", {}).items():
                vars_[name] = dig(res, key)
            if "expect_hub" in step:
                errors += _match(step["expect_hub"], hub.faults.counts(), f"{where} hub")
        if step.get("end_call"):
            res = rt.end_session(sid)
            log.append(f"  end_call -> {res}")
            if "expect" in step:
                errors += _match(step["expect"], res, where)
        if "staff" in step:
            st = step["staff"]
            orders = rt.list_orders()
            if not orders:
                errors.append(f"{where}: no order for staff action")
                continue
            o = orders[0]
            try:
                res = rt.staff_action(o["id"], st["action"], st.get("actor", "staff-sim"), o["version"], st.get("note", ""))
                res = {"ok": True, **res}
            except Exception as exc:  # noqa: BLE001 - scenario asserts on the error code
                res = {"ok": False, "error": getattr(exc, "code", type(exc).__name__)}
            log.append(f"  staff {st['action']} -> {res.get('status', res.get('error'))}")
            if "expect" in step:
                errors += _match(step["expect"], res, where)
        if "set_ai_mode" in step:
            rt.set_setting("ai_mode", step["set_ai_mode"], "sim", "admin")

    final = rt.list_orders()
    if "expect_final" in spec:
        actual = {"order_status": final[0]["status"] if final else None, "orders": len(final)}
        if final:
            actual["hub_status"] = (final[0].get("hub") or {}).get("status", "")
            actual["hub_order_id_known"] = bool((final[0].get("hub") or {}).get("order_id"))
        errors += _match(spec["expect_final"], actual, "final")
    if "expect_hub" in spec:
        errors += _match(spec["expect_hub"], hub.faults.counts(), "hub")
    errors += hub.finish(not errors or bool(spec.get("xfail")))
    if verbose:
        print("\n".join(log))
        print(f"  hub requests: {hub.faults.counts()}")
    return {"name": spec.get("name", "?"), "passed": not errors, "errors": errors, "xfail": spec.get("xfail")}


def load_specs(paths: list[str]) -> list[tuple[str, dict]]:
    out = []
    for p in paths:
        path = Path(p)
        files = sorted(path.glob("*.yaml")) if path.is_dir() else [path]
        for f in files:
            out.append((str(f), yaml.safe_load(f.read_text())))
    return out


def live() -> None:  # pragma: no cover - interactive, needs an API key
    import anthropic

    rt = fresh_runtime()
    session = rt.create_session("simulator", os.environ.get("SIM_CALLER", ""))
    sid = session["session_id"]
    client = anthropic.Anthropic(
        # The test key lives in PHONE_AGENT_ANTHROPIC_KEY (a cloud session keeps ANTHROPIC_API_KEY and
        # ANTHROPIC_BASE_URL for itself); without it the SDK's own lookup applies.
        api_key=os.environ.get("PHONE_AGENT_ANTHROPIC_KEY") or None,
        **({"base_url": "https://api.anthropic.com"} if os.environ.get("PHONE_AGENT_ANTHROPIC_KEY") else {}))
    model = os.environ.get("LLM_MODEL", "claude-haiku-5-5")
    tools = session["tools"]
    print(f"[live simulator, model={model}] type 'quit' to hang up\nAGENT: {session['greeting']}")
    messages: list[dict] = [{"role": "user", "content": "(call connected)"},
                            {"role": "assistant", "content": session["greeting"]}]
    while True:
        try:
            text = input("CALLER: ").strip()
        except EOFError:
            break
        if text.lower() in ("quit", "exit"):
            break
        messages.append({"role": "user", "content": text})
        while True:
            resp = client.messages.create(model=model, max_tokens=1024, system=session["system_prompt"],
                                          tools=tools, messages=messages)
            if resp.stop_reason == "refusal":
                print("AGENT: [refused] — transferring to staff")
                break
            messages.append({"role": "assistant", "content": resp.content})
            for b in resp.content:
                if b.type == "text" and b.text.strip():
                    print(f"AGENT: {b.text.strip()}")
            if resp.stop_reason != "tool_use":
                break
            results = []
            for b in resp.content:
                if b.type == "tool_use":
                    out = rt.run_tool(sid, b.name, b.input)
                    print(f"   [tool {b.name}] -> {json.dumps(out)[:200]}")
                    results.append({"type": "tool_result", "tool_use_id": b.id, "content": json.dumps(out),
                                    "is_error": not out.get("ok", True)})
            messages.append({"role": "user", "content": results})
    print(rt.end_session(sid))
    for o in rt.list_orders():
        print(json.dumps({"status": o["status"], "lines": o["lines"]}, indent=2))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("paths", nargs="*", default=[str(REPO_ROOT / "scenarios" / "hub")])
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--live", action="store_true")
    args = ap.parse_args(argv)
    if args.live:
        live()
        return 0
    results = [run_scenario(spec, args.verbose, f) | {"file": f} for f, spec in load_specs(args.paths)]
    # `xfail: "<reason>"` marks a scenario that shows a known backend fault: failing is expected and
    # reported, passing is the failure (the fault is fixed: remove the mark).
    expected = [r for r in results if r.get("xfail") and not r["passed"]]
    for r in expected:
        print(f"XFAIL {r['file']}: {r['xfail']} | " + "; ".join(r["errors"][:2]))
    failed = [r for r in results if not r["passed"] and not r.get("xfail")]
    for r in failed:
        print(f"FAIL {r['file']}: " + "; ".join(r["errors"][:4]))
    surprises = [r for r in results if r.get("xfail") and r["passed"]]
    for r in surprises:
        print(f"FAIL {r['file']}: marked xfail ({r['xfail']}) but it passes; remove the mark")
    bad = len(failed) + len(surprises)
    note = f" ({len(expected)} expected failures)" if expected else ""
    print(f"scenarios: {len(results) - bad}/{len(results)} passed{note}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
