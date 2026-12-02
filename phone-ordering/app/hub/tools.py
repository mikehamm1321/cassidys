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


# What the model is shown is narrower than what the backend accepts: the backend still answers a dead
# tool or a refused choice (with the reason), but the model is not offered it, and the schemas carry
# no words the model does not need. All of it is re-sent on every turn of every call.
_HIDDEN_TOOLS = {"submit_to_pos"}  # always disabled
_HIDDEN_FIELDS = {"set_customer": {"last_name", "address1", "address2", "city", "state", "zip", "confirm_address"}}
_ONLY_CHOICES = {("set_fulfillment", "order_type"): ["PICKUP"], ("set_fulfillment", "tender"): ["PAY_AT_PICKUP"]}
_DESCRIPTIONS = {
    "set_customer": "Set the caller's first name and phone. Changing the phone clears its confirmation. "
                    "Pass confirm_phone only after reading the number back and hearing yes.",
    "set_fulfillment": "Carryout (PICKUP) is the only order type. Requested time (ASAP or HH:MM 24h), a note "
                       "for the whole order, and no_ranch. Payment is at pickup (never card numbers).",
}


def _lean(node):
    """A JSON schema without titles, null defaults and `anyOf: [X, null]` wrappers (an optional field
    is simply not required)."""
    if isinstance(node, list):
        return [_lean(x) for x in node]
    if not isinstance(node, dict):
        return node
    out = {k: _lean(v) for k, v in node.items() if k != "title" and not (k == "default" and v is None)}
    options = out.get("anyOf")
    if isinstance(options, list):
        real = [o for o in options if o != {"type": "null"}]
        if len(real) == 1:
            out.pop("anyOf")
            out = {**real[0], **out}
    return out


def hub_tool_specs() -> list[dict]:
    specs = []
    for name, model in HUB_TOOLS.items():
        if name in _HIDDEN_TOOLS:
            continue
        schema = _lean(model.model_json_schema())
        schema.pop("description", None)  # the tool's description says it once
        props = schema.get("properties", {})
        for field in _HIDDEN_FIELDS.get(name, ()):
            props.pop(field, None)
        for (tool, field), choices in _ONLY_CHOICES.items():
            if tool == name and field in props:
                props[field]["enum"] = choices
        specs.append({"name": name, "description": _DESCRIPTIONS.get(name, (model.__doc__ or "").strip()),
                      "input_schema": schema})
    return specs
