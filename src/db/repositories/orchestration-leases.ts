import type Database from "better-sqlite3";

export const RECONCILIATION_LEASE_SCOPE = "orchestration_reconciliation";

export interface ReconciliationLeaseRow {
  scope: string;
  owner_id: string;
  expires_at: string;
  updated_at: string;
}

export interface ReconciliationLease {
  scope: string;
  ownerId: string;
  expiresAt: string;
  updatedAt: string;
}

export type LeaseAcquisition =
  | { acquired: true; lease: ReconciliationLease }
  | { acquired: false; current: ReconciliationLease | null };

function mapLease(row: ReconciliationLeaseRow | undefined): ReconciliationLease | null {
  if (!row) {
    return null;
  }
  return {
    scope: row.scope,
    ownerId: row.owner_id,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

/** Cross-process lease for the single active reconciliation worker. */
export class OrchestrationLeaseRepository {
  constructor(private readonly db: Database.Database) {}

  find(scope: string): ReconciliationLease | null {
    const row = this.db
      .prepare("SELECT * FROM orchestration_reconciliation_leases WHERE scope = ?")
      .get(scope) as ReconciliationLeaseRow | undefined;
    return mapLease(row);
  }

  /**
   * Atomically takes a lease only when it is absent or expired. An active
   * lease owned by another process (or this one) is never overwritten.
   */
  acquire(input: {
    scope?: string;
    ownerId: string;
    now: string;
    leaseMs: number;
  }): LeaseAcquisition {
    const scope = input.scope ?? RECONCILIATION_LEASE_SCOPE;
    const expiresAt = new Date(Date.parse(input.now) + input.leaseMs).toISOString();
    const tx = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO orchestration_reconciliation_leases
             (scope, owner_id, expires_at, updated_at)
           VALUES (@scope, @ownerId, @expiresAt, @now)
           ON CONFLICT(scope) DO UPDATE SET
             owner_id = excluded.owner_id,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at
           WHERE orchestration_reconciliation_leases.expires_at <= @now`
        )
        .run({
          scope,
          ownerId: input.ownerId,
          expiresAt,
          now: input.now,
        });
      return result.changes === 1;
    });

    if (!tx.immediate()) {
      return { acquired: false, current: this.find(scope) };
    }
    return { acquired: true, lease: this.find(scope)! };
  }

  /** Renews only a still-active lease held by this exact owner. */
  renew(input: {
    scope?: string;
    ownerId: string;
    now: string;
    leaseMs: number;
  }): boolean {
    const scope = input.scope ?? RECONCILIATION_LEASE_SCOPE;
    const expiresAt = new Date(Date.parse(input.now) + input.leaseMs).toISOString();
    const tx = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE orchestration_reconciliation_leases
           SET expires_at = @expiresAt, updated_at = @now
           WHERE scope = @scope AND owner_id = @ownerId AND expires_at > @now`
        )
        .run({
          scope,
          ownerId: input.ownerId,
          expiresAt,
          now: input.now,
        });
      return result.changes === 1;
    });
    return tx.immediate();
  }

  /** Releases only this owner's lease; never deletes another process's row. */
  release(scope: string, ownerId: string): boolean {
    const tx = this.db.transaction(() => {
      const result = this.db
        .prepare(
          "DELETE FROM orchestration_reconciliation_leases WHERE scope = ? AND owner_id = ?"
        )
        .run(scope, ownerId);
      return result.changes === 1;
    });
    return tx.immediate();
  }

  /** Operator escape hatch for an abandoned lease. Explicit action only. */
  forceRelease(scope: string): boolean {
    const tx = this.db.transaction(() => {
      const result = this.db
        .prepare("DELETE FROM orchestration_reconciliation_leases WHERE scope = ?")
        .run(scope);
      return result.changes === 1;
    });
    return tx.immediate();
  }
}
