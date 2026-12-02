"""Tool argument schemas shared by every call. app/hub/tools.py adds the menu and item tools, which
take the hub's ids. These are the only ways the LLM can touch an order."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class _Args(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RemoveItem(_Args):
    """Remove a line from the order."""
    line_id: str = Field(min_length=1, max_length=16)


class SetCustomer(_Args):
    """Set customer details. Changing the phone or address clears its confirmation.
    Pass confirm_phone / confirm_address=true only after reading it back and hearing yes."""
    first_name: str | None = Field(default=None, max_length=40)
    last_name: str | None = Field(default=None, max_length=40)
    phone: str | None = Field(default=None, max_length=20)
    address1: str | None = Field(default=None, max_length=80)
    address2: str | None = Field(default=None, max_length=80)
    city: str | None = Field(default=None, max_length=40)
    state: str | None = Field(default=None, max_length=2)
    zip: str | None = Field(default=None, max_length=10)
    confirm_phone: str | None = Field(default=None, max_length=20, description="digits the caller confirmed")
    confirm_address: bool | None = None


class SetFulfillment(_Args):
    """Carryout (PICKUP), dine in (DINE_IN) or delivery, requested time (ASAP or HH:MM 24h) and how they'll pay (never card numbers)."""
    order_type: Literal["PICKUP", "DINE_IN", "DELIVERY"] | None = Field(default=None, description="PICKUP = carryout")
    requested_time: str | None = Field(default=None, max_length=5)
    tender: Literal["PAY_AT_PICKUP", "CASH_ON_DELIVERY"] | None = None
    order_instructions: str | None = Field(default=None, max_length=500)
    no_ranch: bool | None = Field(default=None, description="true if the caller doesn't want the free ranch")


class Empty(_Args):
    pass


class ValidateOrder(Empty):
    """Check the whole order. When ready, returns replay_text to read to the caller and a replay_token."""


class GetPriceQuote(Empty):
    """Price status for the order. Only say amounts the tool returns, labelled as it says."""


class RequestHuman(_Args):
    """Transfer the caller to a team member."""
    reason: str = Field(min_length=1, max_length=200)


class SubmitForReview(_Args):
    """Send the confirmed order to the team. Needs the replay_token from validate_order and the caller's words of consent."""
    replay_token: str = Field(min_length=8, max_length=32)
    consent_utterance: str = Field(min_length=2, max_length=200)


class SubmitToPos(Empty):
    """Send directly to the POS. Always disabled: orders go through submit_for_review."""


class GetOrderStatus(Empty):
    """What you may tell the caller about their order's status."""
