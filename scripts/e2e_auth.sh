#!/usr/bin/env bash
# Sign-up / sign-in suite (tests/e2e/auth.e2e.mjs) against an isolated server.
# Needs Playwright's browsers: npx playwright-core install chromium webkit firefox

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="$(mktemp -d "${TMPDIR:-/tmp}/why-e2e.XXXXXX")"
source "$ROOT/scripts/feature_test/isolated_server.sh"
trap 'stop_isolated_server; rm -rf "$RUN"' EXIT

SERVER_PROTOCOL=https start_isolated_server "$RUN"
E2E_ORIGIN="$ORIGIN" node "$ROOT/tests/e2e/auth.e2e.mjs"
stop_isolated_server

# An account made with a passkey, at the one address where that passkey works.
OLD_HOST=why-academy.gainullin.workers.dev
SERVER_PROTOCOL=https LOCAL_UPSTREAM="$OLD_HOST" start_isolated_server "$RUN/old"
E2E_HOST="$OLD_HOST" E2E_PORT="$PORT" E2E_STATE="$RUN/old/state" node "$ROOT/tests/e2e/auth_passkey.e2e.mjs"
