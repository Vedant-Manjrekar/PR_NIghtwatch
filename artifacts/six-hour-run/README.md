# PR Nightwatch — Real Six-Hour Supervised Runner Test (COMPLETE)

Status: **SIX-HOUR RUNNER RELIABILITY TEST PASSED**. PR #4 autonomous workflow executed through the verification and SonarQube gates and stopped at the human push approval gate. **No autonomous fix/push occurred or is claimed.**

## Window and configuration

- Authorized start (UTC): `2026-12-22T07:20:28.577Z`; six hours elapsed `2026-12-22T13:20:28.577Z`; final runner shutdown complete `13:21:51.893Z`.
- Exactly one runner at any time; initial PID `21743` (instance `pr-nightwatch-21743-29b9b184-ba50-4018-8919-d35083312ba1`), hour-3 restarted PID `29578` (instance `pr-nightwatch-29578-3869bb60-3720-480d-8afb-06904069a92e`).
- Reviewed launcher: `start-runner.sh`, sourcing `.env.local` plus explicit non-secret overrides: `ALLOW_AUTONOMOUS_PUSH=false`, `RUNNER_POLL_INTERVAL_MS=120000`, health on `127.0.0.1:3117`, log `./data/logs/runner.jsonl` (10 MiB × 5), `PR_NIGHTWATCH_BASE_URL=http://localhost:3000`. `caffeinate -dimsu` prevented sleep for runner and Next.js.
- Next.js PID `21289` stayed up throughout; collector PID `21625` collected 15-minute snapshots.
- Evidence: `execution-summary.json`, `recovery-evidence.md`, `baseline/`, `health/`, `final/`, `logs/`.

## 1. Six-hour runner reliability evidence

- **Continuous polling:** 91 clean poll cycles before the hour-3 restart and 91 after (182 authorized-run cycles; 183 `runner.cycle_complete` lines in log including one pre-start unplanned execution documented below). `lastError: null`, `consecutiveCycleFailures: 0`, `circuitBreaker: closed`, `diskGuard.ok: true`, `rateLimit.blocked: false` at all monitored checkpoints.
- **Health snapshots:** 28 full JSON `/health` snapshots — `start` (1), `interval` (24 × 15 min from `07:35:07Z` to `13:20:09Z`), `restart` (1), `post-restart` (1), `final` (1). **0 collection failures** (`health/collection-failures.jsonl` never created); 24 supplemental `metrics.jsonl` lines.
- **Controlled hour-3 restart:** at `10:20:45.828Z` `SIGTERM` was sent **only** to recorded PID `21743` → `runner.shutdown_started` → `runner.shutdown_complete` (`10:20:46.306Z`, `drained: true`, `pollCount: 91`); 0 `runner.shutdown_drain_expired`; port 3117 closed; Next.js and collector untouched. Relaunched with identical environment as PID `29578` (`10:20:56.110Z`); new `runner.started`, `runner.ready`, healthy `/health`, clean first cycle. Full timeline in `recovery-evidence.md`.
- **Final shutdown:** `SIGTERM` only to PID `29578` → `runner.shutdown_started` (`13:21:51.430Z`) → `runner.shutdown_complete` (`13:21:51.893Z`, `drained: true`, `pollCount: 91`); 0 drain-expired; port 3117 closed. Collector finished 24/24 intervals and captured `snapshot-2026-12-22T13-20-09Z-final.json`, clearing `collector.pid`, `.collector.lock`, `.collector-stop`. Next.js stopped only afterward (`SIGTERM` to launcher PID `21289`); ports 3000 and 3117 closed; no runner, collector, or Next.js processes remain.
- **Preservation:** original `data/pr_nightwatch.db`, `-wal`, `-shm`, `data/logs/runner.jsonl`, and `.omega/workflow-runs.json` left in place unmodified; copies and SHA-256 hashes in `final/final-evidence-2026-12-22T13-22-36Z.json`.

## 2. Actual PR #4 autonomous workflow execution evidence

This is distinct from the reliability evidence above and is supported by `orchestration_runs`, `orchestration_run_events`, `runner_jobs`, and `data/logs/runner.jsonl`:

- Runner detected PR #4 (head `1f8da9cd18b44ba255ab736ddd806722eaa39fb3`, `bug/ignore-false-completed-flag`) and claimed job 1 on the first authorized poll at `07:20:31.213Z` (attempt 2 of 2; attempt 1 had failed during the pre-start unplanned execution).
- Omega run `workflow_run_cdd24baf-c4d3-4317-856f-7a34a93b5d6d` (`orchestration_runs` id=2) executed stages: `input`, `pr_monitor`, `failure_investigator`, `check_findings`, `coding_worker`, `check_workspace`, `verification`, `sonarqube_gate`, `check_sonarqube_gate`, `check_verification` — all recorded `stage_completed` in `orchestration_run_events` (ids 4–14, `07:20:32.975Z`–`07:21:10.673Z`).
- At `07:21:10.671Z` the workflow emitted `approval_requested` at stage `push_approval` ("Human approval required before push"); runner logged `runner.job_stopped_at_approval` at `07:21:10.676Z`. Job 1 final state: `succeeded` / `stopped_at_approval`; orchestration run id=2: `waiting_approval`, `current_stage=push_approval`, `approval_decision=null`.
- **No autonomous fix or push took place:** `push_approvals=22` (all historical `approved`, 0 pending, latest `2026-12-20T19:58:54.066Z`), `push_intents=0`, `push_executions=3` historical. Remote demo repo state (`final/remote-demo-repo-state.json`) shows PR #4 head SHA `1f8da9cd...` and `pushedAt=2026-12-22T06:56:55Z`, both predating this test. No PR was pushed, committed, merged, or modified by the supervisor or runner.

## Safety invariants

- `ALLOW_AUTONOMOUS_PUSH=false` enforced in the runner startup environment and confirmed in `runner.ready`.
- No workflow was approved, rejected, or resumed; no verification or SonarQube gate bypassed; no silent repairs; no credentials exposed.
- No `pkill`, `killall`, or name-matching signals used; only recorded PIDs signaled. Exactly one runner instance throughout.

## Transparency: pre-start unplanned execution

At `07:14:21Z`, before the authorized start, `start-runner.sh --help` ignored the flag and briefly started an unplanned runner (instance `pr-nightwatch-20948-...`, PID `20948`). It claimed PR #4 job 1 attempt 1, recorded orchestration run id=1 `failed` (`pr_monitor`, `fetch failed` while Next.js was not yet running), logged `runner.job_failed`, and exited before `07:18Z`. Evidence preserved in `baseline/accidental-prestart/` and in the original DB/log; no cleanup or repair performed. That ~2-minute interval is **not** counted as six-hour test time.

## Evidence index

- `execution-summary.json` — startup config, monitor checks, restart, finalization.
- `recovery-evidence.md` — hour-3 and hour-6 shutdown/restart evidence.
- `baseline/baseline-2026-12-22T06-19-13Z.json`, `baseline/baseline-start-2026-12-22T07-19-31Z.json` — preflight and authorized-start baselines.
- `health/snapshot-*.json` (28), `health/collection-log.jsonl`, `health/metrics.jsonl` — health evidence.
- `health/runner-pid-pre-restart.txt` — pre-restart PID record.
- `final/final-evidence-2026-12-22T13-22-36Z.json` — post-shutdown DB counts, hashes, evidence copies.
- `final/remote-demo-repo-state.json` — read-only GitHub state showing no remote changes.
