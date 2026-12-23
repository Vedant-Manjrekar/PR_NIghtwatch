#!/bin/bash
# Start Next.js dev server for the six-hour supervised test (no secrets).
# ONLY invoke after explicit user authorization.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PR_NIGHTWATCH_BASE_URL=http://localhost:3000
exec /usr/bin/caffeinate -dimsu npm run dev
