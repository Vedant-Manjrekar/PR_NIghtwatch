#!/bin/bash
# Detached launcher for Next.js (logs to artifacts). No secrets.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p artifacts/six-hour-run/logs
# start nextjs under caffeinate, detached; output to log file
nohup /usr/bin/caffeinate -dimsu npm run dev >> artifacts/six-hour-run/logs/nextjs.stdout.log 2>&1 &
echo $!
