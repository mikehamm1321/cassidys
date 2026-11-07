---
name: cassidys-grill
description: Stress-test a Cassidy's POS plan or owner decision when the user explicitly asks for a grilling or design interview.
license: MIT
---

Adapted from Matt Pocock's grill-me/grilling; see UPSTREAM.md. Keep its explicit-only invocation policy.

Read CLAUDE.md, the current task in docs/PROGRESS.md, relevant blueprint/ADRs and existing OPEN_QUESTIONS answers. Those sources and the user's instructions govern this interview.

Identify decisions that depend on other decisions. Resolve factual questions from the repository or relevant primary sources first. Use the project's existing delegation rules; this skill does not require helpers.

Ask only unresolved decisions that materially affect the requested plan. Group independent questions in short rounds, with a plain-language recommendation and concrete tradeoff for each. Do not ask the owner to choose routine engineering details or repeat an answered question.

Record accepted owner decisions in docs/OPEN_QUESTIONS.md and link any affected Mx-Txx task. If an answer gates one part, continue independent authorized work. A routine task or milestone does not acquire a new approval gate because this skill was read. If the user requested an interview only, finish with the resulting plan and unresolved decisions; implementation needs an instruction to proceed.
