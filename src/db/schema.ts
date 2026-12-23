import type Database from "better-sqlite3";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pull_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  github_pr_id INTEGER NOT NULL,
  pr_number INTEGER NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  author TEXT NOT NULL,
  author_avatar_url TEXT,
  head_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ci_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  github_check_id INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  name TEXT NOT NULL,
  app_name TEXT,
  app_slug TEXT,
  check_kind TEXT NOT NULL DEFAULT 'ci' CHECK (check_kind IN ('ci', 'sonarqube')),
  status TEXT NOT NULL,
  conclusion TEXT,
  normalized_status TEXT NOT NULL CHECK (normalized_status IN ('passing', 'failing', 'pending', 'neutral')),
  details_url TEXT,
  started_at TEXT,
  completed_at TEXT,
  synced_at TEXT NOT NULL,
  UNIQUE (pr_number, github_check_id),
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  github_run_id INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  name TEXT NOT NULL,
  workflow_id INTEGER,
  run_number INTEGER,
  run_attempt INTEGER,
  event TEXT,
  status TEXT NOT NULL,
  conclusion TEXT,
  normalized_status TEXT NOT NULL CHECK (normalized_status IN ('passing', 'failing', 'pending', 'neutral')),
  html_url TEXT NOT NULL,
  logs_url TEXT,
  logs_status TEXT NOT NULL DEFAULT 'not_fetched' CHECK (logs_status IN ('not_fetched', 'available', 'missing', 'expired', 'error')),
  logs_files_json TEXT,
  logs_total_bytes INTEGER NOT NULL DEFAULT 0,
  logs_truncated INTEGER NOT NULL DEFAULT 0,
  logs_error TEXT,
  logs_fetched_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  UNIQUE (pr_number, github_run_id),
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_status (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  task_type TEXT NOT NULL DEFAULT 'pr_analysis',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'failed', 'skipped')),
  summary TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (pr_number, task_type),
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS monitoring_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL DEFAULT 'pr-monitor',
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  total_prs INTEGER NOT NULL DEFAULT 0,
  failing INTEGER NOT NULL DEFAULT 0,
  passing INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  new_prs INTEGER NOT NULL DEFAULT 0,
  updated_prs INTEGER NOT NULL DEFAULT 0,
  report_json TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS monitoring_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  event_type TEXT NOT NULL,
  overall_status TEXT NOT NULL,
  first_seen_run_id INTEGER,
  last_seen_run_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (pr_number, head_sha, event_type),
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE,
  FOREIGN KEY (first_seen_run_id) REFERENCES monitoring_runs(id) ON DELETE SET NULL,
  FOREIGN KEY (last_seen_run_id) REFERENCES monitoring_runs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pull_requests_state ON pull_requests(state);
CREATE INDEX IF NOT EXISTS idx_pull_requests_updated_at ON pull_requests(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ci_checks_pr_sha ON ci_checks(pr_number, head_sha);
CREATE INDEX IF NOT EXISTS idx_ci_checks_status ON ci_checks(normalized_status);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_pr_sha ON workflow_runs(pr_number, head_sha);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_run_id ON workflow_runs(github_run_id);
CREATE INDEX IF NOT EXISTS idx_task_status_pr_status ON task_status(pr_number, status);
CREATE INDEX IF NOT EXISTS idx_monitoring_runs_started_at ON monitoring_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_monitoring_events_pr_sha ON monitoring_events(pr_number, head_sha);

CREATE TABLE IF NOT EXISTS investigation_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  provider TEXT NOT NULL,
  ci_status TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  suggested_fix_summary TEXT NOT NULL,
  findings_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_investigation_reports_pr_created ON investigation_reports(pr_number, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS verification_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  overall_status TEXT NOT NULL CHECK (overall_status IN ('passed', 'failed', 'inconclusive')),
  dependency_status TEXT NOT NULL,
  test_status TEXT NOT NULL,
  lint_status TEXT NOT NULL,
  fix_validation_status TEXT NOT NULL,
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_verification_reports_pr_ws ON verification_reports(pr_number, workspace_id, id DESC);

CREATE TABLE IF NOT EXISTS push_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  omega_run_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  workspace_id TEXT,
  head_branch TEXT,
  base_branch TEXT,
  head_sha TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  approved_by TEXT,
  reason TEXT,
  decided_at TEXT NOT NULL,
  UNIQUE (omega_run_id, approval_id),
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_push_approvals_pr_run ON push_approvals(pr_number, omega_run_id, id DESC);

CREATE TABLE IF NOT EXISTS push_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_number INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  omega_run_id TEXT,
  approval_record_id INTEGER,
  head_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  original_head_sha TEXT NOT NULL,
  pushed_commit_sha TEXT,
  status TEXT NOT NULL CHECK (status IN ('pushed', 'rejected', 'failed')),
  autonomous INTEGER NOT NULL DEFAULT 0,
  commit_message TEXT,
  modified_files_json TEXT NOT NULL DEFAULT '[]',
  error_message TEXT,
  intent_key TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (pr_number) REFERENCES pull_requests(pr_number) ON DELETE CASCADE,
  FOREIGN KEY (approval_record_id) REFERENCES push_approvals(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_push_executions_pr_ws ON push_executions(pr_number, workspace_id, id DESC);

CREATE TABLE IF NOT EXISTS orchestration_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  omega_run_id TEXT NOT NULL UNIQUE,
  workflow_id TEXT,
  pr_number INTEGER,
  finding_index INTEGER,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'interrupted', 'stale')),
  omega_status TEXT,
  current_stage TEXT,
  approval_id TEXT,
  approval_decision TEXT CHECK (approval_decision IN ('approved', 'rejected')),
  run_store_path TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  started_at TEXT,
  completed_at TEXT,
  last_transition_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  instance_id TEXT,
  owner_pid INTEGER,
  owner_started_at TEXT,
  heartbeat_at TEXT,
  lease_expires_at TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  result_omega_run_id TEXT,
  resumed_from_run_id TEXT,
  reconciliation_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_orchestration_runs_status_updated ON orchestration_runs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_orchestration_runs_pr_updated ON orchestration_runs(pr_number, updated_at DESC);

CREATE TABLE IF NOT EXISTS orchestration_run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  omega_run_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  stage TEXT,
  message TEXT,
  metadata_json TEXT,
  dedupe_key TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (omega_run_id) REFERENCES orchestration_runs(omega_run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_orchestration_run_events_run_id_id ON orchestration_run_events(omega_run_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_orchestration_run_events_type_created ON orchestration_run_events(event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS orchestration_reconciliation_leases (
  scope TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_key TEXT NOT NULL UNIQUE,
  omega_run_id TEXT,
  approval_id TEXT,
  approval_record_id INTEGER,
  pr_number INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  head_branch TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  original_head_sha TEXT NOT NULL,
  local_commit_sha TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'pushed', 'manual_review', 'failed', 'abandoned')),
  observed_remote_head_sha TEXT,
  commit_message TEXT,
  modified_files_json TEXT NOT NULL DEFAULT '[]',
  autonomous INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY (approval_record_id) REFERENCES push_approvals(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS runner_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL UNIQUE,
  job_type TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'exhausted', 'cancelled')),
  outcome TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  available_at TEXT NOT NULL,
  last_error TEXT,
  omega_run_id TEXT,
  workspace_id TEXT,
  claimed_by TEXT,
  claimed_at TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS nightly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_date TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  generation_source TEXT NOT NULL CHECK (generation_source IN ('runner', 'manual', 'startup')),
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nightly_reports_date ON nightly_reports(report_date DESC);
`;

function ensureColumns(
  db: Database.Database,
  table: string,
  columns: Record<string, string>
): void {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const names = new Set(existing.map((column) => column.name));
  for (const [name, definition] of Object.entries(columns)) {
    if (!names.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

export function initializeSchema(db: Database.Database): void {
  db.exec(SCHEMA_SQL);

  // Additive migrations for databases created by earlier versions. New indexes
  // are created after the columns exist so partial-index statements are safe.
  ensureColumns(db, "ci_checks", {
    app_slug: "TEXT",
    check_kind: "TEXT NOT NULL DEFAULT 'ci' CHECK (check_kind IN ('ci', 'sonarqube'))",
  });

  ensureColumns(db, "orchestration_runs", {
    instance_id: "TEXT",
    owner_pid: "INTEGER",
    owner_started_at: "TEXT",
    heartbeat_at: "TEXT",
    lease_expires_at: "TEXT",
    attempt: "INTEGER NOT NULL DEFAULT 0",
    idempotency_key: "TEXT",
    result_omega_run_id: "TEXT",
    resumed_from_run_id: "TEXT",
    reconciliation_count: "INTEGER NOT NULL DEFAULT 0",
  });

  ensureColumns(db, "orchestration_run_events", {
    dedupe_key: "TEXT",
  });

  ensureColumns(db, "push_executions", {
    intent_key: "TEXT",
  });

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_lease
      ON orchestration_runs(status, lease_expires_at);
    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_instance
      ON orchestration_runs(instance_id, status);
    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_result_run
      ON orchestration_runs(result_omega_run_id);
    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_resumed_from
      ON orchestration_runs(resumed_from_run_id);
    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_idempotency
      ON orchestration_runs(idempotency_key);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_orchestration_run_events_dedupe
      ON orchestration_run_events(omega_run_id, dedupe_key)
      WHERE dedupe_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_push_executions_intent
      ON push_executions(intent_key)
      WHERE intent_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_push_intents_status_created
      ON push_intents(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_push_intents_run
      ON push_intents(omega_run_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_runner_jobs_status_available
      ON runner_jobs(status, available_at);
    CREATE INDEX IF NOT EXISTS idx_runner_jobs_pr
      ON runner_jobs(pr_number, id DESC);
    CREATE INDEX IF NOT EXISTS idx_runner_jobs_workspace
      ON runner_jobs(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_runner_jobs_lease
      ON runner_jobs(status, lease_expires_at);
  `);
}
