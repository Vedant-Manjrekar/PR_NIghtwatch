# PR Nightwatch Backend

Backend service for **PR Nightwatch**, built with **Next.js 14 App Router**, **TypeScript**, **GitHub REST API**, and **SQLite (`better-sqlite3`)**.

Monitors open pull requests on `Vedant-Manjrekar/Task_Flow_API`, tracks commit check runs and GitHub Actions workflow runs, downloads and extracts workflow log ZIP archives with bounded storage limits, and tracks PR processing task status.

---

## Architecture

```text
src/
├── app/api/
│   ├── health/route.ts                     # GET  /api/health
│   ├── prs/
│   │   ├── route.ts                        # GET  /api/prs
│   │   ├── sync/route.ts                   # POST /api/prs/sync
│   │   └── [prNumber]/
│   │       ├── route.ts                    # GET  /api/prs/:prNumber
│   │       ├── checks/route.ts             # GET  /api/prs/:prNumber/checks
│   │       ├── logs/route.ts               # GET  /api/prs/:prNumber/logs
│   │       └── task-status/route.ts        # GET, PATCH /api/prs/:prNumber/task-status
│   └── workflows/[runId]/logs/route.ts     # GET  /api/workflows/:runId/logs
│   └── agents/
│       ├── pr-monitor/run/route.ts             # POST /api/agents/pr-monitor/run
│       ├── failure-investigator/run/route.ts   # POST /api/agents/failure-investigator/run
│       ├── coding-worker/run/route.ts          # POST /api/agents/coding-worker/run
│       └── verification/run/route.ts           # POST /api/agents/verification/run
├── config/env.ts                           # Zod-validated environment configuration
├── db/
│   ├── client.ts                           # SQLite connection manager (WAL + FK enabled)
│   ├── schema.ts                           # DDL for pull_requests, ci_checks, workflow_runs, task_status, monitoring_*, investigation_reports, verification_reports
│   └── repositories/                       # Data-access repositories per table
├── lib/
│   ├── agents/
│   │   ├── pr-monitor/                     # Deterministic PR Monitor Agent (types, agent, exports)
│   │   ├── failure-investigator/           # Failure Investigator Agent (evidence, prompt, AI providers)
│   │   ├── coding-worker/                  # Tirion Coding Worker Agent (isolated git workspace, CLI adapter)
│   │   └── verification/                   # Verification Agent (deps install, test/lint runner, fix validator)
├── omega/
│   ├── omega.workflow.json                 # Declarative Omega 1.5.0 workflow DAG
│   ├── tools.ts                            # Thin HTTP tool wrappers for the 4 agent endpoints
│   └── run.ts                              # Omega workflow runner + durable FileWorkflowRunStore writer
│   ├── ci-status.ts                        # GitHub status/conclusion normalization & summary
│   ├── errors.ts                           # Typed errors and HTTP error mapper
│   └── validation.ts                       # Request query/body/param Zod validation
├── services/
│   ├── github-client.ts                    # GitHub REST API client & log ZIP downloader
│   ├── log-extractor.ts                    # Bounded ZIP log extraction with tail truncation
│   ├── pr-service.ts                       # Query & task-status operations
│   ├── sync-service.ts                     # PR, check-run, and workflow-run sync orchestration
│   └── workflow-logs-service.ts            # Workflow log caching & error-resilient retrieval
└── types/
    ├── domain.ts                           # Normalized domain interfaces
    └── github.ts                           # GitHub REST API payload types
```

---

## Setup Instructions

### 1. Prerequisites
- Node.js 18+ (tested on Node 24)
- npm
- A GitHub Personal Access Token (`GITHUB_TOKEN`) with `repo` / `actions:read` access (strongly recommended for higher rate limits and required for downloading GitHub Actions workflow run logs).
- **Live GitHub pushes**: `GITHUB_TOKEN` requires **Contents: Read and write** permission before live pushes can succeed (`Contents: Read-only` tokens are rejected safely). Human approval via Omega (`push_approval` + `omega/run.ts --resume`) is required by default (`ALLOW_AUTONOMOUS_PUSH=false`).

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment Variables
Copy `.env.example` to `.env.local` (or `.env`):
```bash
cp .env.example .env.local
```

Set `GITHUB_TOKEN` in `.env.local`:
```env
GITHUB_TOKEN=ghp_your_token_here
GITHUB_OWNER=Vedant-Manjrekar
GITHUB_REPO=Task_Flow_API
GITHUB_API_BASE_URL=https://api.github.com
DATABASE_PATH=./data/pr_nightwatch.db
MAX_LOG_ZIP_BYTES=10485760
MAX_EXTRACTED_LOG_BYTES=524288
MAX_LOG_FILE_BYTES=262144
MAX_DIFF_BYTES=204800
MAX_FILE_PATCH_BYTES=32768
MAX_INVESTIGATION_LOG_BYTES=122880
GITHUB_REQUEST_TIMEOUT_MS=15000

# Optional AI provider for Failure Investigator Agent (openai | anthropic | gemini)
AI_PROVIDER=openai
OPENAI_API_KEY=your_openai_api_key
OPENAI_MODEL=gpt-4o-mini

# Coding Worker (Tirion CLI) configuration
TIRION_BIN=tirion
TIRION_TIMEOUT_MS=120000
TIRION_MAX_OUTPUT_BYTES=262144
WORKSPACES_DIR=./data/workspaces
```

### 4. Run the Server
```bash
npm run dev
```
The SQLite database and all four tables (`pull_requests`, `ci_checks`, `workflow_runs`, `task_status`) are initialized automatically on first database access.

### 5. Run Tests, Typecheck, and Lint
```bash
npm test
npm run typecheck
npm run lint
```

---

## Database Schema

- **`pull_requests`**: Stores open/closed PR metadata (`pr_number`, `title`, `description`, `author`, `head_branch`, `base_branch`, `head_sha`, `url`, `state`, `created_at`, `updated_at`, `synced_at`).
- **`ci_checks`**: Stores GitHub check runs per PR commit (`github_check_id`, `name`, `status`, `conclusion`, normalized `passing` | `failing` | `pending` | `neutral`, `details_url`, timestamps).
- **`workflow_runs`**: Stores GitHub Actions workflow runs linked to each PR (`github_run_id`, `name`, `event`, `status`, `conclusion`, `normalized_status`, `html_url`, `logs_status`, bounded `logs_files_json`, `logs_total_bytes`, `logs_truncated`, `logs_error`, `logs_fetched_at`).
- **`task_status`**: Tracks per-PR processing state (`task_type`, `status`: `pending` | `in_progress` | `completed` | `failed` | `skipped`, `summary`, `error_message`, `attempts`, timestamps). Automatically resets `pr_analysis` to `pending` when a PR receives a new `head_sha`.
- **`monitoring_runs`** & **`monitoring_events`**: Persist PR Monitor Agent cycle summaries and deduplicated `(pr_number, head_sha, event_type)` monitoring events.
- **`investigation_reports`**: Persists Failure Investigator reports (`head_sha`, `provider`, `root_cause`, `findings_json`, `report_json`) for validated Coding Worker handoff.
- **`verification_reports`**: Persists Verification Agent reports (`workspace_id`, `head_sha`, `overall_status`, `dependency_status`, `test_status`, `lint_status`, `fix_validation_status`, `report_json`).

---

## API Documentation

### `GET /api/health`
Checks database connectivity and active GitHub repository configuration.

### `POST /api/prs/sync`
Fetches open PRs from `Vedant-Manjrekar/Task_Flow_API` (or a single PR when `prNumber` is specified), fetches check runs and workflow runs for each PR's latest `head_sha`, and stores everything in SQLite.

**Optional JSON Body:**
```json
{
  "prNumber": 12,
  "includeLogs": false
}
```

### `GET /api/prs`
Lists stored pull requests with CI summary counts, workflow run count, and primary task status.

**Query Parameters:**
- `state`: `open` (default) | `closed` | `all`
- `ciStatus`: `passing` | `failing` | `pending` | `neutral` | `none`
- `taskStatus`: `pending` | `in_progress` | `completed` | `failed` | `skipped`
- `limit`: `1..200` (default `50`)
- `offset`: `>= 0` (default `0`)

### `GET /api/prs/:prNumber`
Returns full details for a stored PR including `ciSummary`, `ciChecks`, `workflowRuns`, and `taskStatuses`.

### `GET /api/prs/:prNumber/checks`
Returns CI check runs, aggregated CI summary, and associated workflow runs for the PR.
- Query `refresh=true` re-fetches PR checks and workflow runs from GitHub before responding.

### `GET /api/prs/:prNumber/logs`
Retrieves extracted workflow logs for all workflow runs on the PR's latest commit (or a specific run via `?runId=123`).
- Downloads and extracts GitHub's ZIP logs on demand and caches bounded output in SQLite.
- Query `refresh=true` forces re-downloading from GitHub.
- Missing (`404`), expired (`410`), and API/network errors are recorded in `logsStatus` (`missing`, `expired`, `error`) and returned cleanly without crashing.

### `GET /api/workflows/:runId/logs`
Retrieves (or fetches on demand) extracted logs for a specific stored GitHub Actions workflow run ID. Supports `?refresh=true`.

### `GET /api/prs/:prNumber/task-status`
Lists all task processing statuses for a PR.

### `PATCH /api/prs/:prNumber/task-status`
Updates or creates a task processing status entry for a PR.

**JSON Body:**
```json
{
  "taskType": "pr_analysis",
  "status": "completed",
  "summary": "Unit tests failed due to missing validation schema",
  "errorMessage": null
}
```

### `POST /api/agents/pr-monitor/run`
Runs a deterministic **PR Monitor Agent** cycle: syncs open PRs and CI checks from GitHub, compares against the previous monitoring cycle to detect newly discovered PRs and changed head SHAs, persists deduplicated monitoring events, and returns a structured monitoring report.

**Optional JSON Body:**
```json
{
  "prNumber": 1
}
```

### `POST /api/agents/failure-investigator/run`
Runs the **Failure Investigator Agent** for a specific PR: collects PR metadata, changed file patches (via GitHub Pull Request Files API), CI check results, and workflow run logs, then invokes the configured AI provider (`openai`, `anthropic`, or `gemini`) to diagnose CI failures and code/security issues.

Returns `503 AI_PROVIDER_NOT_CONFIGURED` if no AI provider API key is configured in environment variables.

**JSON Body:**
```json
{
  "prNumber": 1
}
```

### `POST /api/agents/coding-worker/run`
Runs the **Coding Worker Agent (Tirion)** for a persisted investigation finding on a PR:
- Validates the PR number, `findingIndex`, and confirms the PR's current GitHub `head_sha` matches the investigated `head_sha` (rejecting stale findings with `409 STALE_FINDING`).
- Creates an isolated temporary Git checkout under `WORKSPACES_DIR` at the exact PR head SHA (never touching PR Nightwatch or any original checkout).
- Invokes `tirion` non-interactively via `execFile` (`--cd`, `--prompt`, `--format result-json`, `--access workspace`, `--prompt-permission-mode allow-and-record`, `--ephemeral`, `--in-process`) with sensitive PR Nightwatch env vars stripped.
- Collects modified files and bounded Git diff without committing, pushing, or merging.

**JSON Body:**
```json
{
  "prNumber": 1,
  "findingIndex": 0
}
```

### `POST /api/agents/verification/run`
Runs the **Verification Agent** on an existing isolated workspace created by the Coding Worker:
- Validates `prNumber` and `workspaceId` (rejecting path traversal or PR mismatches).
- Installs dependencies via lockfile-pinned commands (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable` / `--frozen-lockfile`) when `node_modules` is absent.
- Executes `test` and `lint` scripts with sanitized environment variables, timeouts, and output size limits.
- Validates modified files and diff against the persisted investigation finding and persists the verification report in SQLite.

**JSON Body:**
```json
{
  "prNumber": 1,
  "workspaceId": "pr-1-f0-2026-12-19T11-37-10-304Z-1324c49f"
}
```

---

## Omega Orchestration (Agent 5)

`omega/omega.workflow.json` connects all 4 agents sequentially using thin HTTP tool wrappers in `omega/tools.ts` against `PR_NIGHTWATCH_BASE_URL` (default `http://localhost:3000`).

### Validate the Workflow
```bash
npm run omega:validate
```

### Run the Workflow for PR #1
Start the backend (`npm run dev`), then run:
```bash
npm run omega:run -- --pr 1
```
Optional flags: `--finding-index 0 --base-url http://localhost:3000`.

### Inspect Durable Run Results
Runs are persisted to `.omega/workflow-runs.json` (gitignored):
```bash
omega workflow list --run-store .omega/workflow-runs.json --json
omega workflow get <runId> --run-store .omega/workflow-runs.json --json
omega workflow evidence <runId> --run-store .omega/workflow-runs.json --json
```

---

## Crash Recovery and Restart Reconciliation

Recovery is metadata-only: it never resumes a workflow, changes an approval decision, pushes, merges, force-pushes, or targets a base branch.

- `orchestration_runs` indexes every lifecycle attempt before Omega executes it. Initial runs are keyed with a temporary `local:` ID and rekeyed to the original Omega run ID once Omega mints it; `result_omega_run_id`, `resumed_from_run_id`, and `attempt` preserve lineage.
- Lifecycle transitions use compare-and-swap (`expected status`, owner instance, affected-row check) and deduplicated events. Terminal states are immutable.
- `orchestration_reconciliation_leases` enforces one active reconciler across processes. Status/lease/lineage indexes and `busy_timeout = 5000` make repeated startup safe.
- Execution ownership is `instance_id + owner_pid + owner_started_at + heartbeat/lease`; renewal requires an unexpired lease held by the same instance. Heartbeats stop when a run finishes or ownership is lost.
- `push_intents` records a durable intent before any push. `push_executions` remains an immutable audit table keyed by `intent_key`; recovery creates a missing audit row only when the authoritative approval still matches and the observed remote head equals the intended local commit. It never retries the push.
- Reconciliation reads the encrypted Omega store only through `FileWorkflowRunStore` APIs. Fresh leases keep running; expired runs reconcile only from authoritative terminal continuations or approved push audits; waiting approval stays waiting; orphan Omega records are backfilled without execution.

### Startup Integration

`src/instrumentation.ts` starts write-mode reconciliation once per server process when `RECONCILIATION_ON_STARTUP=true` (default). It is nonblocking, logs failures, and has no retry loop. Use `RECONCILIATION_ON_STARTUP=false` to disable it.

### Manual Reconciliation

Dry-run is the default and writes nothing:

```bash
npm run omega:reconcile -- --dry-run
```

Explicit write mode reconciles lifecycle/intent metadata only:

```bash
npm run omega:reconcile -- --write
```

Optional flags: `--run-store <path>`, `--db <path>`, `--no-remote-read`. To skip remote observation entirely (pending push intents then require manual review), use:

```bash
npm run omega:reconcile -- --write --no-remote-read
```

## Supervised Autonomous Runner (Task 6.3)

`npm run runner` starts the continuous supervised runner: it polls GitHub every
120 seconds (default), queues durable fix jobs for eligible failing PRs in a
SQLite job queue, and starts the existing Omega workflow (PR Monitor → Failure
Investigator → Coding Worker → Verification → SonarQube Quality Gate) for each
job. Every workflow run stops at the mandatory human approval gate.

### Safety Invariants

- The runner only ever STARTS workflows. It never resumes, approves, rejects,
  merges, force-pushes, or pushes to a base branch. Resumption after approval
  remains a separate, explicitly human-triggered operation
  (`npm run omega:run -- --resume <runId> --approve|--reject`).
- Keep `ALLOW_AUTONOMOUS_PUSH=false`. The runner logs a warning if it is
  enabled but still never pushes; the push agent remains behind human approval.
- Duplicate fixes are prevented by the unique `(job type, PR, head SHA)` queue
  key, per-PR serialization enforced in SQL across processes, and eligibility
  guards (no new job while an orchestration run is queued/running/
  waiting_approval/interrupted, a push intent is pending, or a runner job is
  active for that PR).
- A new head SHA supersedes an older *pending* job for the same PR; running
  jobs are never superseded.
- Jobs have an attempt cap (default 2) with exponential backoff. Exceeding the
  per-job execution budget (default 30 min) is terminal for that job key: the
  abandoned run is left to Task 6.2 reconciliation and is never auto-retried.
- Shutdown is graceful and bounded (default 30 s drain): in-flight jobs finish
  where possible; anything still running keeps its DB lease, which expires and
  is recovered on the next startup. Pending approvals and push intents are
  never modified during shutdown or restart.
- GitHub calls are rate-limit aware: Retry-After / `x-ratelimit-reset` waits
  are bounded (default 120 s) and requests fail closed beyond that; 429/5xx/
  network errors retry with bounded exponential backoff plus jitter (default 3
  retries). 401/404 are never retried.
- Disk/WAL safety is fail-closed: below `RUNNER_DISK_MIN_FREE_MB` free space or
  above `RUNNER_WAL_MAX_MB` WAL size (after `wal_checkpoint(TRUNCATE)`), cycles
  are skipped until the condition clears.
- Workspace GC only removes directories matching the `pr-<n>-f<idx>-…` pattern
  that are older than the TTL or beyond the count cap, and never deletes a
  workspace referenced by a pending/running runner job, a pending push intent,
  a recorded push approval, or an active orchestration run for that PR.

### Operational Commands

```bash
npm run runner                 # continuous supervised runner (default)
npm run runner -- --once       # single poll cycle, then drain and exit
npm run runner -- --help
curl -s http://127.0.0.1:3117/health       # runner health snapshot
curl -s http://127.0.0.1:3117/health/live  # liveness probe
```

Health snapshot fields: `status`, `instanceId`, `startedAt`/`uptimeMs`,
`lastPollAt`/`nextPollAt`/`pollCount`, `consecutiveCycleFailures`,
`circuitBreaker` (closed/open/half_open), `queue` depth per status, `workers`
(state + current job), `lastError`, `rateLimit` (limit/remaining/reset/
blocked/throttled counts), `diskGuard` (free/WAL bytes + reasons), and
`lastCycle` summary.

Structured JSON-lines logs go to `RUNNER_LOG_FILE` (default
`./data/logs/runner.jsonl`) with size-based rotation (`RUNNER_LOG_MAX_BYTES`,
`RUNNER_LOG_MAX_FILES`); `RUNNER_LOG_STDOUT=true` mirrors lines to stdout.

### Configuration Variables (defaults)

| Variable | Default | Purpose |
| --- | --- | --- |
| `RUNNER_POLL_INTERVAL_MS` | 120000 | Polling interval |
| `RUNNER_WORKER_CONCURRENCY` | 1 | Parallel job workers |
| `RUNNER_JOB_ATTEMPT_CAP` | 2 | Max attempts per job key |
| `RUNNER_JOB_BUDGET_MS` | 1800000 | Per-job wall-clock execution budget |
| `RUNNER_JOB_LEASE_MS` | 2700000 | Cross-process job lease TTL |
| `RUNNER_JOB_BACKOFF_BASE_MS` / `_MAX_MS` | 60000 / 900000 | Retry backoff bounds |
| `RUNNER_MAX_JOBS_PER_CYCLE` | 20 | Enqueue cap per cycle |
| `RUNNER_CYCLE_FAILURE_THRESHOLD` | 3 | Consecutive failures before breaker opens |
| `RUNNER_CIRCUIT_COOLDOWN_MS` | 600000 | Breaker cooldown before half-open probe |
| `RUNNER_SHUTDOWN_DRAIN_MS` | 30000 | Bounded graceful drain window |
| `RUNNER_GITHUB_MAX_RETRIES` | 3 | Bounded GitHub retries |
| `RUNNER_GITHUB_BACKOFF_BASE_MS` / `_MAX_MS` | 1000 / 30000 | GitHub backoff bounds |
| `RUNNER_GITHUB_MAX_RATE_WAIT_MS` | 120000 | Max rate-limit reset wait (fail closed beyond) |
| `RUNNER_WORKSPACE_GC_ENABLED` | true | Workspace GC on/off |
| `RUNNER_WORKSPACE_GC_TTL_MS` | 604800000 | Workspace TTL (7 days) |
| `RUNNER_WORKSPACE_GC_MAX_WORKSPACES` | 20 | Workspace count cap |
| `RUNNER_LOG_FILE` | ./data/logs/runner.jsonl | JSON-lines log path |
| `RUNNER_LOG_MAX_BYTES` / `RUNNER_LOG_MAX_FILES` | 10485760 / 5 | Log rotation |
| `RUNNER_LOG_STDOUT` | true | Mirror logs to stdout |
| `RUNNER_HEALTH_ENABLED` / `_HOST` / `_PORT` | true / 127.0.0.1 / 3117 | Health endpoint |
| `RUNNER_DISK_MIN_FREE_MB` | 250 | Fail-closed free-space floor |
| `RUNNER_WAL_MAX_MB` | 64 | Fail-closed WAL ceiling |

### Known Limitations

- The workflow's HTTP tools target `PR_NIGHTWATCH_BASE_URL` (default
  `http://localhost:3000`), so the Next.js server must be running for jobs to
  execute end-to-end. Rate-limit guarding applies to the runner's own GitHub
  polling; agent-internal GitHub calls use the app server's client.
- Budget-exceeded workflows are abandoned in-process; their Omega runs are
  reconciled by Task 6.2 tooling (`npm run omega:reconcile`).
- Multiple concurrent runner instances are safe (DB dedupe + per-PR leases)
  but there is no singleton leader election; instances share work, not
  leadership.
- The six-hour acceptance run is a documented procedure below; the simulated
  tests use an injected clock and do not constitute a real six-hour run.

### Proposed Real Six-Hour Test Procedure

1. Start the app server (`npm run dev`) and confirm `ALLOW_AUTONOMOUS_PUSH=false`.
2. Ensure the demo repo has at least one open PR with failing CI (or wait for
   one); do not modify the demo repository from this machine.
3. Start the runner: `RUNNER_POLL_INTERVAL_MS=120000 npm run runner` and note
   the PID.
4. For six hours, every ~15 minutes:
   `curl -s http://127.0.0.1:3117/health | jq` — verify `status: "running"`,
   `pollCount` increasing, `circuitBreaker.state: "closed"`, queue depths,
   `lastError: null`, and rate-limit state.
5. After ~3 hours, send `SIGTERM` (`kill -TERM <pid>`); verify bounded drain,
   `runner.shutdown_complete` in the log, and that pending approvals in
   `push_approvals` / `orchestration_runs` are intact. Restart the runner and
   verify startup lease recovery and that nothing was resumed or pushed.
6. After six hours, verify from the DB and logs: jobs exist only for eligible
   failing head SHAs; every job stopped at `stopped_at_approval`; no
   `push_executions`/`push_intents` rows created by the runner; no workflow
   resumed; `git log` in the demo repo unchanged (read-only checks only).
7. Record health snapshots, log excerpts, and DB counts as acceptance evidence.

