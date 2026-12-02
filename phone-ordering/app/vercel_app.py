"""Vercel entrypoint: the same FastAPI app, configured from Vercel environment variables."""

from app.api.main import app_factory

app = app_factory()
