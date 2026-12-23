export interface GitHubUser {
  login: string;
  avatar_url?: string;
  html_url?: string;
}

export interface GitHubBranchRef {
  ref: string;
  sha: string;
  label?: string;
  repo?: {
    full_name?: string;
  } | null;
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  state: string;
  title: string;
  body: string | null;
  html_url: string;
  user: GitHubUser | null;
  head: GitHubBranchRef;
  base: GitHubBranchRef;
  created_at: string;
  updated_at: string;
}

export interface GitHubCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  details_url: string | null;
  started_at: string | null;
  completed_at: string | null;
  app?: {
    name?: string;
    slug?: string;
  } | null;
}

export interface GitHubCheckRunsResponse {
  total_count: number;
  check_runs: GitHubCheckRun[];
}

export interface GitHubWorkflowRun {
  id: number;
  name: string | null;
  head_sha: string;
  head_branch: string | null;
  workflow_id: number;
  run_number: number;
  run_attempt: number;
  event: string;
  status: string | null;
  conclusion: string | null;
  html_url: string;
  logs_url: string;
  created_at: string;
  updated_at: string;
}

export interface GitHubWorkflowRunsResponse {
  total_count: number;
  workflow_runs: GitHubWorkflowRun[];
}

export interface GitHubPullRequestFile {
  sha: string | null;
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}
