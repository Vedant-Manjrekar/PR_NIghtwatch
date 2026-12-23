import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { Clock } from "@/lib/recovery/clock";
import type { RunnerLogger } from "@/lib/runner/structured-logger";
import type { DiskGuardSnapshot } from "@/lib/runner/types";

export interface DiskGuardOptions {
  dbPath: string;
  workspacesDir: string;
  minFreeBytes: number;
  walMaxBytes: number;
  /** Optional handle used to run `PRAGMA wal_checkpoint(TRUNCATE)`. */
  db?: Database.Database;
  clock: Clock;
  logger?: RunnerLogger;
  /** Test seam: defaults to fs.promises.statfs free bytes for a directory. */
  statFreeBytes?: (dirPath: string) => Promise<number>;
  /** Test seam: defaults to the size of `<dbPath>-wal` (0 when absent). */
  walSizeBytes?: (dbPath: string) => number;
  /** Test seam: defaults to `PRAGMA wal_checkpoint(TRUNCATE)` on the db handle. */
  checkpoint?: (db: Database.Database) => void;
}

async function defaultStatFreeBytes(dirPath: string): Promise<number> {
  const stats = await fs.promises.statfs(dirPath);
  return Number(stats.bsize) * Number(stats.bavail);
}

function defaultWalSizeBytes(dbPath: string): number {
  const walPath = `${dbPath}-wal`;
  try {
    return fs.statSync(walPath).size;
  } catch {
    return 0;
  }
}

function defaultCheckpoint(db: Database.Database): void {
  db.pragma("wal_checkpoint(TRUNCATE)");
}

/**
 * Fail-closed disk/WAL safety gate. When free space or WAL size breaches the
 * configured limits the supervised runner refuses to enqueue or execute new
 * work until the condition clears.
 */
export class DiskGuard {
  private readonly options: DiskGuardOptions;
  private last: DiskGuardSnapshot | null = null;

  constructor(options: DiskGuardOptions) {
    this.options = options;
  }

  lastSnapshot(): DiskGuardSnapshot | null {
    return this.last;
  }

  async check(): Promise<DiskGuardSnapshot> {
    const {
      dbPath,
      workspacesDir,
      minFreeBytes,
      walMaxBytes,
      clock,
      statFreeBytes = defaultStatFreeBytes,
      walSizeBytes = defaultWalSizeBytes,
      checkpoint = defaultCheckpoint,
    } = this.options;

    const reasons: string[] = [];
    let freeBytes: number | null = null;
    let walBytes: number | null = null;
    let walCheckpointAttempted = false;

    const dirs: string[] = [];
    for (const candidate of [workspacesDir, path.dirname(dbPath)]) {
      if (candidate && !dirs.includes(candidate)) {
        dirs.push(candidate);
      }
    }

    if (dirs.length === 0) {
      reasons.push("no_directories_to_check");
    } else {
      const freeValues: number[] = [];
      for (const dir of dirs) {
        try {
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          freeValues.push(await statFreeBytes(dir));
        } catch (error) {
          reasons.push(
            `free_space_check_failed(${dir}): ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      if (freeValues.length > 0) {
        freeBytes = Math.min(...freeValues);
        if (freeBytes < minFreeBytes) {
          reasons.push(
            `insufficient_disk_space: ${freeBytes} bytes free, minimum ${minFreeBytes}`
          );
        }
      }
    }

    const isMemoryDb = dbPath === ":memory:";
    if (!isMemoryDb) {
      try {
        if (this.options.db) {
          walCheckpointAttempted = true;
          checkpoint(this.options.db);
        }
        walBytes = walSizeBytes(dbPath);
        if (walBytes > walMaxBytes) {
          reasons.push(
            `wal_too_large: ${walBytes} bytes, maximum ${walMaxBytes}`
          );
        }
      } catch (error) {
        reasons.push(
          `wal_check_failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    const snapshot: DiskGuardSnapshot = {
      ok: reasons.length === 0,
      checkedAt: clock.now(),
      freeBytes,
      minFreeBytes,
      walBytes,
      walMaxBytes,
      walCheckpointAttempted,
      reasons,
    };
    this.last = snapshot;

    if (!snapshot.ok) {
      this.options.logger?.warn("runner.disk_guard_blocked", {
        freeBytes,
        minFreeBytes,
        walBytes,
        walMaxBytes,
        reasons,
      });
    }

    return snapshot;
  }
}