"""Order draft: the only structure the LLM can change, and only through tools."""

from __future__ import annotations

import uuid
from enum import Enum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

Portion = Literal["WHOLE", "HALF.1", "HALF.2", "THIRD.1", "THIRD.2", "THIRD.3",
                  "QUARTER.1", "QUARTER.2", "QUARTER.3", "QUARTER.4"]
SPLITS: dict[str, tuple[str, ...]] = {
    "HALF": ("HALF.1", "HALF.2"),
    "THIRD": ("THIRD.1", "THIRD.2", "THIRD.3"),
    "QUARTER": ("QUARTER.1", "QUARTER.2", "QUARTER.3", "QUARTER.4"),
}


def split_styles(portions: set[str]) -> set[str]:
    """{"HALF"}, {"THIRD"}, ... for the non-WHOLE portions used."""
    return {p.split(".")[0] for p in portions if p != "WHOLE"}


Section = Literal["HALF.1", "HALF.2", "THIRD.1", "THIRD.2", "THIRD.3",
                  "QUARTER.1", "QUARTER.2", "QUARTER.3", "QUARTER.4"]


class OrderStatus(str, Enum):
    DRAFT = "draft"
    CUSTOMER_CONFIRMED = "customer_confirmed"  # replayed + explicit yes; frozen
    PENDING_REVIEW = "pending_review"  # with the team: on the POS waiting for a check, or a test call
    ENTERED_IN_POS = "entered_in_pos"  # staff marked it handled on the POS
    REJECTED = "rejected"
    POS_QUEUED = "pos_queued"  # a create is going to the hub
    POS_SENT = "pos_sent"
    POS_UNCERTAIN = "pos_uncertain"  # the hub may or may not hold it: staff check the POS, never a blind resend
    ABANDONED = "abandoned"  # call ended before confirmation; never auto-submitted
    TRANSFERRED = "transferred"
    # Only on orders saved by an earlier build; nothing sets these now. Staff can still close them.
    ACCEPTED = "accepted"
    POS_CONFIRMED = "pos_confirmed"
    POS_FAILED = "pos_failed"


class Customer(BaseModel):
    first_name: str = ""
    last_name: str = ""
    phone: str = ""  # digits only, US 10-digit
    email: str = ""
    address1: str = ""
    address2: str = ""
    city: str = ""
    state: str = ""
    zip: str = ""


class Fulfillment(BaseModel):
    order_type: Literal["PICKUP", "DINE_IN", "DELIVERY"] | None = None  # PICKUP = carryout
    requested_time: str = "ASAP"  # "ASAP" or "HH:MM" (24h, store local time)
    tender: Literal["PAY_AT_PICKUP", "CASH_ON_DELIVERY"] | None = None


class Confirmations(BaseModel):
    phone_confirmed: bool = False  # caller confirmed the read-back of their number
    address_confirmed: bool = False
    replay_token: str = ""  # hash of the exact replay the caller said yes to
    caller_turn: int | None = None  # caller utterances so far, as the voice worker counted at this tool call
    replay_turn: int | None = None  # caller_turn when replay_token was first issued for this exact order
    consent_utterance: str = ""


class OrderDraft(BaseModel):
    # Orders saved by an earlier build carry fields this build no longer uses (their own line items,
    # staff discounts): they are kept as they are, never read.
    model_config = ConfigDict(extra="allow")

    id: str = Field(default_factory=lambda: uuid.uuid4().hex)
    session_id: str
    status: OrderStatus = OrderStatus.DRAFT
    customer: Customer = Field(default_factory=Customer)
    fulfillment: Fulfillment = Field(default_factory=Fulfillment)
    order_instructions: str = ""
    no_ranch: bool = False  # caller declined the free ranch
    confirmations: Confirmations = Field(default_factory=Confirmations)
    # Staff-only. The LLM has no tool that writes this field.
    staff_notes: str = ""
    pos_order_id: str = ""  # "C" + 9 digits, assigned at submission
    # (docs/POS_INTEGRATION.md) The lines as built for the Cassidy's POS hub (app/hub/models.HubLine
    # as JSON) and what the hub last answered (order id, revision, status, total in cents, menu
    # version, line descriptions).
    hub_items: list[dict] = Field(default_factory=list)
    hub: dict = Field(default_factory=dict)
