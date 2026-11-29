import assert from "node:assert/strict";
import { getOpenStatus, pacificNow } from "../client/src/components/redesign/hours";

const cases = [
  [0, 10 * 60 + 59, "closed", "Closed now · Opens 11am"],
  [0, 11 * 60, "open", "Open now · Closes 10pm"],
  [0, 21 * 60 + 59, "open", "Open now · Closes 10pm"],
  [0, 22 * 60, "closed", "Closed now · Opens 11am tomorrow"],
  [5, 22 * 60 + 30, "open", "Open now · Closes 11pm"],
  [5, 23 * 60, "closed", "Closed now · Opens 11am tomorrow"],
  [6, 0, "closed", "Closed now · Opens 11am"],
  [6, 23 * 60, "closed", "Closed now · Opens 11am tomorrow"],
  [1, 11 * 60, "open", "Open now · Closes 10pm"],
  [4, 22 * 60, "closed", "Closed now · Opens 11am tomorrow"],
] as const;
for (const [day, minutes, state, text] of cases) {
  assert.deepEqual(getOpenStatus({ day, minutes }), { state, text, today: day });
}
assert.deepEqual(pacificNow(new Date("2026-11-01T08:30:00Z")), { day: 0, minutes: 90 });
assert.deepEqual(pacificNow(new Date("2026-11-01T09:30:00Z")), { day: 0, minutes: 90 });
console.log("PASS Open/closed status: 10 boundary times and both Pacific DST fall-back times");