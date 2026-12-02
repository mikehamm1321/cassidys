---
name: cassidys-ui-review
description: Review or refine Cassidy's POS, KDS and admin interfaces for fast touch operation, keyboard access, readable states and recovery from errors.
license: Apache-2.0
---

Adapted from Impeccable's Operate and audit guidance; see UPSTREAM.md. This is an instruction-only local adaptation, not the Impeccable engine or plugin.

Read CLAUDE.md, the relevant blueprint UI requirements, packages/ui and the current screen before proposing changes. Preserve the established components, colors, shortcuts, owner wording and task scope. Treat POS/KDS/admin as operational tools: familiarity and fast decisions matter more than novelty.

Review the states and actions a staff member needs for the task. Check reading order, selected state, actionable errors, empty/loading/disabled states, keyboard focus and modal isolation. Judge density by the actual terminal use scene. Keep touch targets at least 56px with 8px gaps, as required by this project; generic web minimums do not replace that rule. Use text or icons alongside status color. Preserve critical kitchen emphasis and clear hub/queue status.

Check content with long labels, modifiers, large quantities and unavailable network/printer states. Reuse the design system and locally available assets. Motion must communicate state without delaying order entry; honor reduced-motion preferences. Do not introduce remote fonts, decorative imagery, a second design system, or new product claims as part of a routine refinement.

Follow the project's test-first build loop. For visible changes, start the required dev services, clear stale hubs before realtime tests (HANDOFF section 4), and inspect the running screen against the hub at terminal resolution. Verify behavior as well as appearance. Report untested states honestly.

For review-only requests, give specific findings with observed impact and location. When fixes are already authorized, fix and verify within scope. Do not install the upstream engine, hooks, browser drivers or external services, spawn design agents, or create PRODUCT.md/DESIGN.md as a prerequisite. Use existing tools and committed project context. Keep PROGRESS and the ship gate as the record of completed work.
