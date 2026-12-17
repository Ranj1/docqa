#!/usr/bin/env bash
# Runs the load test, then puts the app back to normal, even if the test fails.
#
#   bash loadtest/run.sh                 # 10 question users, 20 browsing, 2 uploading
#   LOAD=30 bash loadtest/run.sh         # three times as many
#   WORKERS=3 bash loadtest/run.sh       # with 3 workers instead of 1
#   HOLD=5m SCENARIOS=ask bash loadtest/run.sh
#
# Watch Grafana (http://localhost:3000) while it runs. See docs/load-testing.md.
set -euo pipefail
cd "$(dirname "$0")/.."

normal=(docker compose --profile app --profile monitoring)
load_test=(docker compose -f docker-compose.yml -f loadtest/compose.yml --profile app --profile monitoring)

back_to_normal() {
  echo
  echo "Putting the app back to normal (real AI, normal rate limits, 1 worker)..."
  "${normal[@]}" up -d --scale worker=1
}
trap back_to_normal EXIT

echo "Load test mode: fake AI with realistic delays, high rate limits, ${WORKERS:-1} worker(s)."
"${load_test[@]}" up -d --build --scale "worker=${WORKERS:-1}"

echo
echo "Running k6: LOAD=${LOAD:-10} HOLD=${HOLD:-2m} SCENARIOS=${SCENARIOS:-browse,ask,upload}"
"${load_test[@]}" --profile loadtest run --rm k6
