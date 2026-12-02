"""The order draft as the agent builds it for the Cassidy's POS hub.

One line = an item in a size, with options, and for a split pizza which pizza goes on
which section. Ids are the hub's (lowercase, from the menu
schema). app/hub/cart.py turns this into the hub's cart; nothing here holds a price.
"""

from __future__ import annotations

import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.orders.models import Portion, Section

HUB_ID = r"^[a-z][a-z0-9_]{0,63}$"

Action = Literal["ADD", "REMOVE", "LIGHT", "EXTRA", "DOUBLE", "SUBSTITUTE", "ON_SIDE"]

# This repo's section names -> the hub's portions.
HUB_PORTION: dict[str, str] = {
    "WHOLE": "WHOLE",
    "HALF.1": "LEFT", "HALF.2": "RIGHT",
    "THIRD.1": "T1", "THIRD.2": "T2", "THIRD.3": "T3",
    "QUARTER.1": "Q1", "QUARTER.2": "Q2", "QUARTER.3": "Q3", "QUARTER.4": "Q4",
}
REPO_PORTION: dict[str, str] = {hub: repo for repo, hub in HUB_PORTION.items()}
HUB_STYLE: dict[str, str] = {"HALF": "HALVES", "THIRD": "THIRDS", "QUARTER": "QUARTERS"}


class HubOption(BaseModel):
    """One option on a line: a topping, a crust, a sauce, a dressing, a soda flavor..."""

    model_config = ConfigDict(extra="forbid")

    option_id: str = Field(pattern=HUB_ID)
    action: Action = "ADD"
    # Which part of the pizza. On a split pizza the option goes inside that section.
    portion: Portion = "WHOLE"
    # With SUBSTITUTE: the included topping this one replaces.
    replaces_option_id: str | None = Field(default=None, pattern=HUB_ID)


class HubLine(BaseModel):
    model_config = ConfigDict(extra="forbid")

    line_id: str = Field(default_factory=lambda: uuid.uuid4().hex[:8])  # ours; the LLM sees this
    hub_line_id: str = ""  # the hub's ("ai-1"), known once the order exists; needed to revise
    item_id: str = Field(pattern=HUB_ID)  # pizza_cheese is build-your-own
    size_id: str = Field(pattern=HUB_ID)  # the hub's variantId: large, regular...
    quantity: int = Field(default=1, ge=1, le=99)
    options: list[HubOption] = Field(default_factory=list, max_length=40)
    # A split pizza: which pizza is on which section, e.g. {"HALF.1": "pizza_hawaiian"}.
    # A section without an entry is item_id. One split style per pizza.
    section_items: dict[Section, str] = Field(default_factory=dict, max_length=4)
    instructions: str = Field(default="", max_length=200)
