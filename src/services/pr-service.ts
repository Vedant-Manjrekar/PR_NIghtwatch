import type Database from "better-sqlite3";
import { CiChecksRepository } from "@/db/repositories/ci-checks";
import { PullRequestsRepository } from "@/db/repositories/pull-requests";
import { TaskStatusRepository } from "@/db/repositories/task-status";
import { WorkflowRunsRepository } from "@/db/repositories/workflow-runs";
import { summarizeCiChecks } from "@/lib/ci-status";
import { NotFoundError } from "@/lib/errors";
import type {
  CiCheckRecord,
  CiSummary,
  NormalizedCiStatus,
  PullRequestDetail,
  PullRequestListItem,
  TaskProcessingStatus,
  TaskStatusRecord,
  WorkflowRunRecord,
} from "@/types/domain";

export interface ListPullRequestsFilter {
  state?: string;
  ciStatus?: NormalizedCiStatus | "none";
  taskStatus?: TaskProcessingStatus;
  limit?: number;
  offset?: number;
}

export interface PrChecksResult {
  prNumber: number;
  headSha: string;
  ciSummary: CiSummary;
  ciChecks: CiCheckRecord[];
  workflowRuns: WorkflowRunRecord[];
}

export class PullRequestService {
  private readonly prsRepo: PullRequestsRepository;
  private readonly checksRepo: CiChecksRepository;
  private readonly workflowRunsRepo: WorkflowRunsRepository;
  private readonly taskStatusRepo: TaskStatusRepository;

  constructor(db: Database.Database) {
    this.prsRepo = new PullRequestsRepository(db);
    this.checksRepo = new CiChecksRepository(db);
    this.workflowRunsRepo = new WorkflowRunsRepository(db);
    this.taskStatusRepo = new TaskStatusRepository(db);
  }

  listPullRequests(filter: ListPullRequestsFilter = {}): PullRequestListItem[] {
    const needsPostFilter = Boolean(filter.ciStatus || filter.taskStatus);
    const rawPrs = this.prsRepo.list({
      state: filter.state ?? "open",
      limit: needsPostFilter ? 500 : filter.limit ?? 50,
      offset: needsPostFilter ? 0 : filter.offset ?? 0,
    });

    if (rawPrs.length === 0) {
      return [];
    }

    const prNumbers = rawPrs.map((pr) => pr.prNumber);
    const headShasByPr = new Map(rawPrs.map((pr) => [pr.prNumber, pr.headSha]));

    const allChecks = this.checksRepo.findAllForPrNumbers(prNumbers);
    const checksByPr = new Map<number, CiCheckRecord[]>();
    for (const check of allChecks) {
      if (headShasByPr.get(check.prNumber) !== check.headSha) {
        continue;
      }
      const list = checksByPr.get(check.prNumber) ?? [];
      list.push(check);
      checksByPr.set(check.prNumber, list);
    }

    const runCountsByPr = this.workflowRunsRepo.countByPrNumbers(prNumbers, headShasByPr);
    const taskStatusesByPr = this.taskStatusRepo.findLatestByPrNumbers(prNumbers);

    let items: PullRequestListItem[] = rawPrs.map((pr) => {
      const checks = checksByPr.get(pr.prNumber) ?? [];
      return {
        ...pr,
        ciSummary: summarizeCiChecks(checks),
        workflowRunsCount: runCountsByPr.get(pr.prNumber) ?? 0,
        taskStatus: taskStatusesByPr.get(pr.prNumber) ?? null,
      };
    });

    if (filter.ciStatus) {
      items = items.filter((item) => item.ciSummary.overallStatus === filter.ciStatus);
    }
    if (filter.taskStatus) {
      items = items.filter((item) => item.taskStatus?.status === filter.taskStatus);
    }

    if (needsPostFilter) {
      const offset = filter.offset ?? 0;
      const limit = filter.limit ?? 50;
      return items.slice(offset, offset + limit);
    }

    return items;
  }

  getPullRequestDetail(prNumber: number): PullRequestDetail {
    const pr = this.prsRepo.findByPrNumber(prNumber);
    if (!pr) {
      throw new NotFoundError(`Pull request #${prNumber} not found`);
    }

    const ciChecks = this.checksRepo.findByPrNumber(prNumber, pr.headSha);
    const workflowRuns = this.workflowRunsRepo.findByPrNumber(prNumber, pr.headSha);
    const taskStatuses = this.taskStatusRepo.findByPrNumber(prNumber);

    return {
      ...pr,
      ciSummary: summarizeCiChecks(ciChecks),
      ciChecks,
      workflowRuns,
      taskStatuses,
    };
  }

  getChecksForPullRequest(prNumber: number): PrChecksResult {
    const pr = this.prsRepo.findByPrNumber(prNumber);
    if (!pr) {
      throw new NotFoundError(`Pull request #${prNumber} not found`);
    }

    const ciChecks = this.checksRepo.findByPrNumber(prNumber, pr.headSha);
    const workflowRuns = this.workflowRunsRepo.findByPrNumber(prNumber, pr.headSha);

    return {
      prNumber,
      headSha: pr.headSha,
      ciSummary: summarizeCiChecks(ciChecks),
      ciChecks,
      workflowRuns,
    };
  }

  getTaskStatuses(prNumber: number): TaskStatusRecord[] {
    const pr = this.prsRepo.findByPrNumber(prNumber);
    if (!pr) {
      throw new NotFoundError(`Pull request #${prNumber} not found`);
    }
    return this.taskStatusRepo.findByPrNumber(prNumber);
  }

  updateTaskStatus(input: {
    prNumber: number;
    taskType: string;
    status: TaskProcessingStatus;
    summary?: string | null;
    errorMessage?: string | null;
  }): TaskStatusRecord {
    const pr = this.prsRepo.findByPrNumber(input.prNumber);
    if (!pr) {
      throw new NotFoundError(`Pull request #${input.prNumber} not found`);
    }

    return this.taskStatusRepo.upsertStatus({
      prNumber: input.prNumber,
      taskType: input.taskType,
      status: input.status,
      summary: input.summary,
      errorMessage: input.errorMessage,
    });
  }
}
