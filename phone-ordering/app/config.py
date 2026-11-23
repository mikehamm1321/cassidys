"""Runtime settings. Every secret comes from the environment; nothing is hard-coded."""

from __future__ import annotations

from enum import Enum
from functools import lru_cache
from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parent.parent


class AIMode(str, Enum):
    """Answering modes. Changing modes never touches live phone forwarding by itself."""

    DISABLED = "disabled"
    TEST_ONLY = "test_only"
    SHADOW = "shadow"
    HUMAN_FIRST_OVERFLOW = "human_first_overflow"
    AI_FIRST_WITH_TRANSFER = "ai_first_with_transfer"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    environment: str = "development"  # development | staging | production
    auto_create_schema: bool = False  # create tables at startup even in production (hosted pilot)
    database_url: str = f"sqlite:///{REPO_ROOT / 'data' / 'local.db'}"

    # Seeded into the settings table on first start; the admin dashboard owns it afterwards.
    ai_mode: AIMode = AIMode.TEST_ONLY

    # Role tokens: "name:token,name:token". Staff can review orders; admin can change settings.
    agent_api_tokens: str = ""
    staff_api_tokens: str = ""
    admin_api_tokens: str = ""

    # Cassidy's POS hub: the menu, every price and the order live there (docs/POS_INTEGRATION.md).
    # Without both, the service starts but refuses calls ("hub_not_configured"). The key is a secret:
    # never logged, never returned.
    hub_base_url: str = ""  # http://localhost:4000 in development; the relay URL when hosted
    hub_api_key: str = Field(default="", repr=False)  # cpk_..., scope ai-orders
    hub_timeout_seconds: float = 4.0  # a caller is waiting
    # A create through the ordering service waits there for the shop's hub (up to 8 s).
    hub_create_timeout_seconds: float = 10.0
    # The voice worker waits 25 s for a submit. The checks before the send (a quote, a fresh status)
    # normally take well under a second; if they took longer than this the send (two tries of
    # hub_create_timeout_seconds) could outlast that wait, so nothing is sent and a person takes over.
    hub_submit_preflight_seconds: float = 4.0
    # The playbook and greeting. The hub takes carryout only for AI orders, so the greeting does not
    # offer dine in or delivery. A draft until the owner approves the wording.
    hub_playbook_path: Path = REPO_ROOT / "config" / "order_playbook_hub.md"
    hub_greeting: str = (
        "Thank you for choosing Cassidy's Pizza, this is an automated assistant ready to take your "
        "carryout order. What can I get started for you?"
    )
    greeting_owner_approved: bool = False
    # Test, shadow and simulated callers never create an order on the hub unless this is on.
    # Turn it on only against a development hub.
    hub_test_orders: bool = False

    max_quantity_per_line: int = 10
    max_lines_per_order: int = 15
    max_pizzas_per_order: int = 8
    tool_rate_limit_per_minute: int = 60

    @field_validator("hub_playbook_path")
    @classmethod
    def _repo_relative(cls, v: Path) -> Path:
        """Relative paths are relative to the repo, not the server's working directory."""
        return v if v.is_absolute() else REPO_ROOT / v

    @field_validator("database_url")
    @classmethod
    def _psycopg_driver(cls, v: str) -> str:
        for prefix in ("postgres://", "postgresql://"):
            if v.startswith(prefix):
                return "postgresql+psycopg://" + v[len(prefix):]
        return v

    # Customer details (name, phone, address, notes, words of consent, call events) are erased from every
    # order not changed for this many days, whatever its status; order contents, totals and staff notes
    # stay for reporting. Runs daily via /api/cron/retention.
    data_retention_days: int = 180
    cron_secret: str = Field(default="", repr=False)

    store_transcripts: bool = False  # requires approved recording/retention notice
    transcript_retention_days: int = 30


@lru_cache
def get_settings() -> Settings:
    return Settings()
