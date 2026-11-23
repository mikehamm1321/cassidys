#!/usr/bin/env bash
# Vercel's build step (vercel.json buildCommand), for every deployment, Git-triggered or by hand:
# 1. build the staff dashboard into public/ (served by Vercel's CDN);
# 2. on a PRODUCTION build only, bring the database up to date (alembic upgrade head). A migration
#    that fails fails the build, so production stays on the previous deployment. Preview builds use
#    the same database and only report where it stands.
set -euo pipefail
cd "$(dirname "$0")/.."
(cd dashboard && npm ci --silent && npx vite build --outDir ../public --emptyOutDir)
rm -rf dashboard/node_modules   # not part of the deployed function
python3 -m pip install --quiet "alembic>=1.13" "sqlalchemy>=2" "psycopg[binary]>=3" pydantic pydantic-settings 2>/dev/null || true
if [ "${VERCEL_ENV:-}" = "production" ]; then
  python3 -m alembic upgrade head
else
  python3 -m alembic current || echo "alembic current failed (preview build: not fatal)"
fi
