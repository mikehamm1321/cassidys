"""The POS hub's menu schema as the phone agent sees it: lookups for the two menu tools and
the menu card for the prompt.

Built from the body of GET /v1/integrations/ai/menu-schema. Pure: no I/O, and no price is
ever computed here. Prices are only copied out of the schema (integer cents) to be shown on
the menu card; the hub's quote is the only source of a total.

Portions shown to the agent use this repo's names (HALF.1, THIRD.2...); app/hub/cart.py
turns them back into the hub's (LEFT, T2...).
"""

from __future__ import annotations

import difflib
import re
import unicodedata
from collections import Counter

from app.hub.models import REPO_PORTION

OUT_NOTE = "out right now"
SPLIT_YES = "halves, thirds or quarters (one style per pizza)"
SPLIT_NO = "none: whole pizza only"

_NUMBER_WORDS = {"one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6",
                 "seven": "7", "eight": "8", "nine": "9", "ten": "10", "sixteen": "16"}

# Score ladder: exact name, exact alias, joined words, plural slip, then partial matches.
_EXACT, _ALIAS, _JOINED, _PLURAL = 1.0, 0.98, 0.96, 0.95
_FUZZY_TOKEN = 0.85      # "combo" ~ "combination", "pepper" ~ "pepperoni"
_MIN_QUERY_COVER = 0.5   # at least half of what the caller said must be in the name
_MIN_RATIO = 0.75        # difflib floor for a typo suggestion


def normalize(text: str) -> str:
    """The hub's comparison rule: no accents or apostrophes, "&" is "and", case and
    punctuation ignored, spaces collapsed."""
    text = unicodedata.normalize("NFKD", str(text).lower())
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = re.sub(r"['’‘`´]", "", text).replace("&", " and ")
    text = re.sub(r"[^a-z0-9 ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _stem(token: str) -> str:
    token = _NUMBER_WORDS.get(token, token)
    if len(token) > 4 and token.endswith("ies"):
        return token[:-3] + "y"
    if len(token) > 4 and token.endswith("oes"):
        return token[:-2]
    if len(token) > 3 and token.endswith("s") and not token.endswith("ss"):
        return token[:-1]
    return token


def _tokens(norm: str) -> list[str]:
    return [_stem(t) for t in norm.split()]


def _token_match(a: str, b: str) -> float:
    if a == b:
        return 1.0
    if a.isdigit() or b.isdigit():
        return 0.0
    common = 0
    for x, y in zip(a, b):
        if x != y:
            break
        common += 1
    return _FUZZY_TOKEN if common >= 4 and common >= 0.75 * min(len(a), len(b)) else 0.0


def _score_one(q: str, q_tokens: list[str], text: str, exact: float) -> float:
    n = normalize(text)
    if not n:
        return 0.0
    if n == q:
        return exact
    if n.replace(" ", "") == q.replace(" ", ""):
        return _JOINED
    n_tokens = _tokens(n)
    if n_tokens == q_tokens:
        return _PLURAL
    q_cover = sum(max(_token_match(t, m) for m in n_tokens) for t in q_tokens) / len(q_tokens)
    if q_cover >= _MIN_QUERY_COVER:
        n_cover = sum(1 for m in n_tokens if any(_token_match(t, m) for t in q_tokens)) / len(n_tokens)
        return 0.55 + 0.3 * q_cover + 0.1 * n_cover
    ratio = difflib.SequenceMatcher(None, q.replace(" ", ""), n.replace(" ", "")).ratio()
    return 0.8 * ratio if ratio >= _MIN_RATIO else 0.0


def _score(q: str, q_tokens: list[str], name: str, aliases: list[str]) -> float:
    best = _score_one(q, q_tokens, name, _EXACT)
    for alias in aliases or []:
        best = max(best, _score_one(q, q_tokens, alias, _ALIAS))
    return best


def _money(cents: int) -> str:
    return f"${cents // 100}.{cents % 100:02d}"


class HubMenu:
    """Read-only view of one published menu version."""

    def __init__(self, schema: dict) -> None:
        self._schema = schema
        self._items: dict[str, dict] = {i["id"]: i for i in schema.get("items", [])}
        # item id -> option id -> (choice, option). An option id means something only on an item.
        self._options: dict[str, dict[str, tuple[dict, dict]]] = {}
        for item in self._items.values():
            index: dict[str, tuple[dict, dict]] = {}
            for ch in item.get("choices", []):
                for o in ch.get("options", []):
                    index.setdefault(o["id"], (ch, o))
            self._options[item["id"]] = index

    @classmethod
    def from_schema(cls, schema: dict) -> "HubMenu":
        return cls(schema)

    # ---- accessors -----------------------------------------------------
    @property
    def version_id(self) -> str:
        return self._schema.get("menuVersionId", "")

    @property
    def status(self) -> str:
        return self._schema.get("menuStatus", "placeholder")

    @property
    def rules(self) -> list[str]:
        return list(self._schema.get("rules", []))

    @property
    def items(self) -> list[dict]:
        return list(self._items.values())

    def item(self, item_id: str) -> dict | None:
        return self._items.get(item_id)

    def size(self, item_id: str, size_id: str) -> dict | None:
        item = self._items.get(item_id)
        return next((s for s in item["sizes"] if s["id"] == size_id), None) if item else None

    def option(self, item_id: str, option_id: str) -> dict | None:
        hit = self._options.get(item_id, {}).get(option_id)
        return hit[1] if hit else None

    def choice_of(self, item_id: str, option_id: str) -> dict | None:
        hit = self._options.get(item_id, {}).get(option_id)
        return hit[0] if hit else None

    def name_of(self, item_id: str) -> str:
        item = self._items.get(item_id)
        return item["name"] if item else item_id

    def option_name(self, item_id: str, option_id: str) -> str:
        o = self.option(item_id, option_id)
        return o["name"] if o else option_id

    def is_pizza(self, item_id: str) -> bool:
        item = self._items.get(item_id)
        return bool(item) and item.get("kind") == "PIZZA"

    def splittable(self, item_id: str, size_id: str) -> bool:
        s = self.size(item_id, size_id)
        return bool(s and s.get("splittable"))

    def included_option_ids(self, item_id: str) -> list[str]:
        item = self._items.get(item_id)
        return list(item.get("includedOptionIds", [])) if item else []

    # ---- search --------------------------------------------------------
    def find_candidates(self, query: str, kind: str | None = None, item_id: str | None = None,
                        limit: int = 5) -> list[dict]:
        """Menu entries the caller's words could mean, best first. Ids come only from the schema."""
        q = normalize(query or "")
        if not q or kind not in (None, "item", "size", "option"):
            return []
        q_tokens = _tokens(q)
        items = [self._items[item_id]] if item_id in self._items else [] if item_id else self.items
        out: list[dict] = []

        def add(cand: dict, score: float, available: bool) -> dict:
            cand["score"] = round(min(score, 1.0), 2)
            cand["available"] = bool(available)
            if not available:
                cand["note"] = OUT_NOTE
            out.append(cand)
            return cand

        if kind in (None, "item"):
            for it in items:
                score = _score(q, q_tokens, it["name"], it.get("aliases", []))
                if score:
                    add({"kind": "item", "id": it["id"], "name": it["name"], "category": it.get("category", ""),
                         "sizes": [{"id": s["id"], "name": s["name"]} for s in it["sizes"]]},
                        score, it.get("available", True))

        if kind in (None, "size"):
            seen: dict[str, dict] = {}
            for it in items:
                for s in it["sizes"]:
                    if s["id"] in seen:
                        seen[s["id"]]["item_ids"].append(it["id"])
                        continue
                    score = _score(q, q_tokens, s["name"], [])
                    if not score:
                        continue
                    cand = add({"kind": "size", "id": s["id"], "name": s["name"]}, score, True)
                    if item_id:
                        cand["item_id"] = it["id"]
                    else:
                        cand["item_ids"] = [it["id"]]
                        seen[s["id"]] = cand

        if kind in (None, "option"):
            seen = {}
            for it in items:
                for ch in it.get("choices", []):
                    for o in ch.get("options", []):
                        if o["id"] in seen:
                            if it["id"] not in seen[o["id"]]["item_ids"]:
                                seen[o["id"]]["item_ids"].append(it["id"])
                            continue
                        score = _score(q, q_tokens, o["name"], o.get("aliases", []))
                        if not score:
                            continue
                        cand = add({"kind": "option", "id": o["id"], "name": o["name"]}, score,
                                   o.get("available", True))
                        if item_id:
                            cand["item_id"] = it["id"]
                        else:
                            cand["item_ids"] = [it["id"]]
                            seen[o["id"]] = cand
                        cand.update(choice_id=ch["id"], choice_name=ch["name"], actions=list(o.get("actions", [])),
                                    portions=[REPO_PORTION.get(p, p) for p in o.get("portions", [])])
                        if o.get("sizeIds"):
                            cand["only_sizes"] = list(o["sizeIds"])

        out.sort(key=lambda c: (-c["score"], c["name"], c["id"]))
        return out[:max(0, limit)]

    # ---- get_valid_options --------------------------------------------
    def valid_options(self, item_id: str, size_id: str | None = None) -> dict:
        """What can be chosen on an item (in a size, when given). No prices. KeyError on an unknown id."""
        item = self._items.get(item_id)
        if item is None:
            raise KeyError(f"unknown item {item_id}")
        if size_id is not None and self.size(item_id, size_id) is None:
            raise KeyError(f"{item_id} has no size {size_id}")
        names = {oid: o["name"] for oid, (_, o) in self._options[item_id].items()}
        choices = []
        for ch in item.get("choices", []):
            defaults = ch.get("defaultOptionIds") or []
            entry = {
                "id": ch["id"], "name": ch["name"],
                "required": ch.get("minSelect", 0) >= 1 and not defaults,
                "min": ch.get("minSelect", 0), "max": ch.get("maxSelect"),
                "defaults": [names.get(d, d) for d in defaults],
            }
            if ch.get("requiresOptionIds"):
                entry["only_with"] = [names.get(r, r) for r in ch["requiresOptionIds"]]
            options = []
            for o in ch.get("options", []):
                if size_id is not None and o.get("sizeIds") and size_id not in o["sizeIds"]:
                    continue
                opt = {"id": o["id"], "name": o["name"], "actions": list(o.get("actions", [])),
                       "available": bool(o.get("available", True))}
                if size_id is None and o.get("sizeIds"):
                    opt["only_sizes"] = list(o["sizeIds"])
                options.append(opt)
            entry["options"] = options
            choices.append(entry)
        out = {
            "item": {"id": item["id"], "name": item["name"], "category": item.get("category", ""),
                     "kind": item.get("kind", ""), "available": bool(item.get("available", True))},
            "sizes": [{"id": s["id"], "name": s["name"], "splittable": bool(s.get("splittable"))}
                      for s in item["sizes"]],
            "choices": choices,
        }
        if self.is_pizza(item_id):
            out["comes_with"] = [names.get(i, i) for i in item.get("includedOptionIds", [])]
            if size_id is not None:
                out["splits_allowed"] = SPLIT_YES if self.splittable(item_id, size_id) else SPLIT_NO
            else:
                whole_only = [s["name"] for s in item["sizes"] if not s.get("splittable")]
                if len(whole_only) == len(item["sizes"]):
                    out["splits_allowed"] = SPLIT_NO
                elif whole_only:
                    out["splits_allowed"] = f"{SPLIT_YES}; not on {', '.join(whole_only)} (whole pizza only)"
                else:
                    out["splits_allowed"] = SPLIT_YES
        return out

    # ---- menu card -----------------------------------------------------
    def build_menu_card(self) -> str:
        """Markdown menu card for the agent's instructions. Shared choices are described once."""
        lines = ["# Menu card (phone menu right now). Ids are for tools only: never say them aloud."]
        lines.append("Prices here are for your reference only: never say one aloud. A price or total is said "
                     "only from a tool answer, worded as the tool gives it.")
        if self.status == "placeholder":
            lines.append("Placeholder menu: every price here is an estimate. Do not promise a price.")
        lines.append("Sizes are written `Name id price`. An item with no size listed has the one size id "
                     "`regular`.")

        pizzas = [i for i in self.items if i.get("kind") == "PIZZA"]
        shared_pizza = self._shared_choice_ids(pizzas)
        printed: dict[tuple[str, ...], str] = {}  # option ids already listed -> where
        pizza_block_done = False

        categories: dict[str, list[dict]] = {}
        for it in self.items:
            categories.setdefault(it.get("category", "Other"), []).append(it)

        for cat, items in categories.items():
            lines.append(f"\n## {cat}")
            common = self._common_sizes(items)
            if common:
                lines.append("Each unless noted: " + self._sizes_text(common))
            for it in items:
                sizes = tuple((s["id"], s["name"], s["priceCents"]) for s in it["sizes"])
                text = f"- {it['name']} {it['id']}"
                if not it.get("available", True):
                    text += f" ({OUT_NOTE})"
                details = []
                if sizes != common:
                    only = " only" if common and len(sizes) < len(common) else ""
                    details.append(self._sizes_text(sizes) + only)
                included = [self.option_name(it["id"], o).lower() for o in it.get("includedOptionIds", [])]
                if included:
                    details.append("comes with " + ", ".join(included))
                elif 0 < len(it.get("description", "")) <= 30:
                    details.append(it["description"])
                if details:
                    text += ": " + "; ".join(details)
                lines.append(text)
                if it in pizzas:
                    for ch in it.get("choices", []):
                        if ch["id"] not in shared_pizza:
                            lines.append("  " + self._choice_text(it, ch, printed, None)[2:])
            if any(i in pizzas for i in items):
                last_pizza_cat = not any(i in pizzas for later in list(categories)[list(categories).index(cat) + 1:]
                                         for i in categories[later])
                if last_pizza_cat and not pizza_block_done:
                    pizza_block_done = True
                    lines.extend(self._pizza_choices(pizzas, shared_pizza, printed))
            others = [i for i in items if i not in pizzas]
            seen_choice: dict[str, list[dict]] = {}
            for it in others:
                for ch in it.get("choices", []):
                    seen_choice.setdefault(ch["id"], []).append(it)
            for cid, owners in seen_choice.items():
                ch = next(c for c in owners[0]["choices"] if c["id"] == cid)
                everyone = len(owners) == len(items) and len(items) > 1
                rest = [i["id"] for i in items if i not in owners]
                if everyone:
                    scope = "all"
                elif len(owners) > 2 and len(rest) <= 2:
                    scope = "all but " + ", ".join(rest)
                else:
                    scope = "for " + ", ".join(o["id"] for o in owners)
                lines.append(self._choice_text(owners[0], ch, printed, scope))
        return "\n".join(lines)

    # ---- menu card helpers ---------------------------------------------
    @staticmethod
    def _shared_choice_ids(items: list[dict]) -> list[str]:
        if not items:
            return []
        shared = [c["id"] for c in items[0].get("choices", [])]
        for it in items[1:]:
            have = {c["id"] for c in it.get("choices", [])}
            shared = [c for c in shared if c in have]
        return shared

    @staticmethod
    def _common_sizes(items: list[dict]) -> tuple:
        """The size-and-price list most items of a category share, when it is worth saying once."""
        counts = Counter(tuple((s["id"], s["name"], s["priceCents"]) for s in it["sizes"]) for it in items)
        sizes, n = counts.most_common(1)[0]
        return sizes if n >= 2 else ()

    @staticmethod
    def _sizes_text(sizes: tuple) -> str:
        if len(sizes) == 1 and sizes[0][0] == "regular":
            return _money(sizes[0][2])
        return ", ".join(f"{name} {sid} {_money(cents)}" for sid, name, cents in sizes)

    def _pizza_choices(self, pizzas: list[dict], shared: list[str], printed: dict) -> list[str]:
        # The pizza with the most sizes and options stands for all of them (ids are the same).
        ref = max(pizzas, key=lambda p: (len(p["sizes"]), sum(len(c["options"]) for c in p["choices"])))
        size_names = {s["id"]: s["name"] for s in ref["sizes"]}
        addon = self._addon_prices(ref, shared)
        lines = ["\n## Pizza choices (every pizza above)"]
        if addon:
            lines.append("Add-on price by size, for each option marked +: "
                         + ", ".join(f"{size_names.get(k, k)} {_money(v)}" for k, v in addon.items()) + ".")
        for cid in shared:
            ch = next(c for c in ref["choices"] if c["id"] == cid)
            lines.append(self._choice_text(ref, ch, printed, None, addon, size_names))
        whole_only = sorted({s["name"] for p in pizzas for s in p["sizes"] if not s.get("splittable")})
        split = "Splits: halves, thirds or quarters, one style per pizza"
        if whole_only:
            split += f"; not on {', '.join(whole_only)} (whole only)"
        lines.append(split + ". A topping can go on the whole pizza or on one section. "
                     "What a specialty comes with can be removed.")
        return lines

    @staticmethod
    def _addon_prices(ref: dict, shared: list[str]) -> dict[str, int]:
        full = {s["id"] for s in ref["sizes"]}
        counts: Counter = Counter()
        for ch in ref["choices"]:
            if ch["id"] not in shared:
                continue
            for o in ch["options"]:
                prices = o.get("priceCentsBySize", {})
                if set(prices) == full and any(prices.values()):
                    counts[tuple(prices[s["id"]] for s in ref["sizes"])] += 1
        if not counts:
            return {}
        best = counts.most_common(1)[0][0]
        return {s["id"]: cents for s, cents in zip(ref["sizes"], best)}

    def _choice_text(self, item: dict, ch: dict, printed: dict, scope: str | None,
                     addon: dict[str, int] | None = None, size_names: dict[str, str] | None = None) -> str:
        defaults = ch.get("defaultOptionIds") or []
        lo, hi = ch.get("minSelect", 0), ch.get("maxSelect")
        names = {o["id"]: o["name"] for o in ch["options"]}
        removable = bool(defaults) and all("REMOVE" in o.get("actions", []) for o in ch["options"]
                                           if o["id"] in defaults)
        facts = []
        if scope:
            facts.append(scope)
        if lo >= 1 and not defaults:
            facts.append("required")
        elif defaults and removable and hi is None:
            facts.append("included, each can be removed")
        elif defaults:
            facts.append("default " + ", ".join(names.get(d, d) for d in defaults))
        else:
            facts.append("optional")
        if hi == 1:
            facts.append("pick one")
        elif hi:
            facts.append(f"up to {hi}")
        if ch.get("requiresOptionIds"):
            facts.append("ask only with " + ", ".join(self.option_name(item["id"], r)
                                                      for r in ch["requiresOptionIds"]))
        head = f"- {ch['name']} ({'; '.join(facts)}): "

        key = tuple(o["id"] for o in ch["options"])
        if key in printed:
            return head + f"same options as {printed[key]}."
        label = f"{ch['name']} in {item.get('category', '')}" if scope is not None else f"pizza {ch['name'].lower()}"
        for earlier, where in printed.items():
            if len(earlier) >= 10 and len(key) >= 10 and set(key) < set(earlier):
                missing = [self._any_option_name(o) for o in earlier if o not in key]
                printed[key] = label
                return head + f"same as {where} except {', '.join(missing)}."
        printed[key] = label

        def is_addon(o: dict) -> bool:
            prices = o.get("priceCentsBySize", {})
            return bool(addon) and any(prices.values()) and all(addon.get(s) == c for s, c in prices.items())

        each = len(ch["options"]) > 3 and all(is_addon(o) for o in ch["options"])
        if each:
            head = head.replace("): ", "; each +): ")
        parts = []
        for o in ch["options"]:
            text = f"{o['name']} {o['id']}"
            prices = o.get("priceCentsBySize", {})
            if any(prices.values()):
                if is_addon(o):
                    text += "" if each else " +"
                elif len(set(prices.values())) == 1:
                    text += f" +{_money(next(iter(prices.values())))}"
                else:
                    text += " +" + "/".join(_money(c) for c in prices.values())
            if o.get("sizeIds"):
                sizes = ", ".join((size_names or {}).get(s, s) for s in o["sizeIds"])
                text += f" ({sizes.lower()} only)"
            if not o.get("available", True):
                text += f" ({OUT_NOTE})"
            parts.append(text)
        return head + ", ".join(parts)

    def _any_option_name(self, option_id: str) -> str:
        for index in self._options.values():
            if option_id in index:
                return index[option_id][1]["name"].lower()
        return option_id
