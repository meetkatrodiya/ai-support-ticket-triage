#!/usr/bin/env bash
# End-to-end checks against the real Docker stack: HTTP calls, direct database checks, restarts,
# crashes and outages. Needs docker (with compose) and python3; no API key.
#
#   ./scripts/e2e/run.sh                         # all three phases
#   ./scripts/e2e/run.sh phase1_api.py           # one phase
#   E2E_REAL_PROVIDERS=1 ./scripts/e2e/run.sh    # also hit the real Anthropic/Voyage APIs with
#                                                # invalid keys (needs internet, costs nothing)
#
# WARNING: wipes the tickets in the local compose database.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"

echo "Building and starting the stack..."
(cd "$root" && LLM_PROVIDER=fake EMBEDDINGS_PROVIDER=fake docker compose up -d --build --wait >/dev/null)

phases=("$@")
[ ${#phases[@]} -eq 0 ] && phases=(phase1_api.py phase2_worker.py phase3_config.py phase4_failures.py)

failed=0
for phase in "${phases[@]}"; do
  echo
  echo "################ $phase ################"
  (cd "$here" && python3 "$phase") || failed=1
done

echo
if [ "$failed" -eq 0 ]; then echo "All phases passed."; else echo "Some checks FAILED (see above)."; fi
exit "$failed"
