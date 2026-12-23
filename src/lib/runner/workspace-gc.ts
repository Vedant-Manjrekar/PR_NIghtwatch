import fs, { type Dirent } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { Clock } from "@/lib/recovery/clock";
import type { RunnerLogger } from "@/lib/runner/structured-logger";

const WORKSPACE_NAME_PATTERN = /^pr-(\d+)-f\d+-/;

export interface WorkspaceGcOptions {
  workspacesDir: string;
  ttlMs: number;
  maxWorkspaces: number;
  enabled: boolean;
  db: Database.Database;
  clock: Clock;
  logger?: RunnerLogger;
  /** Test seam: defaults to fs.rmSync(dir, { recursive: true, force: true }). */
  removeDir?: (dirPath: string) => void;
  /** Test seam: defaults to fs.statSync; null when the directory is missing. */
  statMtimeMs?: (dirPath: string) => number | null;
}

export interface WorkspaceGcResult {
  ran: boolean;
  candidates: string[];
  protectedWorkspaces: string[];
  deleted: string[];
  keptByCap: string[];
  errors: string[];
}

/**
 * Garbage-collects Coding Worker workspaces that are older than the TTL or
 * beyond the retained count, while never deleting a workspace that is still
 * referenced by:
 * - a pending/running runner job;
 * - an unresolved (pending) push intent;
 * - a recorded push approval (audit evidence);
 * - an active orchestration run (queued/running/waiting_approval/interrupted)
 *   for the same PR (matched via the `pr-<n>-f<idx>-...` workspace name).
 */
export class WorkspaceGarbageCollector {
  private readonly options: WorkspaceGcOptions;

  constructor(options: WorkspaceGcOptions) {
    this.options = options;
  }

  run(): WorkspaceGcResult {
    const result: WorkspaceGcResult = {
      ran: false,
      candidates: [],
      protectedWorkspaces: [],
      deleted: [],
      keptByCap: [],
      errors: [],
    };
    if (!this.options.enabled) {
      return result;
    }
    result.ran = true;

    const { workspacesDir } = this.options;
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(workspacesDir, { withFileTypes: true });
    } catch (error) {
      result.errors.push(
        `workspaces directory unreadable: ${error instanceof Error ? error.message : String(error)}`
      );
      return result;
    }

    const nowMs = this.options.clock.nowMs();
    const statMtime =
      this.options.statMtimeMs ??
      ((dirPath: string): number | null => {
        try {
          return fs.statSync(dirPath).mtimeMs;
        } catch {
          return null;
        }
      });

    interface Candidate {
      name: string;
      dirPath: string;
      mtimeMs: number;
      prNumber: number | null;
    }
    const allWorkspaces: Candidate[] = [];
    const candidates: Candidate[] = []; // TTL-eligible (older than TTL)

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const match = WORKSPACE_NAME_PATTERN.exec(entry.name);
      if (!match) {
        // Never touch directories that are not recognizable workspaces.
        continue;
      }
      const dirPath = path.join(workspacesDir, entry.name);
      const mtimeMs = statMtime(dirPath);
      if (mtimeMs === null) {
        continue;
      }
      const candidate: Candidate = {
        name: entry.name,
        dirPath,
        mtimeMs,
        prNumber: Number(match[1]),
      };
      allWorkspaces.push(candidate);
      if (nowMs - mtimeMs > this.options.ttlMs) {
        candidates.push(candidate);
      }
    }
    result.candidates = candidates.map((candidate) => candidate.name);

    const protectedNames = this.collectProtectedWorkspaceNames();
    const activeRunPrs = this.collectActiveRunPrNumbers();

    const isProtected = (candidate: Candidate): boolean =>
      protectedNames.has(candidate.name) ||
      (candidate.prNumber !== null && activeRunPrs.has(candidate.prNumber));

    const unprotected: Candidate[] = [];
    for (const candidate of allWorkspaces) {
      if (isProtected(candidate)) {
        result.protectedWorkspaces.push(candidate.name);
        continue;
      }
      unprotected.push(candidate);
    }

    const removeDir =
      this.options.removeDir ??
      ((dirPath: string) => {
        fs.rmSync(dirPath, { recursive: true, force: true });
      });
    const tryDelete = (candidate: Candidate): void => {
      try {
        removeDir(candidate.dirPath);
        result.deleted.push(candidate.name);
      } catch (error) {
        result.errors.push(
          `failed to delete workspace ${candidate.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    };

    // TTL pass: unprotected workspaces older than the TTL are collected.
    const ttlStale = new Set(
      candidates
        .filter((candidate) => !isProtected(candidate))
        .map((candidate) => candidate.name)
    );
    for (const name of ttlStale) {
      const candidate = unprotected.find((item) => item.name === name);
      if (candidate) {
        tryDelete(candidate);
      }
    }

    // Count cap pass: never retain more than maxWorkspaces workspaces. The
    // newest unprotected ones win; anything beyond the cap is collected.
    // Protected workspaces are never counted against or deleted by the cap.
    const survivors = unprotected
      .filter((candidate) => !ttlStale.has(candidate.name))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const beyondCap = survivors.slice(this.options.maxWorkspaces);
    result.keptByCap = survivors
      .slice(0, this.options.maxWorkspaces)
      .map((candidate) => candidate.name);
    for (const candidate of beyondCap) {
      tryDelete(candidate);
    }

    this.options.logger?.info("runner.workspace_gc", {
      candidates: result.candidates.length,
      protected: result.protectedWorkspaces.length,
      keptByCap: result.keptByCap.length,
      deleted: result.deleted.length,
      errors: result.errors.length,
      deletedNames: result.deleted,
      protectedNames: result.protectedWorkspaces,
    });

    return result;
  }

  private collectProtectedWorkspaceNames(): Set<string> {
    const names = new Set<string>();
    const db = this.options.db;
    const jobRows = db
      .prepare(
        `SELECT DISTINCT workspace_id AS name FROM runner_jobs
         WHERE workspace_id IS NOT NULL
           AND status IN ('pending', 'running')`
      )
      .all() as Array<{ name: string }>;
    for (const row of jobRows) {
      names.add(row.name);
    }
    const intentRows = db
      .prepare(
        `SELECT DISTINCT workspace_id AS name FROM push_intents
         WHERE status = 'pending'`
      )
      .all() as Array<{ name: string }>;
    for (const row of intentRows) {
      names.add(row.name);
    }
    const approvalRows = db
      .prepare(
        `SELECT DISTINCT workspace_id AS name FROM push_approvals
         WHERE workspace_id IS NOT NULL`
      )
      .all() as Array<{ name: string }>;
    for (const row of approvalRows) {
      names.add(row.name);
    }
    return names;
  }

  private collectActiveRunPrNumbers(): Set<number> {
    const rows = this.options.db
      .prepare(
        `SELECT DISTINCT pr_number AS pr FROM orchestration_runs
         WHERE pr_number IS NOT NULL
           AND status IN ('queued', 'running', 'waiting_approval', 'interrupted')`
      )
      .all() as Array<{ pr: number }>;
    return new Set(rows.map((row) => row.pr));
  }
}