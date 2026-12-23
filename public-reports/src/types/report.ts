export type ReportGenerationSource = "runner" | "manual" | "startup";

export interface PushedFixItem {
  prNumber: number;
  prTitle: string | null;
  workspaceId: string;
  omegaRunId: string | null;
  originalHeadSha: string;
  pushedCommitSha: string | null;
  autonomous: boolean;
  approval: {
    decision: string;
    approvedBy: string | null;
    decidedAt: string;
  } | null;
  pushedAt: string;
}

export interface FailedVerificationItem {
  prNumber: number;
  prTitle: string | null;
  workspaceId: string;
  overallStatus: string;
  dependencyStatus: string;
  testStatus: string;
  lintStatus: string;
  fixValidationStatus: string;
  createdAt: string;
}

export interface DecisionItem {
  approvalRecordId: number;
  omegaRunId: string;
  prNumber: number;
  prTitle: string | null;
  decision: "approved" | "rejected";
  approvedBy: string | null;
  reason: string | null;
  decidedAt: string;
  headSha: string | null;
  runStatus: string | null;
  verificationOverallStatus: string | null;
  pushOutcome: {
    status: "pushed" | "rejected" | "failed";
    pushedCommitSha: string | null;
    errorMessage: string | null;
    autonomous: boolean;
    createdAt: string;
  } | null;
}

export interface PendingApprovalItem {
  omegaRunId: string;
  prNumber: number | null;
  prTitle: string | null;
  waitingSince: string | null;
  verificationOverallStatus: string | null;
}

export interface FailedWorkflowItem {
  omegaRunId: string;
  prNumber: number | null;
  prTitle: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  settledAt: string;
}

export interface QualityGateCheck {
  prNumber: number;
  name: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  observedAt: string;
  detailsUrl: string | null;
}

export interface QualityGateSummary {
  totalChecks: number;
  passed: number;
  failed: number;
  pending: number;
  other: number;
  checks: QualityGateCheck[];
}

export interface SanitizedNightlyReport {
  id: number;
  reportDate: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  generationSource: ReportGenerationSource;
  exportedAt: string;
  repository: { owner: string; repo: string };
  summary: {
    version: number;
    repository: { owner: string; repo: string };
    activity: {
      prsTracked: number;
      prsWithMonitoringActivity: number;
      newPrsDetected: number;
      newFailuresDetected: number;
      prsInvestigated: number;
      fixesProposed: number;
    };
    repairOutcomes: {
      fixesVerified: number;
      fixesFailedVerification: number;
      fixesInconclusive: number;
      approvalsRequested: number;
      fixesAwaitingApproval: number;
      fixesPushed: number;
      pushesRejected: number;
      pushesFailed: number;
      failedWorkflows: number;
      interruptedWorkflows: number;
    };
    humanIntervention: {
      approvalsRequested: number;
      approvalsGranted: number;
      approvalsRejected: number;
      waitingForHumanDecision: number;
      decisions: DecisionItem[];
      pendingNow: PendingApprovalItem[];
    };
    reliability: {
      runnerJobsCreated: number;
      runnerJobsSucceeded: number;
      runnerJobsFailed: number;
      runnerJobsExhausted: number;
      runnerJobRetries: number;
      runnerAvailability: null;
      recoveryEvents: {
        workflowInterrupted: number;
        markedStale: number;
        workflowResumed: number;
      };
      monitoringRunFailures: number;
      lastSystemError: { message: string; at: string; source: string } | null;
    };
    highlights: {
      pushedFixes: PushedFixItem[];
      failedVerifications: FailedVerificationItem[];
      failedWorkflows: FailedWorkflowItem[];
    };
  };
  qualityGate: QualityGateSummary;
}

export interface PublicReportIndexEntry {
  id: number;
  reportDate: string;
  timezone: string;
  periodStart: string;
  periodEnd: string;
  generatedAt: string;
  generationSource: ReportGenerationSource;
  repository: { owner: string; repo: string };
  metrics: {
    prsMonitored: number;
    issuesDetected: number;
    fixesAttempted: number;
    fixesVerified: number;
    fixesPushed: number;
    pendingApprovals: number;
    workflowFailures: number;
    interruptedWorkflows: number;
    qualityGatePassed: number;
    qualityGateFailed: number;
    qualityGateTotal: number;
  };
}

export interface PublicReportsIndex {
  exportedAt: string;
  latestReportDate: string | null;
  latestReportId: number | null;
  reports: PublicReportIndexEntry[];
}
