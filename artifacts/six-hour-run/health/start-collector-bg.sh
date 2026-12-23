#!/bin/bash
# Detached launcher for the reviewed 15-minute collector loop. No secrets.
set -euo pipefail
cd "$(dirname "$0")/../.."
nohup bash artifacts/six-hour-run/health/collector-loop.sh >> artifacts/six-hour-run/logs/collector.stdout.log 2>&1 &
sleep 1
echo "launcher_pid=$!"
if [ -f artifacts/six-hour-run/health/collector.pid ]; then
  echo "collector_pid=$(cat artifacts/six-hour-run/health/collector.pid)"
else
  echo "collector_pid=UNKNOWN" >&2
  exit 1
fi
