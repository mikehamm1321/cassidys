# LiveKit Cloud image for the Cassidy's voice worker (built from deploy/voice/).
FROM python:3.13-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc g++ python3-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN python -m venv /app/.venv && /app/.venv/bin/pip install --no-cache-dir -r requirements.txt

FROM python:3.13-slim
ENV PYTHONUNBUFFERED=1 PATH="/app/.venv/bin:$PATH"
RUN useradd --uid 10001 --create-home appuser
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
COPY app ./app
# Fetch plugin model files (VAD) at build time so calls don't wait on downloads.
RUN python -m app.voice.worker download-files || true
USER appuser
CMD ["python", "-m", "app.voice.worker", "start"]
