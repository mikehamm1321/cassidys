"""The tools the agent gets. The menu tools and the item tools take the hub's ids; the rest are in
app/agent/tools.py. These are the only ways the LLM can touch an order."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from app.agent import tools as base
from app.hub.models import HUB_ID, HubOption
from app.orders.models import Section


def HID():  # noqa: N802
    return Field(max_length=64, pattern=HUB_ID)


def OPT_HID():  # noqa: N802
    return Field(default=None, max_length=64, pattern=HUB_ID)


class FindMenuCandidates(base._Args):
    """Turn caller words into menu ids. Returns ranked candidates; ask the caller when several fit.
    Pass item_id when looking for an option (topping, dressing, flavor) of that item."""
    query: str = Field(min_length=1, max_length=80)
    kind: Literal["item", "size", "option"] | None = None
    item_id: str | None = OPT_HID()


class GetValidOptions(base._Args):
    """List an item's sizes and choices (which are required, what comes with it, whether it can be split)."""
    item_id: str = HID()
    size_id: str | None = OPT_HID()


_SECTIONS = ("pizza only (not personals): a different pizza on part of the pizza, one split style per pizza, "
             "e.g. {\"HALF.1\": \"pizza_hawaiian\", \"HALF.2\": \"pizza_bbq\"}; a section without an entry is item_id")
_OPTIONS = ("toppings and every other choice (crust, sauce, dressing, flavor...). action REMOVE takes off "
            "something the item comes with; portion puts a topping on part of the pizza")


class AddItem(base._Args):
    """Add one line to the order: an item in a size. A build-your-own pizza is pizza_cheese plus toppings."""
    item_id: str = HID()
    size_id: str = HID()
    quantity: int = Field(default=1, ge=1, le=50)
    options: list[HubOption] = Field(default_factory=list, max_length=30, description=_OPTIONS)
    section_items: dict[Section, str] = Field(default_factory=dict, max_length=4, description=_SECTIONS)
    instructions: str = Field(default="", max_length=140)


class UpdateItem(base._Args):
    """Change an existing line. Lists you pass replace the old lists."""
    line_id: str = Field(min_length=1, max_length=16)
    item_id: str | None = OPT_HID()
    size_id: str | None = OPT_HID()
    quantity: int | None = Field(default=None, ge=1, le=50)
    options: list[HubOption] | None = Field(default=None, max_length=30)
    section_items: dict[Section, str] | None = Field(default=None, max_length=4)
    instructions: str | None = Field(default=None, max_length=140)


HUB_TOOLS: dict[str, type[base._Args]] = {
    "find_menu_candidates": FindMenuCandidates,
    "get_valid_options": GetValidOptions,
    "add_item": AddItem,
    "update_item": UpdateItem,
    "remove_item": base.RemoveItem,
    "set_customer": base.SetCustomer,
    "set_fulfillment": base.SetFulfillment,
    "validate_order": base.ValidateOrder,
    "get_price_quote": base.GetPriceQuote,
    "request_human": base.RequestHuman,
    "submit_for_review": base.SubmitForReview,
    "submit_to_pos": base.SubmitToPos,
    "get_order_status": base.GetOrderStatus,
}


def hub_tool_specs() -> list[dict]:
    specs = []
    for name, model in HUB_TOOLS.items():
        schema = model.model_json_schema()
        schema.pop("title", None)
        specs.append({"name": name, "description": (model.__doc__ or "").strip(), "input_schema": schema})
    return specs
