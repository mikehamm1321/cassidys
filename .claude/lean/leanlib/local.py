"""lean local: hand a bounded, checkable text job to the local Ollama model. Loopback only, never a cloud model.

Same rules as the local-llm-delegate skill: give it the material, one job, a clear output shape, and check
the answer. Exit codes: 0 ok, 2 bad input file, 3 input too big, 4 Ollama not running, 5 timed out,
6 empty answer, 7 JSON did not parse, 8 refused (cloud or missing model).
The model is unloaded after each call (keep_alive 0) so Unreal and test runs get the GPU back.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

HOST = "http://127.0.0.1:11434"
MODEL = os.environ.get("LEAN_LOCAL_MODEL", "gpt-oss:20b")
MAX_CHARS = 80_000


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


_open = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect()).open


def _post(path: str, body: dict, timeout: float) -> dict:
    req = urllib.request.Request(HOST + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    with _open(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


class LocalError(Exception):
    def __init__(self, code: int, msg: str):
        super().__init__(msg)
        self.code = code


def check_model(model: str) -> None:
    if model.endswith(("-cloud", ":cloud")) or "cloud" in model.split(":")[-1]:
        raise LocalError(8, f"{model} runs in Ollama's cloud; lean only uses local models")
    try:
        info = _post("/api/show", {"model": model}, 10)
    except urllib.error.HTTPError as e:
        raise LocalError(8, f"model {model} is not installed (ollama list); lean does not download models") from e
    except (urllib.error.URLError, OSError) as e:
        raise LocalError(4, "Ollama is not running on this PC (start the Ollama app)") from e
    if info.get("remote_host") or info.get("remote_model"):
        raise LocalError(8, f"{model} is routed to a remote host; refused")


def ask(task: str, material: str = "", effort: str = "low", max_tokens: int = 6000, as_json: bool = False,
        timeout: float = 240, model: str = MODEL, quiet: bool = False):
    """Return the answer text, or None when quiet and anything went wrong."""
    try:
        if len(material) > MAX_CHARS:
            raise LocalError(3, f"input is {len(material)} characters; split it under {MAX_CHARS}")
        check_model(model)
        sys_msg = ("You are a careful assistant. Use only the material given. If the material does not contain the answer, "
                   "say so. Follow the requested output format exactly.")
        user = f"TASK:\n{task}\n\nMATERIAL:\n{material}" if material else task
        body = {"model": model, "stream": False, "keep_alive": 0,
                "messages": [{"role": "system", "content": sys_msg}, {"role": "user", "content": user}],
                "options": {"num_predict": max_tokens, "temperature": 0.2, "num_ctx": 32768}}
        if model.startswith("gpt-oss"):
            body["think"] = effort
        if as_json:
            body["format"] = "json"
        t0 = time.time()
        try:
            res = _post("/api/chat", body, timeout)
        except TimeoutError as e:
            raise LocalError(5, "timed out") from e
        except urllib.error.HTTPError as e:
            raise LocalError(4, f"Ollama answered HTTP {e.code}: {e.read()[:200].decode('utf-8', 'replace')}") from e
        except urllib.error.URLError as e:
            if "timed out" in str(e):
                raise LocalError(5, "timed out") from e
            raise LocalError(4, "Ollama is not running on this PC") from e
        except (OSError, ValueError) as e:  # connection reset mid-answer, or a broken reply
            raise LocalError(4, f"Ollama connection failed: {e}") from e
        text = (res.get("message") or {}).get("content", "").strip()
        if not text:
            raise LocalError(6, "empty answer (the model probably looped); retry once with --effort low")
        if as_json:
            try:
                json.loads(text)
            except ValueError as e:
                raise LocalError(7, "the answer was not valid JSON") from e
        if not quiet:
            print(f"[local {model}: {res.get('prompt_eval_count', '?')} in, {res.get('eval_count', '?')} out, "
                  f"{time.time() - t0:.1f}s]", file=sys.stderr)
        return text
    except LocalError as e:
        if quiet:
            return None
        raise


def run(args) -> int:
    material = []
    for f in args.file or []:
        try:
            with open(f, encoding="utf-8", errors="replace") as fh:
                material.append(f"=== {f}\n{fh.read()}")
        except OSError as e:
            print(f"lean local: cannot read {f}: {e}", file=sys.stderr)
            return 2
    if not sys.stdin.isatty() and not args.no_stdin:
        piped = sys.stdin.buffer.read().decode("utf-8", errors="replace")  # not the console code page
        if piped.strip():
            material.append(piped)
    try:
        out = ask(args.task, "\n\n".join(material), effort=args.effort, max_tokens=args.max_tokens, as_json=args.json,
                  timeout=args.timeout, model=args.model or MODEL)
    except LocalError as e:
        print(f"lean local: {e}", file=sys.stderr)
        return e.code
    print(out)
    return 0
