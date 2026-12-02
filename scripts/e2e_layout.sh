#!/usr/bin/env bash
# Reader layout check (tests/e2e/layout.e2e.mjs): phone, iPad and laptop sizes
# in WebKit, light and dark. Needs `npx playwright-core install webkit`.
# Screenshots: tests/e2e/out/layout/<device>-<theme>/

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="$(mktemp -d "${TMPDIR:-/tmp}/why-layout.XXXXXX")"
OUT="$ROOT/tests/e2e/out/layout"
rm -rf "$OUT"
mkdir -p "$OUT"
source "$ROOT/scripts/feature_test/isolated_server.sh"
trap 'stop_isolated_server; rm -rf "$RUN"' EXIT

start_isolated_server "$RUN"
node "$ROOT/scripts/feature_test/make_fixture.mjs" "$RUN/attention-note.pdf" --book
# A second paper with other bytes, which another member puts on a space's shelf.
node "$ROOT/scripts/feature_test/make_fixture.mjs" "$RUN/variance.pdf" --no-outline
E2E_ORIGIN="$ORIGIN" E2E_TOKEN="$TOKEN" E2E_FIXTURE="$RUN/attention-note.pdf" E2E_FIXTURE2="$RUN/variance.pdf" E2E_OUT="$OUT" \
  node "$ROOT/tests/e2e/layout.e2e.mjs"
