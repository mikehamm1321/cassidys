#!/bin/sh
# Build and start the online ordering service on Replit (see docs/runbooks/online-ordering-deploy.md).
# Usage: sh scripts/ordering/replit.sh build|start
# REPLIT_SH_DRY_RUN=1 prints the commands instead of running them (used by the tests).
# This script prints no secret and no environment value.

PNPM_VERSION=10.34.9
command=$1

# The service needs Node 22.12 or newer (the storefront build tool, Vite 8, needs 22.12+); the repo's
# engines (>=26) are for the shop's hub.
version=$(node -p 'process.versions.node' 2>/dev/null)
major=${version%%.*}
rest=${version#*.}
minor=${rest%%.*}
refuse() {
  echo "Online ordering needs Node.js 22.12 or newer; $1. Choose Node.js 22.12+ in the Repl's Dependencies/System settings." >&2
  exit 1
}
case "$major.$minor" in
*[!0-9.]* | . | .* | *.) refuse "this Repl has no working Node.js" ;;
esac
if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 12 ]; }; then
  refuse "this Repl has v$version"
fi

export npm_config_engine_strict=false

run() {
  if [ -n "$REPLIT_SH_DRY_RUN" ]; then
    echo "RUN $*"
    echo "ENV npm_config_engine_strict=$npm_config_engine_strict npm_config_production=${npm_config_production-} HOST=${HOST-} PORT=${PORT-}"
  else
    "$@"
  fi
}

case "$command" in
build)
  # pnpm 10.34.9: the one on PATH if it is that version, otherwise fetched with npx.
  if [ "$(pnpm --version 2>/dev/null)" = "$PNPM_VERSION" ]; then
    set -- pnpm
  else
    set -- npx --yes "pnpm@$PNPM_VERSION"
  fi
  # No database work here: the service creates its tables itself when it starts.
  # npm_config_production=false keeps devDependencies (vite, tsx) even if Replit sets NODE_ENV=production
  # while building. For the install only: the build and the service do not get it.
  export npm_config_production=false
  run "$@" install --frozen-lockfile --filter '@cassidys/app-cloud-api...' --filter '@cassidys/app-ordering...' || exit 1
  unset npm_config_production
  run "$@" --filter @cassidys/app-ordering build || exit 1
  ;;
start)
  export HOST=0.0.0.0
  export PORT=4100
  # One process: node runs the service directly (not through pnpm or tsx's own launcher), so a stop's
  # SIGTERM reaches the service, which closes its open requests before it exits.
  cd "$(dirname "$0")/../../apps/cloud-api" || exit 1
  if [ -n "$REPLIT_SH_DRY_RUN" ]; then
    run node --import tsx src/main.ts
  else
    exec node --import tsx src/main.ts
  fi
  ;;
*)
  echo "Usage: sh scripts/ordering/replit.sh build|start" >&2
  exit 2
  ;;
esac
