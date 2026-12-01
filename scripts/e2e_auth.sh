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
