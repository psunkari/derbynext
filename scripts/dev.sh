#!/usr/bin/env bash
# Runs the standalone DerbyNext Node server for local development.
#
#   scripts/dev.sh            # http://localhost:8000
#   PORT=9000 scripts/dev.sh
#
# Needs Node 22.18+.
# Race data and config files go in $DERBYNEXT_DATA (default ./.data).

set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8000}"
DATA="$(mkdir -p "${DERBYNEXT_DATA:-.data}" && cd "${DERBYNEXT_DATA:-.data}" && pwd)"
mkdir -p "$DATA/config"

# The browser timer's scripts and profiles, and the browser bundle.
node scripts/generate.ts >/dev/null

export DERBYNEXT_CONFIG_DIR="${DERBYNEXT_CONFIG_DIR:-$DATA/config}"
export DERBYNEXT_DATA_DIR="${DERBYNEXT_DATA_DIR:-$DATA/races}"
mkdir -p "$DERBYNEXT_DATA_DIR"

export DERBYNEXT_SESSIONS="${DERBYNEXT_SESSIONS:-$DATA/sessions.sqlite}"

PORT="$PORT" \
  DERBYNEXT_DB="${DERBYNEXT_DB:-}" \
  ${DERBYNEXT_SERVER:-node --disable-warning=ExperimentalWarning apps/server/src/main.ts}
