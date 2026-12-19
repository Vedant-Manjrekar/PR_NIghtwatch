import { loadConfig, type AppConfig } from "@/config/env";
import { GitHubApiError } from "@/lib/errors";
import type {
  GitHubCheckRun,
  GitHubCheckRunsResponse,
  GitHubPullRequest,
  GitHubPullRequestFile,
  GitHubWorkflowRun,
  GitHubWorkflowRunsResponse,
} from "@/types/github";

export type FetchFn = typeof fetch;

export type LogZipDownloadResult =
  | {
      outcome: "ok";
      buffer: Buffer;
    }
  | {
      outcome: "missing" | "expired" | "error";
      statusCode: number;
      message: string;
    };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class GitHubClient {
  private readonly config: AppConfig;
  private readonly fetchImpl: FetchFn;

  constructor(config: AppConfig = loadConfig(), fetchImpl: FetchFn = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private buildHeaders(includeAuth = true, accept = "application/vnd.github+json"): HeadersInit {
    const headers: Record<string, string> = {
      Accept: accept,
      "User-Agent": "pr-nightwatch/0.1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (includeAuth && this.config.githubToken) {
      headers.Authorization = `Bearer ${this.config.githubToken}`;
    }
    return headers;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.githubRequestTimeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new GitHubApiError(
          `GitHub API request timed out after ${this.config.githubRequestTimeoutMs}ms`,
          504,
          "GITHUB_TIMEOUT"
        );
      }
      const message = error instanceof Error ? error.message : "Network error";
      throw new GitHubApiError(`GitHub API network error: ${message}`, 502, "GITHUB_NETWORK_ERROR");
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseErrorMessage(response: Response): Promise<string> {
    const rateRemaining = response.headers.get("x-ratelimit-remaining");
    const rateReset = response.headers.get("x-ratelimit-reset");
    let apiMessage = response.statusText || `HTTP ${response.status}`;

    try {
      const data = (await response.json()) as { message?: string };
      if (data?.message) {
        apiMessage = data.message;
      }
    } catch {
      // Ignore non-JSON error payloads
    }

    if (response.status === 403 && rateRemaining === "0" && rateReset) {
      const resetIso = new Date(Number(rateReset) * 1000).toISOString();
      return `${apiMessage} (rate limit resets at ${resetIso})`;
    }

    return apiMessage;
  }

  private async requestJson<T>(path: string): Promise<T> {
    const url = `${this.config.githubApiBaseUrl}${path}`;
    const response = await this.fetchWithTimeout(url, {
      method: "GET",
      headers: this.buildHeaders(true),
    });

    if (!response.ok) {
      const message = await this.parseErrorMessage(response);
      throw new GitHubApiError(
        `GitHub API error (${response.status}): ${message}`,
        response.status
      );
    }

    return (await response.json()) as T;
  }

  async fetchOpenPullRequests(): Promise<GitHubPullRequest[]> {
    const { githubOwner, githubRepo } = this.config;
    const results: GitHubPullRequest[] = [];
    const perPage = 100;

    for (let page = 1; page <= 20; page += 1) {
      const batch = await this.requestJson<GitHubPullRequest[]>(
        `/repos/${encodeURIComponent(githubOwner)}/${encodeURIComponent(
          githubRepo
        )}/pulls?state=open&sort=updated&direction=desc&per_page=${perPage}&page=${page}`
      );
      results.push(...batch);
      if (batch.length < perPage) {
        break;
      }
    }

    return results;
  }

  async fetchPullRequest(prNumber: number): Promise<GitHubPullRequest> {
    const { githubOwner, githubRepo } = this.config;
    return this.requestJson<GitHubPullRequest>(
      `/repos/${encodeURIComponent(githubOwner)}/${encodeURIComponent(
        githubRepo
      )}/pulls/${prNumber}`
    );
  }

  async fetchPullRequestFiles(prNumber: number): Promise<GitHubPullRequestFile[]> {
    const { githubOwner, githubRepo } = this.config;
    const results: GitHubPullRequestFile[] = [];
    const perPage = 100;

    for (let page = 1; page <= 30; page += 1) {
      const batch = await this.requestJson<GitHubPullRequestFile[]>(
        `/repos/${encodeURIComponent(githubOwner)}/${encodeURIComponent(
          githubRepo
        )}/pulls/${prNumber}/files?per_page=${perPage}&page=${page}`
      );
      results.push(...batch);
      if (batch.length < perPage) {
        break;
      }
    }

    return results;
  }

  async fetchCheckRunsForCommit(commitSha: string): Promise<GitHubCheckRun[]> {
    const { githubOwner, githubRepo } = this.config;
    const results: GitHubCheckRun[] = [];
    const perPage = 100;

    for (let page = 1; page <= 10; page += 1) {
      const data = await this.requestJson<GitHubCheckRunsResponse>(
        `/repos/${encodeURIComponent(githubOwner)}/${encodeURIComponent(
          githubRepo
        )}/commits/${encodeURIComponent(commitSha)}/check-runs?per_page=${perPage}&page=${page}`
      );
      results.push(...data.check_runs);
      if (results.length >= data.total_count || data.check_runs.length < perPage) {
        break;
      }
    }

    return results;
  }

  async fetchWorkflowRunsForCommit(commitSha: string): Promise<GitHubWorkflowRun[]> {
    const { githubOwner, githubRepo } = this.config;
    const results: GitHubWorkflowRun[] = [];
    const perPage = 100;

    for (let page = 1; page <= 10; page += 1) {
      const data = await this.requestJson<GitHubWorkflowRunsResponse>(
        `/repos/${encodeURIComponent(githubOwner)}/${encodeURIComponent(
          githubRepo
        )}/actions/runs?head_sha=${encodeURIComponent(commitSha)}&per_page=${perPage}&page=${page}`
      );
      results.push(...data.workflow_runs);
      if (results.length >= data.total_count || data.workflow_runs.length < perPage) {
        break;
      }
    }

    return results;
  }

  async downloadWorkflowRunLogsZip(runId: number): Promise<LogZipDownloadResult> {
    const { githubOwner, githubRepo, maxLogZipBytes } = this.config;
    const initialUrl = `${this.config.githubApiBaseUrl}/repos/${encodeURIComponent(
      githubOwner
    )}/${encodeURIComponent(githubRepo)}/actions/runs/${runId}/logs`;

    let response: Response;
    try {
      response = await this.fetchWithTimeout(initialUrl, {
        method: "GET",
        headers: this.buildHeaders(true),
        redirect: "manual",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to request workflow logs";
      return { outcome: "error", statusCode: 502, message };
    }

    // GitHub responds with 302 redirecting to a signed blob URL; avoid forwarding Authorization cross-origin.
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        return {
          outcome: "error",
          statusCode: 502,
          message: "GitHub log redirect missing Location header",
        };
      }

      const targetUrl = new URL(location, initialUrl);
      const sameOrigin = targetUrl.origin === new URL(initialUrl).origin;

      try {
        response = await this.fetchWithTimeout(targetUrl.toString(), {
          method: "GET",
          headers: sameOrigin ? this.buildHeaders(true, "*/*") : { "User-Agent": "pr-nightwatch/0.1.0" },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to download redirected log ZIP";
        return { outcome: "error", statusCode: 502, message };
      }
    }

    if (response.status === 404) {
      return {
        outcome: "missing",
        statusCode: 404,
        message: `Logs for workflow run ${runId} were not found`,
      };
    }

    if (response.status === 410) {
      return {
        outcome: "expired",
        statusCode: 410,
        message: `Logs for workflow run ${runId} have expired`,
      };
    }

    if (!response.ok) {
      const message = await this.parseErrorMessage(response);
      return {
        outcome: "error",
        statusCode: response.status,
        message: `Failed to download workflow run logs (${response.status}): ${message}`,
      };
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxLogZipBytes) {
        return {
          outcome: "error",
          statusCode: 413,
          message: `Workflow log archive (${declaredBytes} bytes) exceeds max allowed size (${maxLogZipBytes} bytes)`,
        };
      }
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength === 0) {
      return {
        outcome: "missing",
        statusCode: 204,
        message: `Workflow run ${runId} returned an empty log archive`,
      };
    }

    if (buffer.byteLength > maxLogZipBytes) {
      return {
        outcome: "error",
        statusCode: 413,
        message: `Downloaded log archive (${buffer.byteLength} bytes) exceeds max allowed size (${maxLogZipBytes} bytes)`,
      };
    }

    return { outcome: "ok", buffer };
  }
}
