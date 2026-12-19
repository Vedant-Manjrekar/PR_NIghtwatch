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
`;

export function initializeSchema(db: Database.Database): void {
  db.exec(SCHEMA_SQL);
}
