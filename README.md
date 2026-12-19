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
│       └── failure-investigator/run/route.ts   # POST /api/agents/failure-investigator/run
├── config/env.ts                           # Zod-validated environment configuration
├── db/
│   ├── client.ts                           # SQLite connection manager (WAL + FK enabled)
│   ├── schema.ts                           # DDL for pull_requests, ci_checks, workflow_runs, task_status, monitoring_*
│   └── repositories/                       # Data-access repositories per table
├── lib/
│   ├── agents/
│   │   ├── pr-monitor/                     # Deterministic PR Monitor Agent (types, agent, exports)
│   │   └── failure-investigator/           # Failure Investigator Agent (evidence, prompt, AI providers)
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

