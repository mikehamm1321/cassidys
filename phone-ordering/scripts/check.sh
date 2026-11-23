#!/usr/bin/env bash
# Compact project check: prints a short PASS/FAIL summary, full logs in logs/.
set -uo pipefail
cd "$(dirname "$0")/.."
mkdir -p logs
fail=0
# The voice worker's tests import LiveKit; without it they would be skipped, so say so loudly.
if ! .venv/bin/python -c "import livekit.agents, livekit.plugins.elevenlabs" 2>/dev/null; then
  echo "FAIL voice worker packages missing: .venv/bin/pip install -r app/voice/requirements-voice.txt"; fail=1
fi
if .venv/bin/python -m pytest -q -p no:warnings >logs/pytest.log 2>&1; then
  echo "PASS pytest: $(tail -1 logs/pytest.log)"
else
  echo "FAIL pytest: $(tail -1 logs/pytest.log)  (logs/pytest.log)"; grep -E "^(FAILED|ERROR)" logs/pytest.log | head -10; fail=1
fi
# Scripted calls replayed from recorded answers of a real Cassidy's POS hub (scenarios/hub/README.md).
if .venv/bin/python -m app.agent.simulator scenarios/hub >logs/scenarios-hub.log 2>&1; then
  echo "PASS hub $(tail -1 logs/scenarios-hub.log)"
else
  echo "FAIL hub $(tail -1 logs/scenarios-hub.log)  (logs/scenarios-hub.log)"; grep ^FAIL logs/scenarios-hub.log | head -10; fail=1
fi
if [ -f dashboard/package.json ]; then
  if (cd dashboard && npm run -s build) >logs/dashboard.log 2>&1; then echo "PASS dashboard build"
  else echo "FAIL dashboard build (logs/dashboard.log)"; grep -E "error" logs/dashboard.log | head -10; fail=1; fi
fi
exit $fail
