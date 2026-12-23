# PR Nightwatch — 6-Hour Autonomous Execution Test Evidence

## Execution Window & Duration

- **Duration:** 6 hours (`2026-12-22T07:20:28.577Z` to `2026-12-22T13:20:28.577Z` UTC)
- **Final runner shutdown:** `2026-12-22T13:21:51.893Z` UTC
- **Environment:** `ALLOW_AUTONOMOUS_PUSH=false`, `RUNNER_POLL_INTERVAL_MS=120000`, health server on `127.0.0.1:3117`, Next.js on `http://localhost:3000`, `caffeinate -dimsu` active on runner and Next.js.

## What Was Monitored

- **Runner health (`/health`):** 28 JSON snapshots in `health/` (`1` start, `24` 15-minute intervals from `07:35:07Z` to `13:20:09Z`, `1` pre-restart, `1` post-restart, `1` final) with `0` collection failures, plus `health/collection-log.jsonl` (28 entries) and `health/metrics.jsonl` (24 entries).
- **Poll cycles & stability:** `182` authorized `runner.cycle_complete` events (`91` pre-restart + `91` post-restart), `consecutiveCycleFailures: 0`, `circuitBreaker: "closed"`, `diskGuardOk: true`, `lastError: null`.
- **Next.js & collector continuity:** Next.js (`PID 21289`) and collector (`PID 21625`) remained running continuously across the 6-hour window.
- **Safety invariants & PR #4 workflow:** `runner_jobs` id=1 claimed PR #4 (`1f8da9cd18b44ba255ab736ddd806722eaa39fb3`) at `07:20:31.211Z`; Omega run `workflow_run_cdd24baf-c4d3-4317-856f-7a34a93b5d6d` (`orchestration_runs` id=2) completed `input` through `check_verification` and stopped at `push_approval` (`waiting_approval`, `approval_decision=null`). `push_approvals=22` (historical), `push_intents=0`, `push_executions=3` (historical), `orchestration_reconciliation_leases=0`.

## Controlled Runner Restart (Hour 3)

- At `10:20:45.828Z`, `SIGTERM` was sent only to recorded runner `PID 21743` (`pr-nightwatch-21743-29b9b184-ba50-4018-8919-d35083312ba1`).
- Graceful drain completed at `10:20:46.306Z` (`runner.shutdown_complete`, `drained: true`, `pollCount: 91`, `0` `runner.shutdown_drain_expired`), port `3117` closed.
- Relaunched at `10:20:56.110Z` as `PID 29578` (`pr-nightwatch-29578-3869bb60-3720-480d-8afb-06904069a92e`) with identical configuration; Next.js (`21289`) and collector (`21625`) untouched. See `recovery-evidence.md`.

## Shutdown & Drain Results (Hour 6)

- `SIGTERM` sent only to `PID 29578` at `13:21:51.430Z` -> `runner.shutdown_complete` at `13:21:51.893Z` (`drained: true`, `pollCount: 91`, `0` `runner.shutdown_drain_expired`), port `3117` closed.
- Health collector completed `24/24` intervals at `13:20:09Z`, wrote `snapshot-2026-12-22T13-20-09Z-final.json`, and cleaned up its PID/lock files via its `EXIT` trap.
- Next.js (`PID 21289`) was stopped afterward; ports `3000` and `3117` closed with no remaining processes.

## What This Test Proves (and Does Not Prove)

**Proves:**
- Long-running runner stability over 6 hours (`182` clean poll cycles, `0` cycle failures, `0` circuit-breaker trips).
- Clean single-instance `SIGTERM` drain and restart recovery without disturbing Next.js or duplicating work.
- End-to-end PR #4 workflow execution through verification and SonarQube gates, stopping cleanly at the human `push_approval` gate with `ALLOW_AUTONOMOUS_PUSH=false`.

**Does Not Prove:**
- Autonomous GitHub push execution (`ALLOW_AUTONOMOUS_PUSH=false` was enforced; no branch was pushed or merged).
- Multi-PR concurrent load or recovery from mid-job `SIGTERM` (PR #4 had already reached `waiting_approval` at `07:21:10Z` before the hour-3 restart).

## Known Inconsistencies & Pre-Start Incident

- **Pre-start accidental execution (`07:14:21Z`):** `bash artifacts/six-hour-run/start-runner.sh --help` ignored `--help` and started `PID 20948`, which ran PR #4 job 1 attempt 1 and failed (`pr_monitor`, `fetch failed` while Next.js was down) before exiting prior to `07:18Z`. Preserved in `baseline/accidental-prestart/` and `final/runner.jsonl.final-copy` (`1` pre-start `runner.cycle_complete` + `182` authorized = `183` total). Not counted in the 6-hour window.
- **`execution-summary.json` top-level `phase`:** Remains `"started"` despite `finalization.status: "completed"`.
- **`execution-summary.json` `10:21:43Z` monitor check:** Reports `"93 pre-restart + 1 post-restart clean cycle_complete events"`, whereas `final/runner.jsonl.final-copy` contains `1` pre-start + `91` authorized pre-restart + `1` post-restart = `93` total at that checkpoint.
- **`final/final-evidence-2026-12-22T13-22-36Z.json`:** `runnerLogEventCounts` is `null`.
- **Excluded large/binary state files:** `pr_nightwatch.db.final-copy`, `pr_nightwatch.db-shm.final-copy`, `pr_nightwatch.db-wal.final-copy`, and `workflow-runs.json.final-copy` (8.1 MB `.omega` dump) are excluded from git; their SHA-256 hashes are recorded in `final/final-evidence-2026-12-22T13-22-36Z.json`.
