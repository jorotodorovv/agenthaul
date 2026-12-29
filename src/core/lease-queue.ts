import { sleepAbortable, throwIfAborted } from "./abort.js";
import type { ExpiredJobUnit, JobStore, JobUnit, TicketPosition } from "./job-store.js";

const DEFAULT_LEASE_TTL_MS = 90_000;
const DEFAULT_POLL_INTERVAL_MS = 50;

export interface LeaseQueueOptions {
  /** Durable SQLite job store backing this pool queue. */
  store: JobStore;
  /** Logical pool/queue name. */
  pool: string;
  /** Maximum number of concurrent active leases in this pool. */
  capacity: number;
  /** Lease TTL in milliseconds (default: 90_000). Automatically renewed while held. */
  ttlMs?: number;
  /** Poll interval in milliseconds while waiting for a slot (default: 50). */
  pollIntervalMs?: number;
  /** Optional callback invoked when stale leases expire (e.g. to reap leaked VMs). */
  onExpired?: (expired: ExpiredJobUnit) => void | Promise<void>;
}

export interface AcquireLeaseOptions<P = unknown, M = unknown> {
  /** Opaque consumer payload (e.g. requested capabilities). */
  payload?: P;
  /** Optional opaque owner identifier. */
  owner?: string;
  /** Optional opaque metadata attached to the claim once acquired. */
  meta?: M;
  /** Optional explicit ticket ID. */
  id?: string;
  /** Optional capability/routing predicate evaluated in FIFO order. */
  match?: (unit: JobUnit<P>) => boolean;
  /** Called whenever the waiter's FIFO ticket position changes while waiting. */
  onPosition?: (pos: TicketPosition) => void;
  /** Abort signal to stop waiting. */
  signal?: AbortSignal;
}

export interface QueuedLease<P = unknown, M = unknown> {
  readonly id: string;
  readonly claimToken: string;
  readonly unit: JobUnit<P, unknown, unknown, M>;
  /** Update opaque claim metadata (e.g. attach acquired machine ID). */
  setMeta(meta: M): boolean;
  /** Release the lease and mark the ticket `done`, freeing the pool slot for the next FIFO waiter. */
  release<R = unknown, C = unknown>(options?: { result?: R; cost?: C }): boolean;
  /** Release the lease and mark the ticket `failed`, freeing the pool slot for the next FIFO waiter. */
  fail<C = unknown>(error: string, cost?: C): boolean;
  /** Stop heartbeating without releasing (lease will expire after `ttlMs`). */
  abandon(): void;
}

/**
 * Durable FIFO lease queue over a capped pool, backed by `JobStore`.
 *
 * Parallel callers enqueue tickets and are served strictly FIFO up to `capacity`,
 * with live ticket position reporting and automatic expiry of dead holders.
 */
export class LeaseQueue {
  private readonly store: JobStore;
  private readonly pool: string;
  private readonly capacity: number;
  private readonly ttlMs: number;
  private readonly pollIntervalMs: number;
  private readonly onExpired: ((expired: ExpiredJobUnit) => void | Promise<void>) | undefined;

  constructor(options: LeaseQueueOptions) {
    if (!options.pool) throw new Error("LeaseQueue requires a non-empty pool name.");
    if (!Number.isInteger(options.capacity) || options.capacity < 1) {
      throw new Error(`LeaseQueue capacity must be a positive integer, got ${options.capacity}.`);
    }
    this.store = options.store;
    this.pool = options.pool;
    this.capacity = options.capacity;
    this.ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.onExpired = options.onExpired;
  }

  /** Return current FIFO position for a ticket ID. */
  position(id: string): TicketPosition | undefined {
    return this.store.position(id);
  }

  /** Expire stale leases in this pool, retire expired lease tickets, and drain persisted cleanup obligations. */
  async expire(now?: number): Promise<ExpiredJobUnit[]> {
    const expired = this.store.expire({ queue: this.pool, ...(now !== undefined ? { now } : {}) });
    // Retire expired lease-request tickets so an abandoned holder never blocks later FIFO waiters.
    for (const entry of expired) {
      this.store.cancelPending(entry.unit.id, "Lease expired.", now);
    }
    if (this.onExpired) {
      const cleanups = this.store.listCleanups(this.pool);
      for (const cleanup of cleanups) {
        const unit = this.store.get(cleanup.unitId);
        if (!unit) {
          this.store.ackCleanup(cleanup.id);
          continue;
        }
        try {
          await this.onExpired({
            cleanupId: cleanup.id,
            unit,
            previousClaimToken: cleanup.claimToken,
            ...(cleanup.claimOwner !== undefined ? { previousClaimOwner: cleanup.claimOwner } : {}),
            ...(cleanup.claimMeta !== undefined ? { previousClaimMeta: cleanup.claimMeta } : {}),
          });
          this.store.ackCleanup(cleanup.id);
        } catch {
          // Keep cleanup obligation persisted for retry on next expire() or restart,
          // and continue delivering remaining obligations in this batch.
        }
      }
    }
    return expired;
  }

  /**
   * Enqueue a lease request and wait in FIFO order until a pool slot is available.
   */
  async acquire<P = unknown, M = unknown>(options: AcquireLeaseOptions<P, M> = {}): Promise<QueuedLease<P, M>> {
    throwIfAborted(options.signal);
    const ticket = this.store.enqueue<P>({
      ...(options.id !== undefined ? { id: options.id } : {}),
      queue: this.pool,
      payload: (options.payload ?? {}) as P,
    });

    let lastPosKey: string | undefined;
    try {
      for (;;) {
        throwIfAborted(options.signal);
        await this.expire();
        throwIfAborted(options.signal);

        const claimed = this.store.claim<P, M>({
          queue: this.pool,
          id: ticket.id,
          ttlMs: this.ttlMs,
          maxActive: this.capacity,
          ...(options.owner !== undefined ? { owner: options.owner } : {}),
          ...(options.meta !== undefined ? { meta: options.meta } : {}),
          ...(options.match !== undefined ? { match: options.match } : {}),
        });

        if (claimed && claimed.claimToken) {
          const claimToken = claimed.claimToken;
          const intervalMs = Math.max(1, Math.min(Math.floor(this.ttlMs / 3), Math.max(1, this.ttlMs - 1)));
          let stopped = false;
          const timer = setInterval(() => {
            if (stopped) return;
            if (!this.store.renew(claimed.id, { claimToken, ttlMs: this.ttlMs })) {
              stopped = true;
              clearInterval(timer);
            }
          }, intervalMs);
          timer.unref?.();

          const stop = () => {
            if (stopped) return;
            stopped = true;
            clearInterval(timer);
          };

          return {
            id: claimed.id,
            claimToken,
            unit: claimed,
            setMeta: (meta: M) => this.store.renew(claimed.id, { claimToken, ttlMs: this.ttlMs, meta }),
            release: <R = unknown, C = unknown>(rel?: { result?: R; cost?: C }) => {
              stop();
              return this.store.complete<R, C>(claimed.id, {
                claimToken,
                ...(rel?.result !== undefined ? { result: rel.result } : {}),
                ...(rel?.cost !== undefined ? { cost: rel.cost } : {}),
              });
            },
            fail: <C = unknown>(error: string, cost?: C) => {
              stop();
              return this.store.fail<C>(claimed.id, {
                claimToken,
                error,
                ...(cost !== undefined ? { cost } : {}),
              });
            },
            abandon: () => {
              stop();
            },
          };
        }

        if (options.onPosition) {
          const pos = this.store.position(ticket.id);
          if (pos) {
            const key = `${pos.state}:${pos.position}:${pos.active}:${pos.pending}`;
            if (key !== lastPosKey) {
              lastPosKey = key;
              options.onPosition(pos);
            }
          }
        }

        await sleepAbortable(this.pollIntervalMs, options.signal);
      }
    } catch (err) {
      this.store.cancelPending(ticket.id, "Cancelled while waiting.");
      throw err;
    }
  }
}
