export type NormalizedCiStatus = "passing" | "failing" | "pending" | "neutral";

export type LogsFetchStatus =
  | "not_fetched"
  | "available"
  | "missing"
  | "expired"
  | "error";

export type TaskProcessingStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "skipped";

export interface PullRequestRecord {
  id: number;
  githubPrId: number;
  prNumber: number;
  owner: string;
  repo: string;
  title: string;
  description: string | null;
  author: string;
  authorAvatarUrl: string | null;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  url: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  syncedAt: string;
}

export interface CiCheckRecord {
  id: number;
  prNumber: number;
  githubCheckId: number;
  headSha: string;
  name: string;
  appName: string | null;
  status: string;
  conclusion: string | null;
  normalizedStatus: NormalizedCiStatus;
  detailsUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
  syncedAt: string;
}

export interface CiSummary {
  overallStatus: NormalizedCiStatus | "none";
  total: number;
  passing: number;
  failing: number;
  pending: number;
  neutral: number;
}

export interface ExtractedLogFile {
  path: string;
  originalBytes: number;
  storedBytes: number;
  truncated: boolean;
  content: string;
}

export interface WorkflowRunRecord {
  id: number;
  prNumber: number;
  githubRunId: number;
  headSha: string;
  name: string;
  workflowId: number | null;
  runNumber: number | null;
  runAttempt: number | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  normalizedStatus: NormalizedCiStatus;
  htmlUrl: string;
  logsUrl: string | null;
  logsStatus: LogsFetchStatus;
  logsFiles: ExtractedLogFile[];
  logsTotalBytes: number;
  logsTruncated: boolean;
  logsError: string | null;
  logsFetchedAt: string | null;
  createdAt: string;
  updatedAt: string;
  syncedAt: string;
}

export interface TaskStatusRecord {
  id: number;
  prNumber: number;
  taskType: string;
  status: TaskProcessingStatus;
  summary: string | null;
  errorMessage: string | null;
  attempts: number;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestListItem extends PullRequestRecord {
  ciSummary: CiSummary;
  workflowRunsCount: number;
  taskStatus: TaskStatusRecord | null;
}

export interface PullRequestDetail extends PullRequestRecord {
  ciSummary: CiSummary;
  ciChecks: CiCheckRecord[];
  workflowRuns: WorkflowRunRecord[];
  taskStatuses: TaskStatusRecord[];
}
