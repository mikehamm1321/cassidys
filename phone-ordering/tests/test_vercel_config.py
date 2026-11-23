"""The hosted backend must be allowed to finish a submit: through the relay it can take ~30 s.

A shorter function limit cuts the request off while the order may already be at the shop
(docs/POS_INTEGRATION.md, "Through the relay"). Vercel keys `functions` by the resolved entrypoint
file of the FastAPI app (vercel.com/docs/frameworks/backend/fastapi).
"""

import json
import tomllib
from pathlib import Path

from app.voice.backend_client import SLOW_TOOL_TIMEOUT_SECONDS

ROOT = Path(__file__).resolve().parent.parent


def _entrypoint_file() -> str:
    entry = tomllib.loads((ROOT / "pyproject.toml").read_text())["tool"]["vercel"]["entrypoint"]
    return entry.split(":", 1)[0].replace(".", "/") + ".py"


def test_the_function_limit_is_keyed_by_the_real_entrypoint_file() -> None:
    functions = json.loads((ROOT / "vercel.json").read_text())["functions"]
    assert list(functions) == [_entrypoint_file()]
    assert (ROOT / _entrypoint_file()).is_file()


def test_the_function_may_run_longer_than_the_worker_waits_for_a_submit() -> None:
    limit = json.loads((ROOT / "vercel.json").read_text())["functions"][_entrypoint_file()]["maxDuration"]
    assert limit >= 30
    assert limit > SLOW_TOOL_TIMEOUT_SECONDS["submit_for_review"]
