#!/usr/bin/env bash
# Deploy the API and dashboard by hand. Vercel runs scripts/vercel_build.sh for every deployment (it
# builds the dashboard and, for production, migrates the database), so nothing is built here.
# Merging to main deploys production too; this is for a computer with the Vercel CLI logged in.
# Usage: scripts/deploy_vercel.sh           (production)
#        scripts/deploy_vercel.sh --preview (preview URL only)
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" = "--preview" ]; then vercel deploy; else vercel deploy --prod; fi
