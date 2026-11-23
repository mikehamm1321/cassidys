"""Scripted text call against the real agent instructions and tools, with Claude (costs a few cents).

    set -a && source .env && set +a && .venv/bin/python scripts/live_text_call.py [caller_lines.txt]

Runs an in-process backend (throwaway database) on the DEVELOPMENT Cassidy's POS hub named by HUB_BASE_URL
and HUB_API_KEY (the menu and every price come from it), plays each caller line in order, and prints the
agent's replies, tool calls and the final order. The call is simulated: nothing is created on the hub
unless HUB_TEST_ORDERS=true. Caller data is synthetic.
"""

import json
import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.chdir(Path(__file__).resolve().parent.parent)

import anthropic  # noqa: E402

from app.config import Settings  # noqa: E402
from app.service import Runtime  # noqa: E402

DEFAULT_CALLER = [
    "Carryout. Can I get a large half combo half pepperoni and a two liter Coke?",
    "That's it.", "Dana.", "Yeah, this number's fine.", "Yes, that's right.", "Sounds good.",
]

caller = Path(sys.argv[1]).read_text().strip().splitlines() if len(sys.argv) > 1 else DEFAULT_CALLER
tmp = Path(tempfile.mkdtemp())
rt = Runtime(Settings(_env_file=None, environment="development", database_url=f"sqlite:///{tmp / 'call.db'}"))
if rt.hub is None:
    sys.exit("set HUB_BASE_URL and HUB_API_KEY of a development hub")
rt.create_schema()
rt.bootstrap()
s = rt.create_session("simulator", "8315550142")
if "action" in s:
    sys.exit(f"the call was refused: {s['reason']}")
sid = s["session_id"]
client = anthropic.Anthropic(
        # The test key lives in PHONE_AGENT_ANTHROPIC_KEY (a cloud session keeps ANTHROPIC_API_KEY and
        # ANTHROPIC_BASE_URL for itself); without it the SDK's own lookup applies.
        api_key=os.environ.get("PHONE_AGENT_ANTHROPIC_KEY") or None,
        **({"base_url": "https://api.anthropic.com"} if os.environ.get("PHONE_AGENT_ANTHROPIC_KEY") else {}))
model = os.environ.get("LLM_MODEL", "claude-sonnet-5-5")
msgs = [{"role": "user", "content": "(call connected)"}, {"role": "assistant", "content": s["greeting"]}]
print("AGENT:", s["greeting"])
for line in caller:
    print("CALLER:", line)
    msgs.append({"role": "user", "content": line})
    while True:
        t = time.time()
        r = client.messages.create(model=model, max_tokens=2048, system=s["system_prompt"], tools=s["tools"],
                                   messages=msgs, output_config={"effort": os.environ.get("LLM_EFFORT", "low")},
                                   cache_control={"type": "ephemeral"})
        msgs.append({"role": "assistant", "content": r.content})
        for b in r.content:
            if b.type == "text" and b.text.strip():
                print(f"AGENT ({time.time() - t:.1f}s): {b.text.strip()}")
        if r.stop_reason != "tool_use":
            break
        results = []
        for b in r.content:
            if b.type == "tool_use":
                out = rt.run_tool(sid, b.name, b.input)
                status = "ok" if out.get("ok", True) else f"{out.get('error')} {out.get('problems', '')}"
                print(f"   [{b.name}] {json.dumps(b.input)[:120]} -> {str(status)[:160]}")
                results.append({"type": "tool_result", "tool_use_id": b.id, "content": json.dumps(out)})
        msgs.append({"role": "user", "content": results})
orders = rt.list_orders()
if orders:
    o = orders[0]
    print("ORDER:", o["status"], o["draft"]["fulfillment"]["order_type"])
    for ln in o["lines"]:
        print("  -", ln["description"])
    print("  hub:", o["hub"]["status"] or "-", "| total:", o["quote"]["total"])
