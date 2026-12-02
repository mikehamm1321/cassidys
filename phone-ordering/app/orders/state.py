"""Order state machine. Every transition names who may make it."""

from __future__ import annotations

from .models import OrderStatus as S

# (from, to) -> roles allowed. "agent" is the voice AI, "system" is backend automation.
TRANSITIONS: dict[tuple[S, S], set[str]] = {
    (S.DRAFT, S.CUSTOMER_CONFIRMED): {"agent"},
    (S.DRAFT, S.ABANDONED): {"agent", "system"},
    (S.DRAFT, S.TRANSFERRED): {"agent", "system"},
    (S.CUSTOMER_CONFIRMED, S.PENDING_REVIEW): {"agent", "system"},
    # A create the hub did not clearly answer (app/hub/runtime.py _needs_staff).
    (S.CUSTOMER_CONFIRMED, S.POS_QUEUED): {"system"},
    (S.POS_QUEUED, S.POS_SENT): {"system"},
    (S.POS_SENT, S.POS_UNCERTAIN): {"system"},
    # Staff close an order on this screen once it is dealt with on the POS, or reject it.
    (S.PENDING_REVIEW, S.ENTERED_IN_POS): {"staff"},
    (S.PENDING_REVIEW, S.REJECTED): {"staff"},
    (S.POS_UNCERTAIN, S.ENTERED_IN_POS): {"staff"},
    (S.POS_UNCERTAIN, S.REJECTED): {"staff"},
    (S.ABANDONED, S.REJECTED): {"staff"},
    # The record of a sent order was lost and the caller hung up before it was written again.
    (S.ABANDONED, S.POS_UNCERTAIN): {"system"},
    (S.TRANSFERRED, S.REJECTED): {"staff"},
    # Orders saved by an earlier build in statuses nothing sets now.
    (S.ACCEPTED, S.ENTERED_IN_POS): {"staff"},
    (S.ACCEPTED, S.REJECTED): {"staff"},
    (S.POS_FAILED, S.ENTERED_IN_POS): {"staff"},
}

EDITABLE_BY_AGENT = {S.DRAFT}
TERMINAL = {S.ENTERED_IN_POS, S.REJECTED, S.POS_CONFIRMED}


class TransitionError(Exception):
    pass


def check_transition(current: S, target: S, role: str) -> None:
    allowed = TRANSITIONS.get((current, target))
    if allowed is None:
        raise TransitionError(f"cannot move order from {current.value} to {target.value}")
    if role not in allowed:
        raise TransitionError(f"{role} may not move order from {current.value} to {target.value}")


def customer_message(status: S) -> str:
    """The only status wording the agent may say. Nothing claims the shop has the order until it does."""
    return {
        S.DRAFT: "Your order isn't placed yet.",
        S.CUSTOMER_CONFIRMED: "Your order has been sent to the team for confirmation.",
        S.PENDING_REVIEW: "Your order has been sent to the team for confirmation. It isn't final until they confirm it.",
        S.ACCEPTED: "The team has your order and is confirming it now.",
        S.ENTERED_IN_POS: "The team has entered your order.",
        S.POS_QUEUED: "Your order has been sent to the team for confirmation.",
        S.POS_SENT: "Your order has been sent to the team for confirmation.",
        S.POS_CONFIRMED: "The team has your order.",
        S.POS_UNCERTAIN: "Your order has been sent to the team for confirmation. A team member will check it.",
        S.POS_FAILED: "Your order has been sent to the team for confirmation. A team member will check it.",
        S.REJECTED: "The team wasn't able to accept this order. Let me get you a team member.",
        S.ABANDONED: "That order wasn't completed.",
        S.TRANSFERRED: "A team member is handling your order.",
    }[status]
