# Cassidy's (hub)

Everything for the restaurant. This file is the source for Codex and Claude Code (`CLAUDE.md` points to it). Map:
`README.md`; where work stands: `STATUS.md`.

- `pos/`: the in-shop POS and online ordering. Read `pos/AGENTS.md` before working there; start from "Current state"
  in `pos/docs/PROGRESS.md`.
- `phone-ordering/`: the phone ordering voice agent. Read `phone-ordering/docs/PROJECT_STATE.md` first.
- `site/`: cassidyspizza.com. Read `site/AGENTS.md` before working there.
- Codex loads AGENTS.md only from the repo root down to the folder it starts in: before working in a subfolder that
  has its own AGENTS.md, read that file.

## Rules
- Production keys (LiveKit, ElevenLabs, the phone agent's Claude key) belong to this workspace only and are never
  committed. Code moves in here only when we decide to.
