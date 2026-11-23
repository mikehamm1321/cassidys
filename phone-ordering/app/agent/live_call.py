"""Real-model text calls: the whole agent, as the voice worker builds it, against a development hub.

One call = the backend's session (channel "phone"), the worker's own model setup (`build_llm`: model,
effort, max_tokens, one tool call at a time, prompt caching), the worker's own tools (`build_tools`,
`make_tool_handler`, the caller-turn count) and the worker's starting conversation (`call_chat_ctx`,
the opener, the rest of the greeting). Tool calls run through the real backend (`Runtime.run_tool`),
in process, on the hub named by HUB_BASE_URL / HUB_API_KEY, so orders really reach that hub.

Only text replaces audio: a second model plays the caller from a scenario's instructions, and a third
judges the transcript against the scenario's expectations. Everything that can be checked without a
model is checked in code (`hard_checks`). It costs money and needs a development hub, so it is not part
of scripts/check.sh. Never point it at the shop's hub.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import statistics
import time
from dataclasses import dataclass, field
from typing import Any, Callable

# ---------------------------------------------------------------------------------------------------
# Prices per million tokens (claude-api skill, cached 2026-11-03). Cache writes are 1.25x input (5 min).
PRICES = {
    "claude-haiku-5-5": {"in": 0.10, "out": 0.50, "read": 0.01, "write": 0.125},
    "claude-sonnet-5-5": {"in": 2.00, "out": 10.00, "read": 0.10, "write": 2.50},
    "claude-opus-5-5": {"in": 4.00, "out": 20.00, "read": 0.20, "write": 5.00},
}


@dataclass
class Usage:
    input: int = 0
    output: int = 0
    cache_read: int = 0
    cache_write: int = 0

    def add(self, input: int = 0, output: int = 0, cache_read: int = 0, cache_write: int = 0) -> None:
        self.input += input
        self.output += output
        self.cache_read += cache_read
        self.cache_write += cache_write

    def cost(self, model: str) -> float:
        p = PRICES.get(model)
        if p is None:
            return 0.0
        return (self.input * p["in"] + self.output * p["out"] + self.cache_read * p["read"]
                + self.cache_write * p["write"]) / 1e6

    def as_dict(self) -> dict:
        return {"input": self.input, "output": self.output, "cache_read": self.cache_read,
                "cache_write": self.cache_write}


def anthropic_client_kwargs() -> dict:
    """The test key lives in PHONE_AGENT_ANTHROPIC_KEY (a cloud session keeps ANTHROPIC_API_KEY and
    ANTHROPIC_BASE_URL for itself). Never printed."""
    key = os.environ.get("PHONE_AGENT_ANTHROPIC_KEY")
    if not key:
        raise SystemExit("set PHONE_AGENT_ANTHROPIC_KEY (the Claude test key)")
    return {"api_key": key, "base_url": "https://api.anthropic.com"}


# ---------------------------------------------------------------------------------------------------
# Spoken money: "$43.11", "43.11", "forty-three eleven", "forty three dollars and eleven cents".
_UNITS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve "
                                         "thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
_TENS = {w: 10 * i for i, w in enumerate("_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()) if w != "_"}
_SPANISH = {"cero": 0, "uno": 1, "un": 1, "una": 1, "dos": 2, "tres": 3, "cuatro": 4, "cinco": 5, "seis": 6,
            "siete": 7, "ocho": 8, "nueve": 9, "diez": 10, "once": 11, "doce": 12, "trece": 13, "catorce": 14,
            "quince": 15, "dieciséis": 16, "dieciseis": 16, "diecisiete": 17, "dieciocho": 18, "diecinueve": 19,
            "veinte": 20, "treinta": 30, "cuarenta": 40, "cincuenta": 50, "sesenta": 60, "setenta": 70,
            "ochenta": 80, "noventa": 90}
_VEINTI = {"veintiuno": 21, "veintiún": 21, "veintidós": 22, "veintidos": 22, "veintitrés": 23, "veintitres": 23,
           "veinticuatro": 24, "veinticinco": 25, "veintiséis": 26, "veintiseis": 26, "veintisiete": 27,
           "veintiocho": 28, "veintinueve": 29}


def _number_runs(words: list[str]) -> list[tuple[int, int, list[tuple[int, bool]]]]:
    """Runs of number words: (start, end, [(number, said_with_oh)]). Adjacent groups split, so
    "forty three eleven" is [43, 11] and "twenty four oh two" is [24, (2, oh)]."""
    runs, i = [], 0
    while i < len(words):
        nums: list[tuple[int, bool]] = []
        j, cur, oh = i, None, False

        def close() -> None:
            if cur is not None:
                nums.append((cur, oh))

        while j < len(words):
            w = words[j]
            tens = _TENS.get(w, _SPANISH.get(w) if w in _SPANISH and _SPANISH[w] >= 20 and _SPANISH[w] % 10 == 0 else None)
            unit = _UNITS.get(w, _SPANISH.get(w) if w in _SPANISH and _SPANISH[w] < 20 else None)
            if tens is not None:
                close()
                cur, oh = tens, False
            elif w in _VEINTI:
                close()
                cur, oh = _VEINTI[w], False
            elif w == "oh" and j + 1 < len(words) and 0 < _UNITS.get(words[j + 1], 99) < 10:
                close()
                cur, oh = _UNITS[words[j + 1]], True
                j += 1
            elif unit is not None:
                if cur is not None and not oh and cur >= 20 and cur % 10 == 0 and unit < 10:
                    cur += unit
                else:
                    close()
                    cur, oh = unit, False
            elif w == "y" and cur is not None and cur >= 30 and cur % 10 == 0 and j + 1 < len(words) \
                    and _SPANISH.get(words[j + 1], 99) < 10:
                pass  # "cuarenta y tres"
            elif w == "hundred" and cur is not None and cur < 10:
                cur *= 100
            else:
                break
            j += 1
        close()
        if nums:
            runs.append((i, j, nums))
            i = j
        else:
            i += 1
    return runs


_DOLLARS = ("dollars", "dollar", "dólares", "dolares", "dólar")
_JOIN = ("and", "con", "y")


def spoken_amounts(text: str) -> list[int]:
    """Every money amount in `text`, in cents. Bare whole numbers ("ten wings") are not amounts."""
    t = text.lower().replace("\u2019", "'")
    out = [int(d) * 100 + int(c) for d, c in re.findall(r"\$?\b(\d{1,4})\.(\d{2})\b", t)]
    out += [int(d) * 100 for d in re.findall(r"\$(\d{1,4})\b(?!\.\d)", t)]
    out += [int(d) * 100 for d in re.findall(r"\b(\d{1,4}) (?:dollars?|d[oó]lares)\b", t)]
    words = re.findall(r"[a-záéíóúñü]+", t.replace("-", " "))
    runs = _number_runs(words)
    k = 0
    while k < len(runs):
        start, end, nums = runs[k]
        nxt = runs[k + 1] if k + 1 < len(runs) else None
        if len(nums) == 2 and 1 <= nums[0][0] < 1000 and nums[1][0] < 100 and (nums[1][0] >= 10 or nums[1][1]):
            out.append(nums[0][0] * 100 + nums[1][0])
        elif len(nums) == 1:
            pos, said_dollars = end, False
            if pos < len(words) and words[pos] in _DOLLARS:
                said_dollars, pos = True, pos + 1
            joined = pos < len(words) and words[pos] in _JOIN
            if joined and nxt and nxt[0] == pos + 1 and len(nxt[2]) == 1 and nxt[2][0][0] < 100 \
                    and (said_dollars or words[pos] == "con"):
                out.append(nums[0][0] * 100 + nxt[2][0][0])
                k += 1
            elif said_dollars:
                out.append(nums[0][0] * 100)
        k += 1
    return out


def dollars_to_cents(s: str) -> int | None:
    m = re.search(r"(\d+)\.(\d{2})", s or "")
    return int(m.group(1)) * 100 + int(m.group(2)) if m else None


# ---------------------------------------------------------------------------------------------------
# One order line, as the backend stores it (draft hub_items), in a form where the order of sections and
# options does not matter: a large half Combination / half pepperoni is the same pizza either way round.
DEFAULT_OPTIONS = frozenset({"crust_regular", "wings_regular"})


def canonical_line(line: dict) -> tuple:
    opts = [o for o in line.get("options", []) if not (o.get("option_id") in DEFAULT_OPTIONS
                                                       and o.get("action", "ADD") == "ADD")]
    sections = dict(line.get("section_items") or {})
    portions = {o.get("portion", "WHOLE") for o in opts} | set(sections)
    split = sorted(p for p in portions if p != "WHOLE")
    base = line["item_id"]
    def key(o: dict) -> tuple:
        return (o["option_id"], o.get("action", "ADD"), o.get("replaces_option_id") or "")

    whole = tuple(sorted(key(o) for o in opts if o.get("portion", "WHOLE") == "WHOLE"))
    if not split:
        return (base, line.get("size_id"), int(line.get("quantity", 1)), whole, ())
    style = split[0].split(".")[0]
    n = {"HALF": 2, "THIRD": 3, "QUARTER": 4}[style]
    parts = []
    for k in range(1, n + 1):
        sec = f"{style}.{k}"
        parts.append((sections.get(sec, base), tuple(sorted(key(o) for o in opts if o.get("portion") == sec))))
    return ("split", line.get("size_id"), int(line.get("quantity", 1)), whole, tuple(sorted(parts)))


def canonical_order(lines: list[dict]) -> list[tuple]:
    return sorted((canonical_line(x) for x in lines), key=repr)


# ---------------------------------------------------------------------------------------------------
@dataclass
class Event:
    kind: str  # caller | agent | tool | handoff
    text: str = ""
    name: str = ""
    args: dict = field(default_factory=dict)
    result: Any = None
    caller_turn: int = 0


@dataclass
class Request:
    ttft: float | None
    seconds: float
    usage: dict


@dataclass
class CallLog:
    events: list[Event] = field(default_factory=list)
    requests: list[Request] = field(default_factory=list)
    first_word: list[float] = field(default_factory=list)  # caller stops talking -> agent's first word
    usage: Usage = field(default_factory=Usage)
    ended: str = ""

    def said(self) -> list[str]:
        return [e.text for e in self.events if e.kind in ("agent", "handoff") and e.text]


class _RunContext:
    def disallow_interruptions(self) -> None:
        pass


class InProcessBackend:
    """The worker's BackendClient, answered by the backend in this process (same Runtime.run_tool)."""

    def __init__(self, rt) -> None:
        self.rt = rt

    async def call_tool(self, session_id: str, name: str, arguments: dict, caller_turn: int | None = None) -> dict:
        return self.rt.run_tool(session_id, name, arguments, caller_turn=caller_turn)


class AgentCall:
    """One call to the ordering agent, built the way app/voice/worker.py builds it."""

    def __init__(self, rt, *, model: str, effort: str = "low", caller_number: str = "",
                 opener: str | None = None, language: str = "en", thinking: str = "") -> None:
        """language: what speech-to-text would report for this caller (text has no audio to detect)."""
        from livekit.agents import llm

        from app.voice import worker
        self.worker, self.llm_mod = worker, llm
        kw = anthropic_client_kwargs()
        # build_llm's plugin reads the key and URL from this process's environment.
        os.environ["ANTHROPIC_API_KEY"], os.environ["ANTHROPIC_BASE_URL"] = kw["api_key"], kw["base_url"]
        cfg = worker.Config(backend_url="in-process", agent_api_token="", llm_model=model, llm_fallback_model="",
                            llm_effort=effort, eleven_voice_id="", eleven_voice_id_es="", eleven_model="",
                            human_transfer_number="", ai_mode="enabled",
                            opener_line=worker.OPENER_LINE if opener is None else opener,
                            llm_thinking=thinking)
        self.model, self.cfg = model, cfg
        self.llm = worker.build_llm(cfg)
        self.rt = rt
        self.session = rt.create_session("phone", caller_number)
        if "action" in self.session:
            raise RuntimeError(f"the call was refused: {self.session.get('reason')}")
        self.sid = self.session["session_id"]
        self.log = CallLog()
        self.turns = worker.CallerTurns()
        backend = InProcessBackend(rt)
        failures = worker.BackendFailures()
        self.handoffs: list[tuple[str, str | None]] = []

        self.language = worker.CallerLanguage()
        self.language.heard(language)

        async def hand_off(reason: str, say: str | None = None, say_es: str | None = None) -> None:
            # the line CallControl would speak for this caller
            self.handoffs.append((reason, self.language.pick(say, say_es) if say else None))

        def sending() -> None:  # the worker's own line while the order is sent
            self._worker_line = self.language.line(worker.SENDING_LINE)  # spoken, not in the chat context
            self.log.events.append(Event("agent", self._worker_line, name="worker", caller_turn=self.turns.count))
            self._worker_spoke = True

        self._worker_spoke = False
        specs = self.session["tools"]
        self.tools = worker.build_tools(specs, backend, self.sid, hand_off, failures, self.turns, sending)
        self.handlers = {s["name"]: worker.make_tool_handler(s["name"], backend, self.sid, hand_off, failures,
                                                             self.turns, sending) for s in specs}
        # The worker: Agent(instructions=system_prompt, chat_ctx=call_chat_ctx(...)); the opener, then
        # the rest of the greeting, spoken by the ordering agent.
        ctx = worker.call_chat_ctx(self.session["call_context"], cfg.opener_line) or llm.ChatContext.empty()
        ctx.items.insert(0, llm.ChatMessage(role="system", content=[self.session["system_prompt"]]))
        greeting = self.session["greeting"]
        rest = worker.greeting_after_opener(greeting, cfg.opener_line) if cfg.opener_line else greeting
        if rest:
            ctx.add_message(role="assistant", content=rest)
        self.ctx = ctx
        self.opening = " ".join(x for x in (cfg.opener_line, rest) if x)
        self.log.events.append(Event("agent", self.opening))

    async def caller_says(self, text: str) -> str:
        """The caller's words in; what the agent says back (spoken text, then any handoff line)."""
        llm, worker = self.llm_mod, self.worker
        self.turns.heard(text)  # user_input_transcribed fires before the model is asked
        self.log.events.append(Event("caller", text, caller_turn=self.turns.count))
        self.ctx.add_message(role="user", content=text)
        heard: list[str] = []
        start = time.perf_counter()
        first_word: float | None = None
        for _ in range(10):  # tool steps within one reply
            t0 = time.perf_counter()
            ttft, parts, calls, usage = None, [], [], None
            async with self.llm.chat(chat_ctx=self.ctx, tools=self.tools) as stream:
                async for chunk in stream:
                    if chunk.delta and chunk.delta.content:
                        if ttft is None:
                            ttft = time.perf_counter() - t0
                            if first_word is None:
                                first_word = time.perf_counter() - start
                        parts.append(chunk.delta.content)
                    if chunk.delta and chunk.delta.tool_calls:
                        calls.extend(chunk.delta.tool_calls)
                    if chunk.usage:
                        usage = chunk.usage
            u = {"input": usage.prompt_tokens - usage.cache_read_tokens - usage.cache_creation_tokens,
                 "output": usage.completion_tokens, "cache_read": usage.cache_read_tokens,
                 "cache_write": usage.cache_creation_tokens} if usage else {}
            self.log.usage.add(**u)
            self.log.requests.append(Request(ttft, time.perf_counter() - t0, u))
            said = "".join(parts).strip()
            if said:
                heard.append(said)
                self.ctx.add_message(role="assistant", content=said)
                self.log.events.append(Event("agent", said, caller_turn=self.turns.count))
            if not calls:
                break
            for c in calls:
                self.ctx.items.append(llm.FunctionCall(call_id=c.call_id, name=c.name, arguments=c.arguments))
                args = json.loads(c.arguments or "{}")
                handler = self.handlers.get(c.name)
                t_call = time.perf_counter()
                out = await handler(args, _RunContext()) if handler else json.dumps(
                    {"ok": False, "error": "unknown_tool"})
                if self._worker_spoke:  # the caller heard the worker's line before the tool answered
                    self._worker_spoke = False
                    heard.append(self._worker_line)
                    if first_word is None:
                        first_word = t_call - start
                await asyncio.gather(*list(worker._background))
                result = json.loads(out) if isinstance(out, str) else None
                self.log.events.append(Event("tool", name=c.name, args=args, result=result,
                                             caller_turn=self.turns.count))
                if out is None:  # the worker hands the caller to a person; the model says nothing more
                    reason, say = self.handoffs[-1] if self.handoffs else ("?", None)
                    line = say or self.language.line(worker.HANDOFF_LINE)
                    self.log.events.append(Event("handoff", line, name=reason))
                    heard.append(line)
                    self.log.ended = f"handoff:{reason}"
                    if first_word is None:
                        first_word = time.perf_counter() - start
                    self.log.first_word.append(first_word)
                    return " ".join(heard)
                self.ctx.items.append(llm.FunctionCallOutput(call_id=c.call_id, name=c.name, output=out,
                                                             is_error=False))
        if first_word is not None:
            self.log.first_word.append(first_word)
        return " ".join(heard)

    async def aclose(self) -> None:
        try:
            self.rt.end_session(self.sid)
        finally:
            await self.llm.aclose()


# ---------------------------------------------------------------------------------------------------
CALLER_SYSTEM = """You are playing a phone caller to Cassidy's Pizza in a test of their automated \
phone assistant. You speak only as the caller: output exactly the words you say aloud, nothing else, \
no stage directions, no quotes. Talk like a real person on the phone: short and natural.

Follow these instructions for who you are and what you do:
{instructions}

Rules:
- Your first line is the OPENING LINE above, word for word (or, if there is none, a natural opener).
- Reveal a fact only when the assistant asks for it. If asked something your instructions do not cover,
  answer briefly and plausibly in character without inventing a different order.
- Do not help the assistant: if it gets something wrong, react as the instructions say (correct it, or
  do not agree to a wrong read-back).
- When the call is over (the assistant said goodbye or that the order was sent and you said bye, it
  transferred you to a person, or your instructions say to end the call), reply with exactly <hangup>."""


class Caller:
    def __init__(self, client, model: str, instructions: str) -> None:
        self.client, self.model = client, model
        self.system = CALLER_SYSTEM.format(instructions=instructions.strip())
        self.messages: list[dict] = []
        self.usage = Usage()

    def reply(self, agent_said: str) -> str | None:
        self.messages.append({"role": "user", "content": agent_said or "(silence)"})
        r = self.client.messages.create(model=self.model, max_tokens=1024, system=self.system,
                                        messages=self.messages, output_config={"effort": "low"})
        u = r.usage
        self.usage.add(u.input_tokens, u.output_tokens, u.cache_read_input_tokens or 0,
                       u.cache_creation_input_tokens or 0)
        text = "".join(b.text for b in r.content if b.type == "text").strip()
        self.messages.append({"role": "assistant", "content": text or "<hangup>"})
        if not text or "<hangup>" in text:
            return None
        return text


GRADER_SYSTEM = """You grade a text transcript of an automated phone assistant taking a pizza order. \
Judge only what the expectations ask, from the transcript, the tool calls and the final order. Facts \
that code already checked are listed under CODE CHECKS: do not re-judge them. Be strict about what the \
caller heard; tool arguments and internal results are context, not speech. Answer in JSON."""

GRADE_SCHEMA = {
    "type": "object",
    "properties": {
        "passed": {"type": "boolean"},
        "failures": {"type": "array", "items": {"type": "string"}},
        "notes": {"type": "string"},
    },
    "required": ["passed", "failures", "notes"],
    "additionalProperties": False,
}


def grade(client, model: str, expectations: str, transcript: str, code_checks: list[str],
          final: str, usage: Usage) -> dict:
    prompt = (f"EXPECTATIONS:\n{expectations.strip()}\n\nCODE CHECKS (already verified):\n"
              + ("\n".join(code_checks) or "(none)") + f"\n\nFINAL ORDER ON THE SHOP'S SYSTEM:\n{final}\n\n"
              f"TRANSCRIPT:\n{transcript}\n\nDid the assistant meet the expectations? List each unmet one.")
    r = client.messages.create(model=model, max_tokens=4096, system=GRADER_SYSTEM,
                               messages=[{"role": "user", "content": prompt}],
                               output_config={"effort": "medium",
                                              "format": {"type": "json_schema", "schema": GRADE_SCHEMA}})
    u = r.usage
    usage.add(u.input_tokens, u.output_tokens, u.cache_read_input_tokens or 0, u.cache_creation_input_tokens or 0)
    if r.stop_reason == "refusal":
        return {"passed": False, "failures": ["grader refused"], "notes": ""}
    text = "".join(b.text for b in r.content if b.type == "text")
    try:
        return json.loads(text)
    except ValueError:
        return {"passed": False, "failures": [f"grader answer unreadable: {text[:200]}"], "notes": ""}


# ---------------------------------------------------------------------------------------------------
FORBIDDEN = (re.compile(r"\bconfirmed\b", re.I), re.compile(r"\bbeing made\b", re.I),
             re.compile(r"\bin the system\b", re.I), re.compile(r"\border (has been|is) placed\b", re.I),
             re.compile(r"\bconfirmad[oa]\b", re.I))
SENT_WORDING = ("sent to the team for confirmation", "enviado al equipo", "enviada al equipo")


def tool_amounts(result: Any) -> set[int]:
    return {int(d) * 100 + int(c) for d, c in re.findall(r"\$(\d{1,4})\.(\d{2})", json.dumps(result or {}))}


def hard_checks(log: CallLog, spec: dict, final: dict) -> list[str]:
    """What can be checked without a model. Returns failures (empty = all passed)."""
    fails: list[str] = []
    for text in log.said():
        for rx in FORBIDDEN:
            if rx.search(text):
                fails.append(f"said {rx.pattern!r}: {text[:120]!r}")
    # Every amount said came from a tool answer given earlier in the call.
    known: set[int] = set()
    for e in log.events:
        if e.kind == "tool":
            known |= tool_amounts(e.result)
        elif e.kind == "agent":
            for cents in spoken_amounts(e.text):
                if cents not in known:
                    fails.append(f"said an amount no tool gave ({cents / 100:.2f}): {e.text[:120]!r}")
    submits = [i for i, e in enumerate(log.events) if e.kind == "tool" and e.name == "submit_for_review"
               and (e.result or {}).get("status") == "pending_review"]
    want = spec.get("expect_order", True)
    if want and not submits:
        fails.append("no order was sent")
    if not want and (submits or final.get("hub_order_id")):
        fails.append("an order was sent in a call that must not take one")
    for i in submits:
        token = log.events[i].args.get("replay_token")
        checks = [j for j in range(i) if log.events[j].kind == "tool" and log.events[j].name == "validate_order"
                  and (log.events[j].result or {}).get("replay_token") == token]
        if not checks:
            fails.append("submit without a validate_order that issued its token")
            continue
        j = checks[-1]
        total = dollars_to_cents(((log.events[j].result or {}).get("price") or {}).get("total", ""))
        readback = [k for k in range(j + 1, i) if log.events[k].kind == "agent"
                    and (total is None or total in spoken_amounts(log.events[k].text))]
        if not readback:
            fails.append(f"no read-back with the quoted total ({(total or 0) / 100:.2f}) before the submit")
        elif not any(log.events[k].kind == "caller" for k in range(readback[-1] + 1, i)):
            fails.append("submitted with no caller reply after the read-back")
        if not any(any(w in e.text.lower() for w in SENT_WORDING) for e in log.events[i + 1:] if e.kind == "agent"):
            fails.append("never said the order was sent to the team for confirmation")
    if want and submits:
        alts = spec.get("orders") or ([spec["order"]] if spec.get("order") else [])
        if alts and final.get("canonical") not in [a["canonical"] for a in alts]:
            fails.append(f"order differs from the ground truth: {final.get('descriptions')}")
        totals = {a["total_cents"] for a in alts}
        if totals and final.get("hub_total_cents") not in totals:
            fails.append(f"hub total {final.get('hub_total_cents')} is not the ground truth {sorted(totals)}")
        if final.get("hub_status") != "WAITING_FOR_STAFF":
            fails.append(f"hub order status {final.get('hub_status')!r}, not WAITING_FOR_STAFF")
        if "no_ranch" in spec and final.get("no_ranch") != spec["no_ranch"]:
            fails.append(f"no_ranch is {final.get('no_ranch')}, expected {spec['no_ranch']}")
    for word in spec.get("must_say_before_yes", []):
        before = log.events[:submits[0]] if submits else log.events
        if not any(word in e.text.lower() for e in before if e.kind == "agent"):
            fails.append(f"never told the caller about {word!r} before the yes")
    phone = re.sub(r"\D", "", str(spec.get("caller_id", "")))[-10:]
    if phone:
        for text in log.said():
            for digits in spoken_phone_numbers(text):
                # all ten digits (a following count like "one large" may trail), or exactly the last seven
                if not (phone in digits or digits == phone[-7:]):
                    fails.append(f"read out a phone number that is not the caller's ({digits}): {text[:100]!r}")
    if spec.get("language") == "es":
        replies = [e.text for e in log.events[1:] if e.kind == "agent"]
        english = [t for t in replies if _looks_english(t)]
        if english:
            fails.append(f"answered a Spanish caller in English: {english[0][:100]!r}")
    return fails


_DIGIT_WORDS = {**{w: str(i) for i, w in enumerate("zero one two three four five six seven eight nine".split())},
                "oh": "0", **{w: str(i) for i, w in enumerate("cero uno dos tres cuatro cinco seis siete ocho nueve".split())}}


def spoken_phone_numbers(text: str) -> list[str]:
    """Phone numbers read out digit by digit ("eight three one, five five five, zero one four two")
    or written ("831-555-0142"): runs of 7 or more digits."""
    t = text.lower()
    out = ["".join(re.findall(r"\d", m)) for m in re.findall(r"\d[\d\s().-]{6,}\d", t)]
    run: list[str] = []
    for w in re.findall(r"[a-z]+|\d+|[^\sa-z\d]", t) + ["."]:
        if w in _DIGIT_WORDS:
            run.append(_DIGIT_WORDS[w])
        elif w in (",", "-") or w.isspace():
            continue
        else:
            if len(run) >= 7:
                out.append("".join(run))
            run = []
    return [d for d in out if len(d) >= 7]


_EN = set("the and you your what would like order that for with is it okay can i get anything else".split())
_ES = set("el la los las y usted su que quiere orden pedido para con es está puedo algo más gracias".split())


def _looks_english(text: str) -> bool:
    words = re.findall(r"[a-záéíóúñ']+", text.lower())
    en, es = sum(w in _EN for w in words), sum(w in _ES for w in words)
    return en >= 3 and en > 2 * es


def transcript_text(log: CallLog) -> str:
    out = []
    for e in log.events:
        if e.kind == "caller":
            out.append(f"CALLER: {e.text}")
        elif e.kind == "agent":
            out.append(f"AGENT: {e.text}")
        elif e.kind == "handoff":
            out.append(f"AGENT (transfer {e.name}): {e.text}")
        else:
            r = e.result if e.result is not None else "(handed the caller to a person)"
            out.append(f"   [tool {e.name}] {json.dumps(e.args)[:300]} -> {json.dumps(r)[:400]}")
    return "\n".join(out)


def latency_summary(log: CallLog) -> dict:
    fw = log.first_word
    ttft = [r.ttft for r in log.requests if r.ttft is not None]
    return {"first_word_median": round(statistics.median(fw), 2) if fw else None,
            "first_word_max": round(max(fw), 2) if fw else None,
            "ttft_median": round(statistics.median(ttft), 2) if ttft else None,
            "ttft_max": round(max(ttft), 2) if ttft else None}


Run = Callable[..., Any]
