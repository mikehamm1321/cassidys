FROM python:3.13-slim
WORKDIR /app
COPY pyproject.toml ./
RUN pip install --no-cache-dir ".[postgres]" || true
COPY . .
RUN pip install --no-cache-dir ".[postgres]"
RUN useradd -m app && chown -R app /app
USER app
EXPOSE 8000
CMD ["sh", "-c", "alembic upgrade head && uvicorn --factory app.api.main:app_factory --host 0.0.0.0 --port 8000"]
