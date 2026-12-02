---
name: cassidys-to-tickets
description: Break an explicitly requested Cassidy's POS feature or blueprint task into reviewable dependent subtasks using the existing Mx-Txx tracker.
license: MIT
---

Adapted from Matt Pocock's to-tickets; see UPSTREAM.md. Keep its explicit-only invocation policy.

Read CLAUDE.md, docs/PROGRESS.md and the relevant blueprint sections. Preserve existing task IDs, completed work, owner decisions and human gates.

Draft small deliverables with observable acceptance criteria, prerequisites, affected files or bounded areas, required tests, and any owner-dependent decision. Favor a verifiable end-to-end slice when useful; keep file-scoped helper cards and additive schema tasks when the existing plan calls for them. Do not refactor merely to make the ticket list look cleaner.

Use existing Mx-Txx sub-IDs when splitting a task. PROGRESS remains the status source; detailed task notes can live under docs/tasks/ and link back to it. Do not create a second .planning or .scratch tracker, require a setup wizard, publish external issues, or change scope without authorization.

Present the breakdown with genuine blocking dependencies. For a planning-only request, finish with the draft. For already-authorized implementation, record the split and continue the first unblocked task; no new granularity signoff is required. Existing human gates still apply. Only the lead integrates and commits through scripts/ship.mjs.
