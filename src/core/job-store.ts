import { randomUUID } from "node:crypto";
import { Database, database, isDatabase } from "./database.js";
import { defaultLedgerPath, resolveLedgerPath } from "./usage.js";

export type JobUnitState = "pending" | "claimed" | "done" | "failed";

export interface JobUnit<P = unknown, R = unknown, C = unknown, M = unknown> {
  seq: number;
  id: string;
  queue: string;
  state: JobUnitState;
  payload: P;
  result?: R;
  error?: string;
  cost?: C;
  claimToken?: string;
  claimOwner?: string;
  claimMeta?: M;
  createdAt: number;
  claimedAt?: number;
  expiresAt?: number;
  finishedAt?: number;
  attempts: number;
}

export interface EnqueueInput<P = unknown> {
  /** Optional stable ID for idempotent enqueue (e.g. crash-resume). Defaults to a random UUID. */
  id?: string;
  /** Logical queue/pool namespace. */
  queue: string;
  /** Opaque consumer payload stored as JSON. */
  payload: P;
}

export interface ClaimOptions<P = unknown, M = unknown> {
  /** Logical queue/pool namespace to claim from. */
  queue: string;
  /** Claim/lease TTL in milliseconds. Stale claims return to pending via `expire()`. */
  ttlMs: number;
  /** Optional opaque owner identifier (e.g. worker or process ID). */
  owner?: string;
  /** Optional opaque claim metadata (e.g. acquired machine ID for leak cleanup on expire). */
  meta?: M;
  /** Optional cap on simultaneously claimed units in `queue`. */
  maxActive?: number;
  /**
   * Optional consumer-supplied predicate evaluated in FIFO order inside the claim transaction.
   * Enables capability/routing matching without embedding policy in the store.
   */
  match?: (unit: JobUnit<P>) => boolean;
  /**
   * Optional unit ID to claim only when it is the next eligible unit in FIFO order.
   * Used by waiters that enqueued their own ticket and wait for their turn.
   */
  id?: string;
  /** Clock override in epoch milliseconds (defaults to `Date.now()`). */
  now?: number;
}

export interface RenewOptions<M = unknown> {
  claimToken: string;
  ttlMs: number;
  /** Optional updated claim metadata (e.g. attaching a machine ID after boot). */
  meta?: M;
  now?: number;
}

export interface CompleteOptions<R = unknown, C = unknown> {
  claimToken: string;
  result?: R;
  cost?: C;
  now?: number;
}

export interface FailOptions<C = unknown> {
  claimToken: string;
  error: string;
  cost?: C;
  now?: number;
}

export interface ExpireOptions {
  queue?: string;
  now?: number;
}

export interface ExpiredJobUnit<P = unknown, M = unknown> {
  cleanupId: string;
  unit: JobUnit<P, unknown, unknown, M>;
  previousClaimToken: string;
  previousClaimOwner?: string;
  previousClaimMeta?: M;
}

export interface JobCleanupRecord<M = unknown> {
  id: string;
  unitId: string;
  queue: string;
  claimToken: string;
  claimOwner?: string;
  claimMeta?: M;
  createdAt: number;
}

export interface TicketPosition {
  id: string;
  queue: string;
  state: JobUnitState;
  /** 1-based FIFO position among pending units in the queue, or `null` when not pending. */
  position: number | null;
  /** Number of pending units ahead of this unit in the same queue. */
  ahead: number;
  /** Number of currently claimed units in the same queue. */
  active: number;
  /** Total pending units in the same queue. */
  pending: number;
}

interface JobUnitRow {
  seq: number;
  id: string;
  queue: string;
  state: JobUnitState;
  payload: string;
  result: string | null;
  error: string | null;
  cost: string | null;
  claim_token: string | null;
  claim_owner: string | null;
  claim_meta: string | null;
  created_at: number;
  claimed_at: number | null;
  expires_at: number | null;
  finished_at: number | null;
  attempts: number;
}

function toUnit<P, R, C, M>(row: JobUnitRow): JobUnit<P, R, C, M> {
  return {
    seq: row.seq,
    id: row.id,
    queue: row.queue,
    state: row.state,
    payload: JSON.parse(row.payload) as P,
    ...(row.result !== null ? { result: JSON.parse(row.result) as R } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.cost !== null ? { cost: JSON.parse(row.cost) as C } : {}),
    ...(row.claim_token !== null ? { claimToken: row.claim_token } : {}),
    ...(row.claim_owner !== null ? { claimOwner: row.claim_owner } : {}),
    ...(row.claim_meta !== null ? { claimMeta: JSON.parse(row.claim_meta) as M } : {}),
    createdAt: row.created_at,
    ...(row.claimed_at !== null ? { claimedAt: row.claimed_at } : {}),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
    attempts: row.attempts,
  };
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}: expected a positive number, got ${value}.`);
  }
}

/**
 * Durable SQLite-backed FIFO job store in the existing Agenthaul ledger DB.
 *
 * Provides dumb mechanics only: enqueue, atomic claim, renew, complete, fail, expire,
 * and ticket/position lookup. Consumers compose policy (retries, routing, concurrency).
 */
export class JobStore {
  private readonly db: Database;

  constructor(dbOrPath: Database | string) {
    this.db = typeof dbOrPath === "string" ? database(dbOrPath) : dbOrPath;
  }

  /**
   * Enqueue a unit of work in FIFO order.
   * When `input.id` already exists, returns the existing unit idempotently.
   */
  enqueue<P = unknown>(input: EnqueueInput<P>, now = Date.now()): JobUnit<P> {
    if (!input.queue) throw new Error("JobStore.enqueue requires a non-empty queue name.");
    const id = input.id ?? randomUUID();
    const payloadJson = JSON.stringify(input.payload);
    return this.db.transaction(() => {
      const existing = this.db.get<JobUnitRow>("SELECT * FROM job_units WHERE id=?", id);
      if (existing) return toUnit<P, unknown, unknown, unknown>(existing);
      this.db.run(
        "INSERT INTO job_units (id, queue, state, payload, created_at) VALUES (?, ?, 'pending', ?, ?)",
        id,
        input.queue,
        payloadJson,
        now,
      );
      const inserted = this.db.get<JobUnitRow>("SELECT * FROM job_units WHERE id=?", id);
      if (!inserted) throw new Error(`Failed to read back enqueued job unit: ${id}`);
      return toUnit<P, unknown, unknown, unknown>(inserted);
    });
  }

  get<P = unknown, R = unknown, C = unknown, M = unknown>(id: string): JobUnit<P, R, C, M> | undefined {
    const row = this.db.get<JobUnitRow>("SELECT * FROM job_units WHERE id=?", id);
    return row ? toUnit<P, R, C, M>(row) : undefined;
  }

  list<P = unknown, R = unknown, C = unknown, M = unknown>(queue: string, state?: JobUnitState): JobUnit<P, R, C, M>[] {
    const rows = state
      ? this.db.all<JobUnitRow>(
          "SELECT * FROM job_units WHERE queue=? AND state=? ORDER BY seq ASC",
          queue,
          state,
        )
      : this.db.all<JobUnitRow>("SELECT * FROM job_units WHERE queue=? ORDER BY seq ASC", queue);
    return rows.map((row) => toUnit<P, R, C, M>(row));
  }

  /**
   * Atomically claim the next pending unit in FIFO order.
   * Respects `maxActive` pool cap, optional `match` predicate, and optional target `id`.
   */
  claim<P = unknown, M = unknown>(options: ClaimOptions<P, M>): JobUnit<P, unknown, unknown, M> | undefined {
    assertPositiveInt(options.ttlMs, "ttlMs");
    if (options.maxActive !== undefined) {
      assertPositiveInt(options.maxActive, "maxActive");
    }
    const now = options.now ?? Date.now();
    const expiresAt = now + options.ttlMs;
    const claimToken = randomUUID();
    const claimMeta = options.meta !== undefined ? JSON.stringify(options.meta) : null;

    return this.db.transaction(() => {
      if (options.maxActive !== undefined) {
        const activeRow = this.db.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM job_units WHERE queue=? AND state='claimed'",
          options.queue,
        );
        if ((activeRow?.count ?? 0) >= options.maxActive) return undefined;
      }

      let candidate: JobUnitRow | undefined;
      if (!options.match) {
        candidate = this.db.get<JobUnitRow>(
          "SELECT * FROM job_units WHERE queue=? AND state='pending' ORDER BY seq ASC LIMIT 1",
          options.queue,
        );
        if (!candidate) return undefined;
        if (options.id !== undefined && candidate.id !== options.id) return undefined;
      } else {
        const rows = this.db.all<JobUnitRow>(
          "SELECT * FROM job_units WHERE queue=? AND state='pending' ORDER BY seq ASC",
          options.queue,
        );
        for (const row of rows) {
          const unit = toUnit<P, unknown, unknown, M>(row);
          if (options.match(unit)) {
            candidate = row;
            break;
          }
        }
        if (!candidate) return undefined;
        if (options.id !== undefined && candidate.id !== options.id) return undefined;
      }

      this.db.run(
        `UPDATE job_units
         SET state='claimed',
             claim_token=?,
             claim_owner=?,
             claim_meta=?,
             claimed_at=?,
             expires_at=?,
             attempts=attempts + 1
         WHERE id=? AND state='pending'`,
        claimToken,
        options.owner ?? null,
        claimMeta,
        now,
        expiresAt,
        candidate.id,
      );
      const updated = this.db.get<JobUnitRow>("SELECT * FROM job_units WHERE id=?", candidate.id);
      return updated ? toUnit<P, unknown, unknown, M>(updated) : undefined;
    });
  }

  /**
   * Renew an active claim's expiry (and optionally update its claim metadata).
   * Returns `false` if the claim token no longer owns the unit.
   */
  renew<M = unknown>(id: string, options: RenewOptions<M>): boolean {
    assertPositiveInt(options.ttlMs, "ttlMs");
    const now = options.now ?? Date.now();
    const expiresAt = now + options.ttlMs;
    return this.db.transaction(() => {
      const existing = this.db.get<JobUnitRow>(
        "SELECT * FROM job_units WHERE id=? AND state='claimed' AND claim_token=?",
        id,
        options.claimToken,
      );
      if (!existing) return false;
      const metaJson = options.meta !== undefined ? JSON.stringify(options.meta) : existing.claim_meta;
      this.db.run(
        "UPDATE job_units SET expires_at=?, claim_meta=? WHERE id=? AND state='claimed' AND claim_token=?",
        expiresAt,
        metaJson,
        id,
        options.claimToken,
      );
      return true;
    });
  }

  /**
   * Mark a claimed unit as `done` (terminal), recording optional result and cost.
   * Returns `false` if the claim token no longer owns the unit.
   */
  complete<R = unknown, C = unknown>(id: string, options: CompleteOptions<R, C>): boolean {
    const now = options.now ?? Date.now();
    return this.db.transaction(() => {
      const existing = this.db.get<JobUnitRow>(
        "SELECT * FROM job_units WHERE id=? AND state='claimed' AND claim_token=?",
        id,
        options.claimToken,
      );
      if (!existing) return false;
      this.db.run(
        `UPDATE job_units
         SET state='done',
             result=?,
             cost=?,
             finished_at=?,
             claim_token=NULL,
             claim_owner=NULL,
             claim_meta=NULL,
             expires_at=NULL
         WHERE id=? AND state='claimed' AND claim_token=?`,
        options.result !== undefined ? JSON.stringify(options.result) : null,
        options.cost !== undefined ? JSON.stringify(options.cost) : null,
        now,
        id,
        options.claimToken,
      );
      return true;
    });
  }

  /**
   * Mark a claimed unit as `failed` (terminal), recording error and optional cost.
   * Returns `false` if the claim token no longer owns the unit.
   */
  fail<C = unknown>(id: string, options: FailOptions<C>): boolean {
    const now = options.now ?? Date.now();
    return this.db.transaction(() => {
      const existing = this.db.get<JobUnitRow>(
        "SELECT * FROM job_units WHERE id=? AND state='claimed' AND claim_token=?",
        id,
        options.claimToken,
      );
      if (!existing) return false;
      this.db.run(
        `UPDATE job_units
         SET state='failed',
             error=?,
             cost=?,
             finished_at=?,
             claim_token=NULL,
             claim_owner=NULL,
             claim_meta=NULL,
             expires_at=NULL
         WHERE id=? AND state='claimed' AND claim_token=?`,
        options.error,
        options.cost !== undefined ? JSON.stringify(options.cost) : null,
        now,
        id,
        options.claimToken,
      );
      return true;
    });
  }

  /**
   * Atomically cancel a `pending` unit by transitioning it to `failed`.
   * Returns `false` if the unit does not exist or is no longer `pending`.
   */
  cancelPending(id: string, error = "Cancelled.", now = Date.now()): boolean {
    return this.db.transaction(() => {
      const existing = this.db.get<JobUnitRow>(
        "SELECT * FROM job_units WHERE id=? AND state='pending'",
        id,
      );
      if (!existing) return false;
      this.db.run(
        "UPDATE job_units SET state='failed', error=?, finished_at=? WHERE id=? AND state='pending'",
        error,
        now,
        id,
      );
      return true;
    });
  }

  /**
   * List persisted expiry cleanup obligations that have not yet been acknowledged.
   */
  listCleanups<M = unknown>(queue?: string): JobCleanupRecord<M>[] {
    interface CleanupRow {
      id: string;
      unit_id: string;
      queue: string;
      claim_token: string;
      claim_owner: string | null;
      claim_meta: string | null;
      created_at: number;
    }
    const rows = queue
      ? this.db.all<CleanupRow>(
          "SELECT * FROM job_cleanups WHERE queue=? ORDER BY created_at ASC",
          queue,
        )
      : this.db.all<CleanupRow>("SELECT * FROM job_cleanups ORDER BY created_at ASC");
    return rows.map((r) => ({
      id: r.id,
      unitId: r.unit_id,
      queue: r.queue,
      claimToken: r.claim_token,
      ...(r.claim_owner !== null ? { claimOwner: r.claim_owner } : {}),
      ...(r.claim_meta !== null ? { claimMeta: JSON.parse(r.claim_meta) as M } : {}),
      createdAt: r.created_at,
    }));
  }

  /**
   * Acknowledge and delete a persisted cleanup obligation after cleanup succeeds.
   */
  ackCleanup(cleanupId: string): boolean {
    return this.db.transaction(() => {
      const existing = this.db.get<{ id: string }>("SELECT id FROM job_cleanups WHERE id=?", cleanupId);
      if (!existing) return false;
      this.db.run("DELETE FROM job_cleanups WHERE id=?", cleanupId);
      return true;
    });
  }

  /**
   * Return stale claimed units (`expires_at <= now`) back to `pending`.
   * Persists a durable cleanup record in `job_cleanups` atomically with the transition
   * so callers can reap leaked resources reliably across retries and restarts.
   */
  expire<P = unknown, M = unknown>(options: ExpireOptions = {}): ExpiredJobUnit<P, M>[] {
    const now = options.now ?? Date.now();
    return this.db.transaction(() => {
      const stale = options.queue
        ? this.db.all<JobUnitRow>(
            "SELECT * FROM job_units WHERE queue=? AND state='claimed' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY seq ASC",
            options.queue,
            now,
          )
        : this.db.all<JobUnitRow>(
            "SELECT * FROM job_units WHERE state='claimed' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY seq ASC",
            now,
          );
      if (stale.length === 0) return [];

      const expired: ExpiredJobUnit<P, M>[] = [];
      for (const row of stale) {
        const cleanupId = randomUUID();
        this.db.run(
          "INSERT INTO job_cleanups (id, unit_id, queue, claim_token, claim_owner, claim_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          cleanupId,
          row.id,
          row.queue,
          row.claim_token ?? "",
          row.claim_owner,
          row.claim_meta,
          now,
        );
        this.db.run(
          `UPDATE job_units
           SET state='pending',
               claim_token=NULL,
               claim_owner=NULL,
               claim_meta=NULL,
               claimed_at=NULL,
               expires_at=NULL
           WHERE id=? AND state='claimed'`,
          row.id,
        );
        const reset = this.db.get<JobUnitRow>("SELECT * FROM job_units WHERE id=?", row.id);
        if (!reset) continue;
        expired.push({
          cleanupId,
          unit: toUnit<P, unknown, unknown, M>(reset),
          previousClaimToken: row.claim_token ?? "",
          ...(row.claim_owner !== null ? { previousClaimOwner: row.claim_owner } : {}),
          ...(row.claim_meta !== null ? { previousClaimMeta: JSON.parse(row.claim_meta) as M } : {}),
        });
      }
      return expired;
    });
  }

  /**
   * Look up a unit's current state and 1-based FIFO position in its queue.
   */
  position(id: string): TicketPosition | undefined {
    return this.db.transaction(() => {
      const row = this.db.get<JobUnitRow>("SELECT * FROM job_units WHERE id=?", id);
      if (!row) return undefined;
      const activeRow = this.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM job_units WHERE queue=? AND state='claimed'",
        row.queue,
      );
      const pendingRow = this.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM job_units WHERE queue=? AND state='pending'",
        row.queue,
      );
      const active = activeRow?.count ?? 0;
      const pending = pendingRow?.count ?? 0;
      if (row.state !== "pending") {
        return {
          id: row.id,
          queue: row.queue,
          state: row.state,
          position: null,
          ahead: 0,
          active,
          pending,
        };
      }
      const aheadRow = this.db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM job_units WHERE queue=? AND state='pending' AND seq < ?",
        row.queue,
        row.seq,
      );
      const ahead = aheadRow?.count ?? 0;
      return {
        id: row.id,
        queue: row.queue,
        state: row.state,
        position: ahead + 1,
        ahead,
        active,
        pending,
      };
    });
  }
}

export function openJobStore(path?: string): JobStore {
  if (path !== undefined) {
    if (!isDatabase(path)) {
      throw new Error(`JobStore requires a SQLite database path (.db/.sqlite/.sqlite3), got: ${path}`);
    }
    return new JobStore(path);
  }
  const candidate = resolveLedgerPath();
  return new JobStore(candidate && isDatabase(candidate) ? candidate : defaultLedgerPath());
}
