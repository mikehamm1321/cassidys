# Call scenarios

The scripted calls are in [`hub/`](hub/README.md): each one plays the LLM against the backend, with the
hub's answers replayed from recordings of a real development Cassidy's POS hub. Run:
`.venv/bin/python -m app.agent.simulator scenarios/hub` (no hub and no key needed).

`livekit/core.yaml` is a LiveKit simulation set graded on the conversation, and `live/` holds caller
lines for `scripts/live_text_call.py`; both need real keys.
