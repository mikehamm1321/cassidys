#!/usr/bin/env bash
# Build the staff dashboard into public/ (served by Vercel's CDN) and deploy the API + dashboard.
# Usage: scripts/deploy_vercel.sh           (production)
#        scripts/deploy_vercel.sh --preview (preview URL only)
set -euo pipefail
cd "$(dirname "$0")/.."
(cd dashboard && npm ci --silent && npx tsc --noEmit && npx vite build --outDir ../public --emptyOutDir)
if [ "${1:-}" = "--preview" ]; then vercel deploy; else vercel deploy --prod; fi
