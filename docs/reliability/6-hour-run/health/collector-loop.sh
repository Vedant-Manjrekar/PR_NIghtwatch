#!/bin/sh
# 15-minute health-snapshot collector for the six-hour supervised test.
# Runs 24 intervals (6 hours) plus start/final capture. Non-fatal on failure.
# Never stops or restarts the runner or Next.js.
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
INTERVAL_SECONDS="${COLLECTOR_INTERVAL_SECONDS:-900}"
ITERATIONS="${COLLECTOR_ITERATIONS:-24}"
LOCK_DIR="$DIR/.collector.lock"
PID_FILE="$DIR/collector.pid"
STOP_FILE="$DIR/.collector-stop"

# Only one collector may run at a time; use a single clean stop marker.
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "collector already running (pid=$OLD_PID)" >&2
    exit 1
  fi
  rmdir "$LOCK_DIR" 2>/dev/null || true
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    echo "cannot acquire collector lock" >&2
    exit 1
  fi
fi

printf '%s\n' "$$" > "$PID_FILE"
rm -f "$STOP_FILE"
SLEEP_PID=""

sleep_interval() {
  sleep "$INTERVAL_SECONDS" &
  SLEEP_PID=$!
  wait "$SLEEP_PID" || true
  SLEEP_PID=""
}

on_signal() {
  : > "$STOP_FILE"
  # Signal only this collector's own sleep child; never the runner or Next.js.
  if [ -n "$SLEEP_PID" ]; then
    kill "$SLEEP_PID" 2>/dev/null || true
  fi
}

cleanup() {
  trap - EXIT INT TERM
  # Final best-effort snapshot if the health endpoint is reachable (non-fatal).
  "$DIR/collect-health-snapshot.sh" final
  rm -f "$PID_FILE" "$STOP_FILE"
  rmdir "$LOCK_DIR" 2>/dev/null || true
}

trap 'on_signal' TERM INT
trap 'cleanup' EXIT

"$DIR/collect-health-snapshot.sh" start

i=1
while [ "$i" -le "$ITERATIONS" ] && [ ! -f "$STOP_FILE" ]; do
  sleep_interval
  if [ -f "$STOP_FILE" ]; then
    break
  fi
  "$DIR/collect-health-snapshot.sh" interval
  # Supplemental metrics line (read-only); ignore all errors so collection
  # never disturbs the runner.
  LATEST="$(ls -1t "$DIR"/snapshot-*-interval.json 2>/dev/null | head -1 || true)"
  if [ -n "$LATEST" ] && command -v jq >/dev/null 2>&1; then
    FREE_KB="$(df -k "$ROOT" | awk 'NR==2 {print $4}')"
    WAL_BYTES="$(wc -c < "$ROOT/data/pr_nightwatch.db-wal" 2>/dev/null || echo 0)"
    jq -c --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
         --arg freeKb "$FREE_KB" \
         --arg walBytes "$WAL_BYTES" \
         '{capturedAtUtc:$ts,
          status:.status, instanceId:.instanceId, startedAt:.startedAt,
          uptimeMs:.uptimeMs, pollCount:.pollCount,
          lastPollAt:.lastPollAt, nextPollAt:.nextPollAt,
          consecutiveCycleFailures:.consecutiveCycleFailures,
          circuitBreaker:.circuitBreaker, queue:.queue,
          workers:.workers, lastError:.lastError,
          rateLimit:.rateLimit, diskGuard:.diskGuard,
          lastCycle:.lastCycle,
          freeDiskKb:($freeKb|tonumber), walBytes:($walBytes|tonumber)}' \
      "$LATEST" >> "$DIR/metrics.jsonl" 2>/dev/null || true
  fi
  i=$((i + 1))
done

# EXIT trap captures the final snapshot and removes PID/stop/lock state.
