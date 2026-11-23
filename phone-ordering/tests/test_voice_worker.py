"""The voice worker: ElevenLabs is the only voice, and every failure hands the caller to a person.

Needs the voice worker's packages (app/voice/requirements-voice.txt); scripts/check.sh installs
them check first and fails if they are missing.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

pytest.importorskip("livekit.agents")
pytest.importorskip("livekit.plugins.elevenlabs")

from livekit.plugins import elevenlabs  # noqa: E402

from app.voice import worker  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
TRANSFER = "+18315550100"
DIALED = "+18315550199"


def _cfg(**overrides: Any) -> worker.Config:
    base = dict(
        backend_url="http://backend.test",
        agent_api_token="t",
        llm_model="claude-haiku-5-5",
        llm_fallback_model="",
        llm_effort="low",
        eleven_voice_id="voice_en_123",
        eleven_voice_id_es="",
        eleven_model="eleven_flash_v2_5",
        human_transfer_number=TRANSFER,
        ai_mode="enabled",
    )
    base.update(overrides)
    return worker.Config(**base)


class FakeTTS:
    def __init__(self) -> None:
        self.updates: list[dict[str, Any]] = []

    def update_options(self, **kwargs: Any) -> None:
        self.updates.append(kwargs)


class FakeSip:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.requests: list[Any] = []

    async def transfer_sip_participant(self, request: Any) -> None:
        self.requests.append(request)
        if self.fail:
            raise RuntimeError("REFER refused")


class FakeCtx:
    def __init__(self, participant: Any, sip: FakeSip | None = None) -> None:
        self.participant = participant
        self.api = SimpleNamespace(sip=sip or FakeSip())
        self.room = SimpleNamespace(name="room-1", on=lambda *a, **k: (lambda f: f))
        self.proc = SimpleNamespace(userdata={"vad": None})
        self.deleted = False

    async def connect(self) -> None:
        return None

    async def wait_for_participant(self) -> Any:
        return self.participant

    async def delete_room(self) -> None:
        self.deleted = True


class FakeSession:
    instances: list["FakeSession"] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.said: list[str] = []
        FakeSession.instances.append(self)

    async def start(self, *args: Any, **kwargs: Any) -> None:
        return None

    async def say(self, text: str, **kwargs: Any) -> None:
        self.said.append(text)


def _participant(dialed: str = DIALED) -> Any:
    return SimpleNamespace(identity="caller", attributes={"sip.trunkPhoneNumber": dialed,
                                                          "sip.phoneNumber": "+18315550142"})


@pytest.fixture(autouse=True)
def _no_real_sessions(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeSession.instances.clear()
    monkeypatch.setattr(worker, "AgentSession", FakeSession)
    monkeypatch.setattr(worker, "Agent", lambda **kwargs: SimpleNamespace(**kwargs))


# ---- ElevenLabs is the voice ---------------------------------------------------------------

def test_no_cartesia_anywhere_in_the_worker_or_its_requirements() -> None:
    source = (ROOT / "app/voice/worker.py").read_text().lower()
    requirements = (ROOT / "app/voice/requirements-voice.txt").read_text().lower()
    assert "from livekit.plugins import" in source
    assert "cartesia.tts" not in source and "import anthropic, cartesia" not in source
    assert "cartesia" not in requirements
    assert "livekit-plugins-elevenlabs" in requirements


def test_config_defaults_to_the_flash_model_and_has_no_provider_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("ELEVEN_MODEL", "ELEVEN_VOICE_ID", "ELEVEN_VOICE_ID_ES", "TTS_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    cfg = worker.Config.from_env()
    assert cfg.eleven_model == "eleven_flash_v2_5"
    assert cfg.eleven_voice_id == "ii0s2u4R3UFnxKL6DOrz"  # Maya, the owner's choice
    assert cfg.eleven_voice_id_es == ""
    assert not hasattr(cfg, "tts_provider")


def test_a_leftover_cartesia_setting_does_not_choose_the_voice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TTS_PROVIDER", "cartesia")
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    assert worker.legacy_tts_settings() == ["TTS_PROVIDER"]
    assert isinstance(worker.build_tts(worker.Config.from_env()), elevenlabs.TTS)


def test_build_tts_is_elevenlabs_with_the_configured_voice_and_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    tts = worker.build_tts(_cfg(eleven_voice_id="voice_en_123", eleven_model="eleven_turbo_v2_5"))
    assert isinstance(tts, elevenlabs.TTS)
    assert tts._opts.voice_id == "voice_en_123"
    assert tts._opts.model == "eleven_turbo_v2_5"
    assert not tts._opts.language  # no language is forced: the words decide


def test_build_tts_without_a_voice_id_uses_the_plugin_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    tts = worker.build_tts(_cfg(eleven_voice_id=""))
    assert tts._opts.voice_id == worker.ELEVEN_DEFAULT_VOICE_ID


def test_build_tts_without_a_key_raises_tts_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ELEVEN_API_KEY", raising=False)
    with pytest.raises(worker.TTSUnavailable):
        worker.build_tts(_cfg())


# ---- Spanish ----------------------------------------------------------------------------------

def test_without_a_spanish_voice_the_one_voice_speaks_both_languages() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id_es=""), tts)
    for lang in ("es", "en", "es-MX"):
        voice.on_final_transcript(lang)
    assert tts.updates == []


def test_a_spanish_voice_switches_in_and_back_once_per_change() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id_es="voice_es_456"), tts)
    voice.on_final_transcript("es")
    voice.on_final_transcript(None)  # no language reported: the Spanish voice stays
    voice.on_final_transcript("es-419")
    assert tts.updates == [{"voice_id": "voice_es_456"}]
    voice.on_final_transcript("en")
    assert tts.updates == [{"voice_id": "voice_es_456"}, {"voice_id": "voice_en_123"}]


def test_switching_back_without_an_english_voice_uses_the_plugin_default() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id="", eleven_voice_id_es="voice_es_456"), tts)
    voice.on_final_transcript("es")
    voice.on_final_transcript("en-US")
    assert tts.updates[-1] == {"voice_id": worker.ELEVEN_DEFAULT_VOICE_ID}


# ---- Failing closed ---------------------------------------------------------------------------

def test_no_voice_key_hands_the_caller_to_a_person_before_any_backend_call(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ELEVEN_API_KEY", raising=False)
    monkeypatch.setenv("VOICE_WORKER_ENABLED", "true")
    monkeypatch.setenv("HUMAN_TRANSFER_NUMBER", TRANSFER)
    reasons: list[str] = []

    async def fake_fail_closed(ctx: Any, cfg: Any, participant: Any, reason: str, backend: Any = None) -> None:
        reasons.append(reason)

    def no_backend(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("the backend must not be called without a voice")

    monkeypatch.setattr(worker, "fail_closed", fake_fail_closed)
    monkeypatch.setattr(worker, "BackendClient", no_backend)
    asyncio.run(worker.entrypoint(FakeCtx(_participant())))
    assert reasons == ["tts_unavailable"]


def test_fail_closed_transfers_and_speaks_nothing_when_the_transfer_is_accepted() -> None:
    ctx = FakeCtx(_participant())
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "backend_down"))
    assert len(ctx.api.sip.requests) == 1
    assert ctx.api.sip.requests[0].transfer_to == f"tel:{TRANSFER}"
    assert FakeSession.instances == [] and not ctx.deleted


def test_fail_closed_apologises_in_the_elevenlabs_voice_then_hangs_up(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx = FakeCtx(_participant(), FakeSip(fail=True))
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "backend_down"))
    assert len(FakeSession.instances) == 1
    assert isinstance(FakeSession.instances[0].kwargs["tts"], elevenlabs.TTS)
    assert FakeSession.instances[0].said == [worker.FAIL_CLOSED_LINE]
    assert ctx.deleted


def test_fail_closed_still_hangs_up_when_neither_transfer_nor_voice_works(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ELEVEN_API_KEY", raising=False)
    ctx = FakeCtx(_participant(), FakeSip(fail=True))
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "tts_unavailable"))
    assert FakeSession.instances == []
    assert ctx.deleted


def test_transfer_refuses_a_number_that_would_loop_back_to_the_ai() -> None:
    ctx = FakeCtx(_participant(dialed=TRANSFER))
    tc = worker.TransferController(ctx, _cfg(), ctx.participant, None, None, None)
    assert asyncio.run(tc.transfer("requested")) is False
    assert ctx.api.sip.requests == []


# ---- What the caller hears when a tool hands them to a person --------------------------------

class FakeBackend:
    def __init__(self, answers: list[Any]) -> None:
        self.answers = list(answers)
        self.calls: list[str] = []

    async def call_tool(self, session_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.calls.append(name)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


class FakeRunContext:
    def __init__(self) -> None:
        self.uninterruptible = False

    def disallow_interruptions(self) -> None:
        self.uninterruptible = True


def _run_tool(handler: Any, ctx: FakeRunContext | None = None) -> Any:
    async def go() -> Any:
        out = await handler({}, ctx or FakeRunContext())
        await asyncio.gather(*list(worker._background))  # let the handoff finish
        return out
    return asyncio.run(go())


def _recorder() -> tuple[list[tuple[str, Any]], Any]:
    seen: list[tuple[str, Any]] = []

    async def hand_off(reason: str, say: str | None = None) -> None:
        seen.append((reason, say))
    return seen, hand_off


def test_the_worker_line_for_an_unconfirmed_order_is_the_backends() -> None:
    from app.hub.runtime import UNSURE_SAY
    assert worker.UNSURE_LINE == UNSURE_SAY


def test_a_transfer_answer_passes_the_backends_code_and_line_to_the_handoff() -> None:
    seen, hand_off = _recorder()
    backend = FakeBackend([{"ok": False, "error": "order_needs_staff", "action": "transfer",
                            "say": worker.UNSURE_LINE}])
    handler = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures())
    assert _run_tool(handler) is None
    assert seen == [("order_needs_staff", worker.UNSURE_LINE)]


def test_a_caller_asking_for_a_person_is_a_requested_handoff() -> None:
    seen, hand_off = _recorder()
    backend = FakeBackend([{"action": "transfer", "say": "One moment, I'll get a team member for you."}])
    handler = worker.make_tool_handler("request_human", backend, "s1", hand_off, worker.BackendFailures())
    _run_tool(handler)
    assert seen == [("requested", "One moment, I'll get a team member for you.")]


def test_no_answer_to_submit_is_an_unconfirmed_order_and_cannot_be_interrupted() -> None:
    from app.voice.backend_client import BackendError
    seen, hand_off = _recorder()
    ctx = FakeRunContext()
    handler = worker.make_tool_handler("submit_for_review", FakeBackend([BackendError("timeout")]), "s1",
                                       hand_off, worker.BackendFailures())
    assert _run_tool(handler, ctx) is None  # the model never hears "backend_unavailable" for a submit
    assert ctx.uninterruptible
    assert seen == [("order_needs_staff", worker.UNSURE_LINE)]


def test_two_unanswered_tool_calls_in_a_row_hand_the_caller_to_a_person() -> None:
    from app.voice.backend_client import BackendError
    seen, hand_off = _recorder()
    failures = worker.BackendFailures()
    backend = FakeBackend([BackendError("x"), {"ok": True}, BackendError("x"), BackendError("x")])
    handler = worker.make_tool_handler("add_item", backend, "s1", hand_off, failures)
    assert "backend_unavailable" in _run_tool(handler)
    _run_tool(handler)  # an answer resets the count
    assert "backend_unavailable" in _run_tool(handler)
    assert seen == []
    assert _run_tool(handler) is None
    assert seen == [("backend_unavailable", None)]


class FakeTransfer:
    def __init__(self, accepted: bool) -> None:
        self.accepted = accepted
        self.calls: list[tuple[str, Any]] = []

    async def transfer(self, reason: str, say: str | None = None) -> bool:
        self.calls.append((reason, say))
        return self.accepted


class BrokenSession(FakeSession):
    async def say(self, text: str, **kwargs: Any) -> None:
        raise RuntimeError("AgentSession isn't running")


def test_an_accepted_transfer_ends_the_ais_part_of_the_call() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=True))
    asyncio.run(control.hand_off("order_needs_staff", worker.UNSURE_LINE))
    assert control.ending and session.said == [] and not ctx.deleted


def test_a_failed_transfer_the_caller_asked_for_keeps_them_with_the_ai() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("requested"))
    assert session.said == [worker.TRANSFER_FAILED_LINE]
    assert not control.ending and not ctx.deleted


def test_a_failed_transfer_of_an_unconfirmed_order_apologises_and_hangs_up() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("order_needs_staff", worker.UNSURE_LINE))
    assert session.said == [worker.TRANSFER_FAILED_UNSURE_LINE]  # never "I can keep helping with your order"
    assert control.ending and ctx.deleted


def test_a_broken_session_still_gets_the_apology_in_a_fresh_voice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx, session = FakeCtx(_participant()), BrokenSession()
    FakeSession.instances.clear()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("session_closed"))
    fresh = [s for s in FakeSession.instances if s is not session]
    assert len(fresh) == 1 and fresh[0].said == [worker.FAIL_CLOSED_LINE]
    assert ctx.deleted


def test_no_second_handoff_once_the_call_is_ending() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    transfer = FakeTransfer(accepted=False)
    control = worker.CallControl(ctx, _cfg(), session, transfer)
    control.ending = True
    asyncio.run(control.hand_off("ai_error"))
    assert transfer.calls == [] and session.said == [] and not ctx.deleted


def test_the_transfer_speaks_the_backends_line_instead_of_the_generic_one() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    tc = worker.TransferController(ctx, _cfg(), ctx.participant, session, None, None)
    assert asyncio.run(tc.transfer("order_needs_staff", worker.UNSURE_LINE)) is True
    assert session.said == [worker.UNSURE_LINE]


def test_a_five_item_order_in_one_breath_is_not_cut_off_by_the_tool_step_limit() -> None:
    assert worker.MAX_TOOL_STEPS >= 6


# ---- 2026-11-23 review: system handoffs that fail never say "I can keep helping" -------------

@pytest.mark.parametrize("reason", ["store_offline", "ai_disabled", "hub_not_configured", "shop_system_error",
                                    "rate_limited", "order_locked", "ai_test_mode", "some_new_backend_code"])
def test_a_failed_transfer_for_any_system_reason_apologises_and_hangs_up(reason: str) -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off(reason))
    assert session.said == [worker.FAIL_CLOSED_LINE]
    assert control.ending and ctx.deleted


@pytest.mark.parametrize("reason", ["requested", "large_order", "too_many_lines"])
def test_only_a_handoff_the_order_can_survive_keeps_the_caller_with_the_ai(reason: str) -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off(reason))
    assert session.said == [worker.TRANSFER_FAILED_LINE] and not ctx.deleted


class SlowTransfer(FakeTransfer):
    async def transfer(self, reason: str, say: str | None = None) -> bool:
        self.calls.append((reason, say))
        await asyncio.sleep(0.05)
        return False


def test_a_graver_handoff_arriving_while_one_rings_decides_what_the_caller_hears() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, SlowTransfer(accepted=False))

    async def go() -> None:
        first = asyncio.ensure_future(control.hand_off("requested"))
        await asyncio.sleep(0.01)
        await control.hand_off("order_needs_staff", worker.UNSURE_LINE)  # arrives while ringing
        await first
    asyncio.run(go())
    assert session.said == [worker.TRANSFER_FAILED_UNSURE_LINE]
    assert control.ending and ctx.deleted


def test_a_requested_handoff_on_a_broken_session_is_not_left_in_silence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx, session = FakeCtx(_participant()), BrokenSession()
    FakeSession.instances.clear()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("requested"))
    fresh = [s for s in FakeSession.instances if s is not session]
    assert len(fresh) == 1 and fresh[0].said == [worker.FAIL_CLOSED_LINE] and ctx.deleted


class HangingBackend:
    async def post_event(self, session_id: str, event: dict[str, Any]) -> None:
        await asyncio.sleep(30)


def test_a_backend_that_does_not_answer_cannot_delay_the_transfer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(worker, "EVENT_TIMEOUT_SECONDS", 0.05)
    ctx = FakeCtx(_participant())
    tc = worker.TransferController(ctx, _cfg(), ctx.participant, None, HangingBackend(), "s1")

    async def go() -> bool:
        return await asyncio.wait_for(tc.transfer("backend_unavailable"), timeout=2)
    assert asyncio.run(go()) is True and len(ctx.api.sip.requests) == 1


def test_a_transcript_with_no_clear_language_does_not_switch_the_voice_back() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id_es="voice_es_456"), tts)
    voice.on_final_transcript("es")
    voice.on_final_transcript("multi")  # Deepgram's word for "not sure"
    voice.on_final_transcript("")
    assert tts.updates == [{"voice_id": "voice_es_456"}]


def test_the_session_is_built_with_the_raised_tool_step_limit() -> None:
    source = (ROOT / "app/voice/worker.py").read_text()
    assert "max_tool_steps=MAX_TOOL_STEPS" in source
    assert '@session.on("close")' in source and '@session.on("error")' in source
