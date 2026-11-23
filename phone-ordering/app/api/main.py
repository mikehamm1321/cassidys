"""HTTP API: voice-agent endpoints, staff review queue, admin controls."""

from __future__ import annotations

import hmac
from dataclasses import dataclass
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.config import REPO_ROOT, Settings, get_settings
from app.service import PlaybookRefused, Runtime, ToolError

ROLE_RANK = {"agent": 0, "staff": 1, "admin": 2}
MACHINE_ROLES = {"agent"}  # machine logins only reach their own endpoints


@dataclass
class Principal:
    name: str
    role: str


class NewSession(BaseModel):
    channel: str = Field(default="phone", pattern="^(phone|simulator)$")
    caller_number: str = Field(default="", max_length=32)


class SessionEventIn(BaseModel):
    type: str = Field(max_length=48)
    model_config = {"extra": "allow"}


class StaffAction(BaseModel):
    action: str
    version: int
    note: str = Field(default="", max_length=500)


class PlaybookDraftIn(BaseModel):
    text: str = Field(max_length=100_000)


class PlaybookNoteIn(BaseModel):
    note: str = Field(default="", max_length=200)


class PlaybookRollbackIn(PlaybookNoteIn):
    version: int = Field(ge=1)


class SettingIn(BaseModel):
    key: str = Field(pattern="^(ai_mode|hub_greeting)$")
    value: str = Field(max_length=500)


def _parse_tokens(raw: str, role: str) -> list[tuple[str, str, str]]:
    out = []
    for pair in filter(None, (p.strip() for p in raw.split(","))):
        name, _, token = pair.partition(":")
        if name and len(token) >= 16:
            out.append((name, token, role))
    return out


def _same_token(given: str, expected: str) -> bool:
    """Constant-time comparison of a presented token with a configured one, as UTF-8 bytes:
    hmac.compare_digest raises TypeError for a str with non-ASCII characters (a 500, not a 401)."""
    return hmac.compare_digest(given.encode("utf-8"), expected.encode("utf-8"))


def create_app(settings: Settings | None = None, runtime: Runtime | None = None) -> FastAPI:
    settings = settings or get_settings()
    rt = runtime or Runtime(settings)
    if runtime is None:
        rt.startup(create_schema=settings.environment != "production" or settings.auto_create_schema)
    tokens = (_parse_tokens(settings.agent_api_tokens, "agent") + _parse_tokens(settings.staff_api_tokens, "staff")
              + _parse_tokens(settings.admin_api_tokens, "admin"))

    local = settings.environment == "development"  # API docs only on a developer's machine, never hosted
    app = FastAPI(title="Cassidy's phone ordering", docs_url="/api/docs" if local else None,
                  redoc_url=None, openapi_url="/api/openapi.json" if local else None)
    app.state.runtime = rt

    def auth(min_role: str):
        def dep(authorization: str = Header(default="")) -> Principal:
            token = authorization.removeprefix("Bearer ").strip()
            match = next(((n, r) for n, t, r in tokens if token and _same_token(token, t)), None)
            if match is None:
                raise HTTPException(401, "not authorized")
            name, role = match
            # Agent endpoints are agent-only; the voice agent never gets staff/admin powers.
            if min_role in MACHINE_ROLES:
                allowed = role == min_role
            else:
                allowed = role not in MACHINE_ROLES and ROLE_RANK[role] >= ROLE_RANK[min_role]
            if not allowed:
                raise HTTPException(403, "forbidden for this role")
            return Principal(name, role)
        return dep

    @app.exception_handler(ToolError)
    async def tool_error(_: Request, exc: ToolError):
        return JSONResponse({"ok": False, "error": exc.code, "message": exc.message, **exc.extra}, status_code=400)

    @app.get("/api/health")
    def health():
        # Public and cheap: no database reads, no operating details. Not ok = the hub is not configured.
        return {"ok": rt.hub is not None}

    @app.get("/api/staff/health")
    def staff_health(p: Principal = Depends(auth("staff"))):
        return {"ok": True, "hub_configured": rt.hub is not None, "ai_mode": rt.setting("ai_mode"),
                "environment": settings.environment}

    @app.get("/api/cron/retention")
    def retention(authorization: str = Header(default="")):
        """Daily Vercel cron (vercel.json). Vercel sends 'Authorization: Bearer $CRON_SECRET'."""
        secret = settings.cron_secret
        if not secret or not _same_token(authorization.removeprefix("Bearer ").strip(), secret):
            raise HTTPException(401, "not authorized")
        return rt.purge_personal_data(settings.data_retention_days)

    # ---------------- voice agent ----------------
    @app.post("/api/sessions")
    def new_session(body: NewSession, p: Principal = Depends(auth("agent"))):
        return rt.create_session(body.channel, body.caller_number)

    @app.post("/api/sessions/{sid}/tools/{name}")
    def tool(sid: str, name: str, body: dict | None = None, p: Principal = Depends(auth("agent")),
             x_caller_turn: int | None = Header(default=None, ge=0, le=100000)):
        # X-Caller-Turn: the voice worker's count of caller utterances, for the consent check on submit.
        return rt.run_tool(sid, name, body or {}, caller_turn=x_caller_turn)

    @app.post("/api/sessions/{sid}/events")
    def session_event(sid: str, body: SessionEventIn, p: Principal = Depends(auth("agent"))):
        data = body.model_dump(exclude={"type"})
        rt.add_session_event(sid, body.type, {k: str(v)[:200] for k, v in data.items()})
        return {"ok": True}

    @app.post("/api/sessions/{sid}/end")
    def end(sid: str, p: Principal = Depends(auth("agent"))):
        return rt.end_session(sid)

    # ---------------- staff ----------------
    @app.get("/api/me")
    def me(p: Principal = Depends(auth("staff"))):
        return {"name": p.name, "role": p.role}

    @app.get("/api/staff/orders")
    def orders(status: str = "", p: Principal = Depends(auth("staff"))):
        return rt.list_orders([s for s in status.split(",") if s] or None)

    @app.get("/api/staff/orders/{oid}")
    def order(oid: str, p: Principal = Depends(auth("staff"))):
        return rt.get_order(oid)

    @app.post("/api/staff/orders/{oid}/action")
    def order_action(oid: str, body: StaffAction, p: Principal = Depends(auth("staff"))):
        return rt.staff_action(oid, body.action, p.name, body.version, body.note)

    @app.get("/api/staff/metrics")
    def metrics(p: Principal = Depends(auth("staff"))):
        return rt.metrics()

    # ---------------- admin ----------------
    @app.get("/api/admin/settings")
    def get_settings_(p: Principal = Depends(auth("staff"))):
        return {"ai_mode": rt.setting("ai_mode"), "greeting": rt.setting("hub_greeting"),
                "greeting_owner_approved": settings.greeting_owner_approved,
                "modes": ["disabled", "test_only", "shadow", "human_first_overflow", "ai_first_with_transfer"]}

    @app.put("/api/admin/settings")
    def put_setting(body: SettingIn, p: Principal = Depends(auth("admin"))):
        rt.set_setting(body.key, body.value, p.name, p.role)
        return {"ok": True}

    # The playbook: how the assistant talks. Admin only; every change is audited.
    def _refused(exc: PlaybookRefused) -> HTTPException:
        return HTTPException(status_code=422, detail={"problems": exc.problems})

    @app.get("/api/admin/playbook")
    def playbook(p: Principal = Depends(auth("admin"))):
        return rt.playbook_state()

    @app.put("/api/admin/playbook/draft")
    def playbook_draft(body: PlaybookDraftIn, p: Principal = Depends(auth("admin"))):
        return rt.save_playbook_draft(body.text, p.name, p.role)

    @app.delete("/api/admin/playbook/draft")
    def playbook_discard(p: Principal = Depends(auth("admin"))):
        return rt.discard_playbook_draft(p.name, p.role)

    @app.post("/api/admin/playbook/publish")
    def playbook_publish(body: PlaybookNoteIn, p: Principal = Depends(auth("admin"))):
        try:
            return rt.publish_playbook(body.note, p.name, p.role)
        except PlaybookRefused as exc:
            raise _refused(exc) from exc

    @app.post("/api/admin/playbook/rollback")
    def playbook_rollback(body: PlaybookRollbackIn, p: Principal = Depends(auth("admin"))):
        try:
            return rt.rollback_playbook(body.version, body.note, p.name, p.role)
        except PlaybookRefused as exc:
            raise _refused(exc) from exc

    @app.get("/api/admin/playbook/versions/{version}")
    def playbook_one(version: int, p: Principal = Depends(auth("admin"))):
        found = rt.playbook_version(version)
        if found is None:
            raise HTTPException(status_code=404, detail="no such version")
        return found

    @app.post("/api/staff/kill-switch")
    def kill_switch(p: Principal = Depends(auth("staff"))):
        """Any staff member can turn the AI off instantly. Turning it back on needs admin."""
        rt.set_setting("ai_mode", "disabled", p.name, p.role)
        return {"ok": True, "ai_mode": "disabled"}

    @app.get("/api/admin/audit")
    def audit(p: Principal = Depends(auth("admin"))):
        from sqlalchemy import select

        from app.db import models as m
        from app.db.session import db
        with db() as s:
            rows = s.scalars(select(m.AuditLog).order_by(m.AuditLog.id.desc()).limit(200))
            return [{"actor": r.actor, "role": r.role, "action": r.action, "data": r.data, "at": r.at.isoformat()} for r in rows]

    # ---------------- dashboard (static build) ----------------
    dist = REPO_ROOT / "dashboard" / "dist"
    if dist.exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            target = dist / path
            if path and target.is_file() and Path(target).resolve().is_relative_to(dist.resolve()):
                return FileResponse(target)
            return FileResponse(dist / "index.html")

    return app


def app_factory() -> FastAPI:  # uvicorn --factory app.api.main:app_factory
    return create_app()
