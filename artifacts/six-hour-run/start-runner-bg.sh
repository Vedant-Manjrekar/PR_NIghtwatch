#!/bin/bash
# Detached launcher for the reviewed start-runner.sh. No secrets.
set -euo pipefail
cd "$(dirname "$0")/../.."
nohup bash artifacts/six-hour-run/start-runner.sh >> artifacts/six-hour-run/runner-stdout.log 2>&1 &
echo "launcher_pid=$!"
