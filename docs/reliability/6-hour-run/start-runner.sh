#!/bin/bash
# Start exactly one supervised runner with the existing .env.local credentials.
# Never prints values. ONLY invoke after explicit user authorization.
set -euo pipefail
cd "$(dirname "$0")/../.."

# tsx does not auto-load .env.local; source it into this runner shell only.
set -a
# shellcheck disable=SC1091
source ./.env.local
set +a

# Explicit, non-secret safety and operational overrides.
export PR_NIGHTWATCH_BASE_URL=http://localhost:3000
export ALLOW_AUTONOMOUS_PUSH=false
export RUNNER_POLL_INTERVAL_MS=120000
export RUNNER_HEALTH_ENABLED=true
export RUNNER_HEALTH_HOST=127.0.0.1
export RUNNER_HEALTH_PORT=3117
export RUNNER_LOG_FILE=./data/logs/runner.jsonl
export RUNNER_LOG_MAX_BYTES=10485760
export RUNNER_LOG_MAX_FILES=5
export RUNNER_LOG_STDOUT=true

exec caffeinate -dimsu npm run runner
