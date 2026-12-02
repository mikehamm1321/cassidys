"""Real-model text calls against a DEVELOPMENT hub: the whole agent as the voice worker builds it.

    POS_DIR=<cassidys-pos checkout> scripts/dev_stack.sh up && source .devstack/env.hub
    .venv/bin/python scripts/live_text_call.py --model claude-haiku-5-5 --model claude-sonnet-5-5
    .venv/bin/python scripts/live_text_call.py --only SCN_E7KUC25Cen87 --model claude-sonnet-5-5

Each scenario of scenarios/livekit/core.yaml (plus the hub-state scenarios of
scenarios/livekit/text_harness.yaml) is one call: a caller model plays the persona, the agent answers
through the worker's own model setup and tools, tool calls run through the real backend in process
(channel "phone", HUB_TEST_ORDERS=true), so orders really reach the dev hub as AI phone drafts. The
ground truth of each order is priced by the hub itself before the call. Prints a PASS/FAIL table;
writes one transcript per scenario and summary.json under logs/live/<time>/ (gitignored).
Costs money (the key is PHONE_AGENT_ANTHROPIC_KEY, never printed). Never point it at the shop's hub.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.chdir(ROOT)

import anthropic  # noqa: E402
import yaml  # noqa: E402
from sqlalchemy import select  # noqa: E402

from app.agent import live_call as lc  # noqa: E402
from app.config import Settings  # noqa: E402
from app.db import models as m  # noqa: E402
from app.db.session import db  # noqa: E402
from app.orders.models import OrderDraft  # noqa: E402
from app.service import Runtime  # noqa: E402

CORE = ROOT / "scenarios/livekit/core.yaml"
CHECKS = ROOT / "scenarios/livekit/text_harness.yaml"
MAX_CALLER_TURNS = 24


def load() -> list[dict]:
    checks = yaml.safe_load(CHECKS.read_text())
    out = []
    for sc in yaml.safe_load(CORE.read_text())["scenarios"] + checks.get("extra_scenarios", []):
        spec = dict(checks["checks"].get(sc["id"], {}))
        out.append({**sc, "spec": spec})
    return out


def runtime() -> Runtime:
    if not os.environ.get("HUB_BASE_URL") or not os.environ.get("HUB_API_KEY"):
        sys.exit("source .devstack/env.hub first (a development hub, never the shop's)")
    tmp = Path(tempfile.mkdtemp())
    rt = Runtime(Settings(_env_file=None, environment="development", hub_test_orders=True,
                          database_url=f"sqlite:///{tmp / 'live.db'}"))
    rt.create_schema()
    rt.bootstrap()
    return rt


def soldout(ids: list[str], state: str) -> None:
    pos = os.environ.get("POS_DIR")
    if not pos:
        raise RuntimeError("set POS_DIR to mark toppings sold out on the dev hub")
    for i in ids:
        r = subprocess.run(["bash", "scripts/dev_stack.sh", "soldout", i, state], capture_output=True, text=True,
                           env={**os.environ, "POS_DIR": pos})
        if r.returncode:
            raise RuntimeError(f"soldout {i} {state}: {r.stdout[-200:]} {r.stderr[-200:]}")


def truth(rt: Runtime, lines: list[dict], no_ranch: bool) -> dict:
    """The ground truth order priced by the hub (the only pricer): a scripted session, no model."""
    sid = rt.create_session("simulator", "8315550100")["session_id"]
    for args in lines:
        r = rt.run_tool(sid, "add_item", args)
        if not r.get("ok", True) or r.get("problems"):
            raise RuntimeError(f"ground truth line refused by the hub: {args} -> {r}")
    rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP", "no_ranch": no_ranch})
    rt.run_tool(sid, "set_customer", {"first_name": "Test", "phone": "8315550100", "confirm_phone": "8315550100"})
    v = rt.run_tool(sid, "validate_order", {})
    if not v.get("ready"):
        raise RuntimeError(f"ground truth not ready: {v}")
    draft = _draft(sid)
    rt.end_session(sid)
    return {"total_cents": lc.dollars_to_cents(v["price"]["total"]),
            "canonical": lc.canonical_order(draft.model_dump(mode="json")["hub_items"]),
            "replay": v["replay_text"]}


def _draft(sid: str) -> OrderDraft:
    with db() as s:
        o = s.scalar(select(m.Order).where(m.Order.session_id == sid))
        return OrderDraft.model_validate(o.draft)


def final_state(rt: Runtime, sid: str) -> dict:
    d = _draft(sid)
    items = d.model_dump(mode="json").get("hub_items", [])
    out = {"status": d.status.value, "canonical": lc.canonical_order(items), "no_ranch": d.no_ranch,
           "descriptions": [x.get("description", "") for x in d.hub.get("lines", [])],
           "hub_order_id": d.hub.get("order_id", ""), "hub_status": None, "hub_total_cents": None}
    if out["hub_order_id"]:
        # Through the relay the GET is not offered: VERIFY_HUB_BASE_URL / VERIFY_HUB_API_KEY name the hub
        # to read the finished order back from (a separate client). Without them, the runtime's own client.
        client = rt.hub.client
        if os.environ.get("VERIFY_HUB_BASE_URL") and os.environ.get("VERIFY_HUB_API_KEY"):
            from app.hub.client import HubClient
            client = HubClient(os.environ["VERIFY_HUB_BASE_URL"], os.environ["VERIFY_HUB_API_KEY"], timeout=8.0, retries=1)
        try:
            got = client._json("GET", f"/integrations/ai-orders/{out['hub_order_id']}")
        except Exception as exc:  # noqa: BLE001 - the relay's order id may not exist on the hub
            # Through the relay the order has the relay's id, which the hub does not know. What is checked
            # then is the answer the relay gave the backend when it took the order (the backend itself
            # only says "sent" when that answer is WAITING_FOR_STAFF at the total the caller agreed to).
            out["hub_read_note"] = (f"not read back from the hub ({type(exc).__name__}); status and total are "
                                    "the relay's answer to the create")
            out["hub_status"], out["hub_total_cents"] = d.hub.get("status"), d.hub.get("total_cents")
            return out
        out["hub_status"] = got.get("status")
        out["hub_total_cents"] = (got.get("quote") or {}).get("totalCents", got.get("totalCents"))
        out["hub_lines"] = [ln.get("name") or ln.get("description") for ln in (got.get("quote") or {}).get("lines", [])]
    return out


def describe(final: dict) -> str:
    if not final.get("hub_order_id"):
        return f"No order on the shop's system (backend status {final['status']})."
    total = final["hub_total_cents"]
    return (f"Order {final['hub_status']}, total ${total / 100:.2f}" if total is not None else "total unknown") + \
        f"; lines: {final['descriptions']}; no_ranch={final['no_ranch']}" + \
        (f" [{final['hub_read_note']}]" if final.get("hub_read_note") else "")


async def one_call(rt, sc: dict, model: str, effort: str, client, caller_model: str, grader_model: str | None,
                   out_dir: Path) -> dict:
    spec = dict(sc["spec"])
    caller_number = spec.get("caller_id", "")
    try:
        if spec.get("soldout"):
            soldout(spec["soldout"], "on")
        alts = spec.get("orders") or ([spec["order"]] if spec.get("order") else [])
        spec["orders"] = [truth(rt, a, spec.get("no_ranch", False)) for a in alts]
        call = lc.AgentCall(rt, model=model, effort=effort, caller_number=spec.get("shown_caller_id", caller_number),
                            language=spec.get("language", "en"), thinking=os.environ.get("LLM_THINKING", "between_tools"))
        caller = lc.Caller(client, caller_model, sc["instructions"])
        agent_said = call.opening
        started = time.perf_counter()
        for _ in range(MAX_CALLER_TURNS):
            line = caller.reply(agent_said)
            if line is None:
                call.log.ended = call.log.ended or "caller hung up"
                break
            agent_said = await call.caller_says(line)
            if call.log.ended.startswith("handoff"):
                caller.reply(agent_said)  # the caller hears the line; the call is then with a person
                break
        else:
            call.log.ended = "turn limit"
        seconds = time.perf_counter() - started
        await call.aclose()
        final = final_state(rt, call.sid)
    finally:
        if spec.get("soldout"):
            soldout(spec["soldout"], "off")
    hard = lc.hard_checks(call.log, spec, final)
    transcript = lc.transcript_text(call.log)
    grader_usage = lc.Usage()
    verdict = {"passed": None, "failures": [], "notes": "not graded"}
    if grader_model:
        verdict = lc.grade(client, grader_model, sc["agent_expectations"], transcript,
                           [f"FAILED: {f}" for f in hard] or ["all code checks passed"], describe(final),
                           grader_usage)
    tools = [e for e in call.log.events if e.kind == "tool"]
    row = {"id": sc["id"], "label": sc["label"], "model": model,
           "hard_pass": not hard, "hard_failures": hard,
           "grader_pass": verdict.get("passed"), "grader_failures": verdict.get("failures", []),
           "grader_notes": verdict.get("notes", ""),
           "passed": not hard and verdict.get("passed") is not False,
           "caller_turns": sum(e.kind == "caller" for e in call.log.events), "tool_calls": len(tools),
           "requests": len(call.log.requests), "ended": call.log.ended, "seconds": round(seconds, 1),
           "agent_usage": call.log.usage.as_dict(), "agent_cost": round(call.log.usage.cost(model), 4),
           "caller_cost": round(caller.usage.cost(caller_model), 4),
           "grader_cost": round(grader_usage.cost(grader_model or ""), 4),
           "first_request_cache_read": call.log.requests[0].usage.get("cache_read") if call.log.requests else None,
           "latency": lc.latency_summary(call.log),
           "requests": [{"ttft": r.ttft and round(r.ttft, 2), "seconds": round(r.seconds, 2),
                         "output": r.usage.get("output")} for r in call.log.requests],
           "first_word": [round(x, 2) for x in call.log.first_word], "final": {k: v for k, v in final.items() if k != "canonical"}}
    n = len(list(out_dir.glob(f"{model}__{sc['id']}*.md")))
    (out_dir / (f"{model}__{sc['id']}" + (f"__run{n + 1}" if n else "") + ".md")).write_text(
        f"# {sc['label']} ({sc['id']}), {model}\n\nhard checks: {hard or 'all passed'}\n"
        f"grader: {verdict}\nfinal: {describe(final)}\nlatency: {row['latency']}\n"
        f"first-word seconds: {[round(x, 2) for x in call.log.first_word]}\n\n```\n{transcript}\n```\n")
    return row


def table(rows: list[dict]) -> str:
    head = f"{'scenario':<44} {'model':<18} {'code':<5} {'grader':<6} turns tools  in/out/cacheR/cacheW        first-word med/max  cost"
    lines = [head, "-" * len(head)]
    for r in rows:
        u = r["agent_usage"]
        lat = r["latency"]
        g = {True: "PASS", False: "FAIL", None: "-"}[r["grader_pass"]]
        lines.append(f"{r['label'][:44]:<44} {r['model']:<18} {'PASS' if r['hard_pass'] else 'FAIL':<5} {g:<6} "
                     f"{r['caller_turns']:>5} {r['tool_calls']:>5}  "
                     f"{u['input']:>5}/{u['output']:>5}/{u['cache_read']:>7}/{u['cache_write']:>6}  "
                     f"{lat['first_word_median']}/{lat['first_word_max']}{'':<10} "
                     f"${r['agent_cost'] + r['caller_cost'] + r['grader_cost']:.3f}")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", action="append", help="agent model (repeat for several); default LLM_MODEL")
    ap.add_argument("--effort", default=os.environ.get("LLM_EFFORT", "low"))
    ap.add_argument("--only", action="append", help="scenario id or a word of its label (repeatable)")
    ap.add_argument("--caller-model", default="claude-sonnet-5-5")
    ap.add_argument("--grader-model", default="claude-sonnet-5-5")
    ap.add_argument("--no-grade", action="store_true")
    ap.add_argument("--repeat", type=int, default=1, help="run every scenario this many times (a rare failure "
                                                          "only shows up in repeats)")
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    models = args.model or [os.environ.get("LLM_MODEL", "claude-sonnet-5-5")]
    scenarios = load()
    if args.only:
        scenarios = [s for s in scenarios if any(o == s["id"] or o.lower() in s["label"].lower() for o in args.only)]
    out_dir = Path(args.out or f"logs/live/{time.strftime('%Y%m%d-%H%M%S')}")
    out_dir.mkdir(parents=True, exist_ok=True)
    rt = runtime()
    client = anthropic.Anthropic(**lc.anthropic_client_kwargs())
    rows = []
    for model in models:
        for sc in [s for s in scenarios for _ in range(max(1, args.repeat))]:
            try:
                row = asyncio.run(one_call(rt, sc, model, args.effort, client, args.caller_model,
                                           None if args.no_grade else args.grader_model, out_dir))
            except Exception as exc:  # noqa: BLE001 - one broken call must not lose the others
                row = {"id": sc["id"], "label": sc["label"], "model": model, "hard_pass": False,
                       "hard_failures": [f"harness error: {type(exc).__name__}: {exc}"[:300]], "grader_pass": None,
                       "grader_failures": [], "passed": False, "caller_turns": 0, "tool_calls": 0,
                       "agent_usage": lc.Usage().as_dict(), "agent_cost": 0, "caller_cost": 0, "grader_cost": 0,
                       "latency": {"first_word_median": None, "first_word_max": None}}
            rows.append(row)
            print(f"{'PASS' if row['passed'] else 'FAIL'} {model} {sc['label']}: "
                  + "; ".join((row["hard_failures"] + row["grader_failures"])[:3]), flush=True)
            (out_dir / "summary.json").write_text(json.dumps(rows, indent=1))
    print()
    print(table(rows))
    spent = sum(r["agent_cost"] + r["caller_cost"] + r["grader_cost"] for r in rows)
    for model in models:
        mine = [r for r in rows if r["model"] == model]
        later = [r["first_request_cache_read"] for r in mine[1:] if r.get("first_request_cache_read") is not None]
        print(f"{model}: {sum(r['passed'] for r in mine)}/{len(mine)} passed; first-request cache reads on "
              f"calls 2+: {later}")
    print(f"estimated spend: ${spent:.2f}  (transcripts: {out_dir})")
    return 0 if all(r["passed"] for r in rows) else 1


if __name__ == "__main__":
    sys.exit(main())
