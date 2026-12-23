# Hour-3 Controlled Runner Restart — Recovery Evidence

Authorized six-hour supervised runner test. Restart performed at ~hour 3 (2026-12-22T10:20Z UTC), gracefully stopping **only** the recorded runner PID and restarting with the identical reviewed environment. Next.js and the health collector were never signaled or stopped.

## Timeline (UTC)

| Time | Event | Evidence |
| --- | --- | --- |
| 10:20:08Z | 15-minute interval snapshot | `health/snapshot-2026-12-22T10-20-08Z-interval.json` |
| 10:20:41Z | Pre-restart snapshot (`restart` label) | `health/snapshot-2026-12-22T10-20-41Z-restart.json` |
| 10:20:41Z | Pre-restart PID preserved (`21743`) | `health/runner-pid-pre-restart.txt` |
| 10:20:45.828Z | `SIGTERM` sent **only** to PID `21743`; `runner.shutdown_started` (`signal_SIGTERM`) | `data/logs/runner.jsonl` |
| 10:20:46.306Z | `runner.shutdown_complete` (`drained: true`, `pollCount: 91`); no `runner.shutdown_drain_expired` (count 0); port 3117 closed; old PID gone | `data/logs/runner.jsonl`, `lsof`, `ps` |
| 10:20:56.110Z | New runner started with same `start-runner.sh` environment (`ALLOW_AUTONOMOUS_PUSH=false`, `RUNNER_POLL_INTERVAL_MS=120000`); new PID `29578`; `runner.started`, `runner.ready` | `data/logs/runner.jsonl` |
| 10:20:59.030Z | First post-restart poll cycle completed cleanly (`synced: true`, `errors: []`) | `data/logs/runner.jsonl`, `/health` |
| 10:21:11Z | Post-restart snapshot; `/health` `running`, breaker `closed`, diskGuard ok, `lastError: null` | `health/snapshot-2026-12-22T10-21-11Z-post-restart.json` |

## Identity / process continuity

- Pre-restart instance: `pr-nightwatch-21743-29b9b184-ba50-4018-8919-d35083312ba1` (PID `21743`)
- Post-restart instance: `pr-nightwatch-29578-3869bb60-3720-480d-8afb-06904069a92e` (PID `29578`, recorded in `artifacts/six-hour-run/runner.pid`)
- Next.js PID `21289` and collector PID `21625` unchanged throughout; `/api/health` `ok` before and after.
- Exactly one runner instance before and after restart (no `pkill`, `killall`, or name matching used).

## Safety invariants verified unchanged

- `push_approvals`: 22 (all historical `approved`, 0 pending) before and after.
- `push_intents`: 0 before and after.
- `push_executions`: 3 historical, unchanged.
- `orchestration_runs`: id 1 `failed` (`pr_monitor`), id 2 `waiting_approval` (`push_approval`, `approval_decision=null`) — unchanged; `reconciliation_count=0`.
- `orchestration_run_events`: 15 before and after; `orchestration_reconciliation_leases`: 0.
- `runner_jobs`: id 1 `succeeded` / `stopped_at_approval` — no new job claimed, no workflow resumed, no push.
- No approval or resume action taken; human approval gate untouched.

## Final shutdown (hour 6, 2026-12-22T13:21Z UTC)

- `SIGTERM` sent only to recorded runner PID `29578` → `runner.shutdown_started` (`13:21:51.430Z`), `runner.shutdown_complete` (`13:21:51.893Z`, `drained: true`, `pollCount: 91`), 0 `runner.shutdown_drain_expired`, port 3117 closed, PID gone.
- Health collector completed all 24 intervals at `13:20:09Z`, captured `snapshot-2026-12-22T13-20-09Z-final.json`, and cleared `collector.pid`, `.collector.lock`, `.collector-stop` via its documented EXIT trap.
- Next.js stopped only after runner shutdown confirmed (`SIGTERM` to launcher PID `21289`); port 3000 closed; no runner, collector, or Next.js processes remain.
- All original database, logs, WAL/SHM, and `.omega/workflow-runs.json` preserved in place; SHA-256 hashes and copies in `artifacts/six-hour-run/final/`.
