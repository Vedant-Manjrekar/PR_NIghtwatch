#!/bin/sh
# Collect one full JSON health snapshot from the runner health endpoint.
# Usage: collect-health-snapshot.sh [label]
# Never stops the runner; failures are recorded and retried at the next interval.
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
URL="http://127.0.0.1:3117/health"
LABEL="${1:-interval}"
TS="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
OUT="$DIR/snapshot-${TS}-${LABEL}.json"
TMP="$(mktemp "$DIR/.snapshot-XXXXXX.tmp")"
ERR_FILE="$(mktemp "$DIR/.curl-error-XXXXXX.tmp")"
trap 'rm -f "$TMP" "$ERR_FILE"' EXIT HUP INT TERM

if [ -e "$OUT" ]; then
  printf '{"capturedAtUtc":"%s","label":"%s","file":"%s","status":"skipped_existing"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LABEL" "$(basename "$OUT")" >> "$DIR/collection-log.jsonl"
  exit 0
fi

if curl -fsS --max-time 10 "$URL" > "$TMP" 2>"$ERR_FILE"; then
  # mv -n never overwrites an existing snapshot created concurrently.
  if mv -n "$TMP" "$OUT"; then
    printf '{"capturedAtUtc":"%s","label":"%s","file":"%s","status":"ok"}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LABEL" "$(basename "$OUT")" >> "$DIR/collection-log.jsonl"
  else
    printf '{"capturedAtUtc":"%s","label":"%s","file":"%s","status":"skipped_existing"}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LABEL" "$(basename "$OUT")" >> "$DIR/collection-log.jsonl"
  fi
else
  ERR="$(tr '\n' ' ' < "$ERR_FILE" | sed 's/"/\\"/g')"
  printf '{"capturedAtUtc":"%s","label":"%s","status":"failed","error":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LABEL" "$ERR" >> "$DIR/collection-failures.jsonl"
fi
exit 0
