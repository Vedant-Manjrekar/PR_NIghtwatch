import type Database from "better-sqlite3";
import type { PullRequestRecord } from "@/types/domain";

interface PullRequestRow {
  id: number;
  github_pr_id: number;
  pr_number: number;
  owner: string;
  repo: string;
  title: string;
  description: string | null;
  author: string;
  author_avatar_url: string | null;
  head_branch: string;
  base_branch: string;
  head_sha: string;
  url: string;
  state: string;
  created_at: string;
  updated_at: string;
  synced_at: string;
}

export interface UpsertPullRequestInput {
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

function mapRow(row: PullRequestRow): PullRequestRecord {
  return {
    id: row.id,
    githubPrId: row.github_pr_id,
    prNumber: row.pr_number,
    owner: row.owner,
    repo: row.repo,
    title: row.title,
    description: row.description,
    author: row.author,
    authorAvatarUrl: row.author_avatar_url,
    headBranch: row.head_branch,
    baseBranch: row.base_branch,
    headSha: row.head_sha,
    url: row.url,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncedAt: row.synced_at,
  };
}

export class PullRequestsRepository {
  constructor(private readonly db: Database.Database) {}

  findByPrNumber(prNumber: number): PullRequestRecord | null {
    const row = this.db
      .prepare("SELECT * FROM pull_requests WHERE pr_number = ?")
      .get(prNumber) as PullRequestRow | undefined;
    return row ? mapRow(row) : null;
  }

  list(options: { state?: string; limit?: number; offset?: number } = {}): PullRequestRecord[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (options.state && options.state !== "all") {
      conditions.push("state = ?");
      params.push(options.state);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const rows = this.db
      .prepare(
        `SELECT * FROM pull_requests ${whereClause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as PullRequestRow[];

    return rows.map(mapRow);
  }

  upsert(input: UpsertPullRequestInput): {
    record: PullRequestRecord;
    headShaChanged: boolean;
  } {
    const existing = this.findByPrNumber(input.prNumber);
    const headShaChanged = existing ? existing.headSha !== input.headSha : true;

    this.db
      .prepare(
        `INSERT INTO pull_requests (
          github_pr_id, pr_number, owner, repo, title, description,
          author, author_avatar_url, head_branch, base_branch, head_sha,
          url, state, created_at, updated_at, synced_at
        ) VALUES (
          @githubPrId, @prNumber, @owner, @repo, @title, @description,
          @author, @authorAvatarUrl, @headBranch, @baseBranch, @headSha,
          @url, @state, @createdAt, @updatedAt, @syncedAt
        )
        ON CONFLICT(pr_number) DO UPDATE SET
          github_pr_id = excluded.github_pr_id,
          owner = excluded.owner,
          repo = excluded.repo,
          title = excluded.title,
          description = excluded.description,
          author = excluded.author,
          author_avatar_url = excluded.author_avatar_url,
          head_branch = excluded.head_branch,
          base_branch = excluded.base_branch,
          head_sha = excluded.head_sha,
          url = excluded.url,
          state = excluded.state,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          synced_at = excluded.synced_at`
      )
      .run(input);

    const record = this.findByPrNumber(input.prNumber);
    if (!record) {
      throw new Error(`Failed to read back pull request #${input.prNumber} after upsert`);
    }

    return { record, headShaChanged };
  }

  markClosedNotInList(
    owner: string,
    repo: string,
    openPrNumbers: number[],
    syncedAt: string
  ): number {
    if (openPrNumbers.length === 0) {
      const result = this.db
        .prepare(
          `UPDATE pull_requests
           SET state = 'closed', synced_at = ?
           WHERE owner = ? AND repo = ? AND state = 'open'`
        )
        .run(syncedAt, owner, repo);
      return result.changes;
    }

    const placeholders = openPrNumbers.map(() => "?").join(", ");
    const result = this.db
      .prepare(
        `UPDATE pull_requests
         SET state = 'closed', synced_at = ?
         WHERE owner = ? AND repo = ? AND state = 'open'
           AND pr_number NOT IN (${placeholders})`
      )
      .run(syncedAt, owner, repo, ...openPrNumbers);

    return result.changes;
  }
}
