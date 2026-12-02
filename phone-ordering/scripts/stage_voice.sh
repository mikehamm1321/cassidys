#!/usr/bin/env bash
# Copy the voice worker into deploy/voice/ so LiveKit Cloud builds only what the worker needs.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf deploy/voice/app && mkdir -p deploy/voice/app/voice
cp app/__init__.py deploy/voice/app/
cp app/voice/__init__.py app/voice/worker.py app/voice/backend_client.py deploy/voice/app/voice/
cp app/voice/requirements-voice.txt deploy/voice/requirements.txt
echo "staged deploy/voice"
