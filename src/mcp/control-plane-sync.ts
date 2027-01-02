import { createHash } from "node:crypto";
import type { Database } from "../core/database.js";
import {
  ControlPlaneClient,
  type ControlPlaneIngestBatch,
  type ControlPlaneLogChunkPayload,
  type ControlPlaneRunPayload,
  type ControlPlaneStepPayload,
  type HostControlPlaneConfig,
} from "../core/control-plane.js";
import { errorMessage } from "../core/json.js";
import { log, packageVersion } from "../core/log.js";
import { scanContent } from "../core/secrets.js";
import { ActiveSessionSchema, UsageRecordSchema, type ActiveSession, type UsageRecord } from "../core/usage.js";

const DEFAULT_SYNC_INTERVAL_MS = 10_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_LOG_CHUNK_CHARS = 24_000;
const MAX_BATCH_BYTES = 220_000;
const MAX_RUNS_PER_TICK = 40;
const MAX_LOGS_PER_TICK = 60;
const MAX_USAGE_PER_TICK = 100;

function redactForEgress(text: string): string {
  const scrubbed = text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(
      /\b((?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    );
  return scanContent("control-plane-egress", scrubbed).length > 0 ? "[redacted]" : scrubbed;
}

function redactDetails(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]";
  if (typeof value === "string") return redactForEgress(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactDetails(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
      out[k] = /secret|password|token|key|credential|auth/i.test(k) ? "[redacted]" : redactDetails(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface SyncTickSummary {
  ok: boolean;
  batchesSent: number;
  runsSent: number;
  stepsSent: number;
  logsSent: number;
  usageSent: number;
  activeSessionsSent: number;
  snapshotHealthSent: number;
  reusablePhonesSent: number;
  leasesSent: number;
  pendingReapHooks: number;
  error?: string;
}

export interface ControlPlaneSyncOptions {
  db: Database;
  config: HostControlPlaneConfig;
  scope?: string;
  projects?: () => string[];
  maxPhones?: number;
  mode?: "laptop" | "vm" | "ci" | "other";
  label?: string;
  workspaceName?: string;
  intervalMs?: number;
  onReapHook?: () => Promise<void>;
  fetchFn?: typeof fetch;
}

export class ControlPlaneSyncer {
  private readonly client: ControlPlaneClient;
  private readonly intervalMs: number;
  private readonly watermarkPrefix: string;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<SyncTickSummary> | undefined;
  private stopped = false;
  private degraded = false;
  private consecutiveFailures = 0;

  constructor(private readonly options: ControlPlaneSyncOptions) {
    this.client = new ControlPlaneClient(options.config.url, options.config.token, {
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });
    this.intervalMs = Math.max(1_000, options.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS);
    this.watermarkPrefix = createHash("sha256")
      .update(`${options.config.url.origin}\0${options.config.hostId}`)
      .digest("hex")
      .slice(0, 16);
    this.ensureWatermarkTable();
  }

  private ensureWatermarkTable(): void {
    this.options.db.exec(
      `CREATE TABLE IF NOT EXISTS control_plane_sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    );
  }

  private hasTable(name: string): boolean {
    return Boolean(this.options.db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", name));
  }

  private getWatermark(name: string): string | undefined {
    return this.options.db.get<{ value: string }>(
      "SELECT value FROM control_plane_sync_state WHERE key=?",
      `${this.watermarkPrefix}:${name}`,
    )?.value;
  }

  private setWatermark(name: string, value: string): void {
    this.options.db.run(
      "INSERT OR REPLACE INTO control_plane_sync_state(key, value) VALUES(?, ?)",
      `${this.watermarkPrefix}:${name}`,
      value,
    );
  }

  private collectRunBatch(): {
    runs: ControlPlaneRunPayload[];
    steps: ControlPlaneStepPayload[];
    runDigests: Map<string, string>;
  } {
    const runs: ControlPlaneRunPayload[] = [];
    const steps: ControlPlaneStepPayload[] = [];
    const runDigests = new Map<string, string>();
    if (!this.hasTable("runs")) return { runs, steps, runDigests };

    const scope = this.options.scope;
    const rows = scope
      ? this.options.db.all<{
          id: string;
          scope: string;
          root: string | null;
          started: number;
          ended: number | null;
          status: string;
          tool: string;
          provider: string | null;
          pid: number | null;
          metadata: string;
        }>("SELECT * FROM runs WHERE scope=? ORDER BY started DESC LIMIT ?", scope, MAX_RUNS_PER_TICK * 3)
      : this.options.db.all<{
          id: string;
          scope: string;
          root: string | null;
          started: number;
          ended: number | null;
          status: string;
          tool: string;
          provider: string | null;
          pid: number | null;
          metadata: string;
        }>("SELECT * FROM runs ORDER BY started DESC LIMIT ?", MAX_RUNS_PER_TICK * 3);

    let sentMap: Record<string, string> = {};
    try {
      const raw = this.getWatermark("run_digests");
      if (raw) sentMap = JSON.parse(raw) as Record<string, string>;
    } catch {
      sentMap = {};
    }

    for (const row of rows) {
      if (runs.length >= MAX_RUNS_PER_TICK) break;
      const stepRows = this.hasTable("steps")
        ? this.options.db.all<{ rowid: number; at: number; name: string; duration: number | null; status: string | null }>(
            "SELECT rowid, at, name, duration, status FROM steps WHERE run=? ORDER BY at ASC",
            row.id,
          )
        : [];
      const digest = createHash("sha256")
        .update(`${row.status}|${row.ended ?? ""}|${row.provider ?? ""}|${row.metadata}|${stepRows.length}`)
        .digest("hex")
        .slice(0, 16);
      runDigests.set(row.id, digest);
      if (sentMap[row.id] === digest) continue;

      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(row.metadata) as Record<string, unknown>;
      } catch {
        meta = {};
      }
      const root = redactForEgress(String(meta.root ?? row.root ?? ""));
      const project = redactForEgress(String(meta.project ?? root));
      runs.push({
        id: row.id,
        scope: row.scope,
        root,
        project,
        ...(typeof meta.branch === "string" ? { branch: redactForEgress(meta.branch) } : {}),
        ...(typeof meta.sha === "string" ? { sha: meta.sha } : {}),
        tool: row.tool,
        ...(row.pid !== null ? { pid: row.pid } : {}),
        cancellable: false,
        started: row.started,
        ...(row.ended !== null ? { ended: row.ended } : {}),
        status: row.status,
        ...(row.provider ? { provider: row.provider } : {}),
        ...(typeof meta.machine === "string" ? { machine: meta.machine } : {}),
        ...(typeof meta.owned === "boolean" ? { owned: meta.owned } : {}),
        ...(typeof meta.files === "number" ? { files: meta.files } : {}),
        ...(typeof meta.bytes === "number" ? { bytes: meta.bytes } : {}),
        ...(meta.details && typeof meta.details === "object"
          ? { details: redactDetails(meta.details) as Record<string, unknown> }
          : {}),
      });
      for (const s of stepRows) {
        steps.push({
          runId: row.id,
          seqKey: `step-${s.rowid}`,
          at: s.at,
          name: redactForEgress(s.name).slice(0, 200),
          ...(s.duration !== null ? { durationMs: s.duration } : {}),
          ...(s.status !== null ? { status: s.status } : {}),
        });
      }
    }

    return { runs, steps, runDigests };
  }

  private collectLogBatch(): { logs: ControlPlaneLogChunkPayload[]; nextLogId: number } {
    const lastId = Number(this.getWatermark("last_log_id") ?? "0");
    if (!this.hasTable("logs")) return { logs: [], nextLogId: lastId };

    const scope = this.options.scope;
    const rows = scope
      ? this.options.db.all<{ id: number; run: string; stream: string | null; step: string | null; offset: number; text: string }>(
          `SELECT logs.id, logs.run, logs.stream, logs.step, logs.offset, logs.text
           FROM logs JOIN runs ON runs.id=logs.run
           WHERE runs.scope=? AND logs.id>? ORDER BY logs.id ASC LIMIT ?`,
          scope,
          lastId,
          MAX_LOGS_PER_TICK,
        )
      : this.options.db.all<{ id: number; run: string; stream: string | null; step: string | null; offset: number; text: string }>(
          "SELECT id, run, stream, step, offset, text FROM logs WHERE id>? ORDER BY id ASC LIMIT ?",
          lastId,
          MAX_LOGS_PER_TICK,
        );

    const logs: ControlPlaneLogChunkPayload[] = [];
    let totalBytes = 0;
    let nextLogId = lastId;
    for (const row of rows) {
      const cleanText = redactForEgress(row.text);
      const pieceCount = Math.max(1, Math.ceil(cleanText.length / MAX_LOG_CHUNK_CHARS));
      let rowOffset = row.offset;
      const chunksForRow: ControlPlaneLogChunkPayload[] = [];
      let rowBytes = 0;
      for (let i = 0; i < pieceCount; i++) {
        const piece = cleanText.slice(i * MAX_LOG_CHUNK_CHARS, (i + 1) * MAX_LOG_CHUNK_CHARS);
        const bytes = Buffer.byteLength(piece);
        chunksForRow.push({
          runId: row.run,
          chunkId: pieceCount === 1 ? `log-${row.id}` : `log-${row.id}-p${i}`,
          stream: row.stream ?? "stdout",
          step: redactForEgress(row.step ?? ""),
          offset: rowOffset,
          text: piece,
        });
        rowOffset += bytes;
        rowBytes += bytes;
      }
      if (logs.length > 0 && totalBytes + rowBytes > MAX_BATCH_BYTES) break;
      logs.push(...chunksForRow);
      totalBytes += rowBytes;
      nextLogId = row.id;
    }

    return { logs, nextLogId };
  }

  private collectUsageBatch(): { usage: UsageRecord[]; nextUsageRowId: number } {
    const lastRowId = Number(this.getWatermark("last_usage_rowid") ?? "0");
    if (!this.hasTable("usage")) return { usage: [], nextUsageRowId: lastRowId };

    const rows = this.options.db.all<{ rowid: number; record: string }>(
      "SELECT rowid, record FROM usage WHERE rowid>? ORDER BY rowid ASC LIMIT ?",
      lastRowId,
      MAX_USAGE_PER_TICK,
    );
    const usage: UsageRecord[] = [];
    let nextUsageRowId = lastRowId;
    for (const row of rows) {
      nextUsageRowId = row.rowid;
      try {
        const parsed = UsageRecordSchema.safeParse(JSON.parse(row.record));
        if (parsed.success) usage.push(parsed.data);
      } catch {
        // skip malformed
      }
    }
    return { usage, nextUsageRowId };
  }

  private collectSnapshots(): {
    activeSessions: ActiveSession[];
    snapshotHealth: NonNullable<ControlPlaneIngestBatch["snapshotHealth"]>;
    reusablePhones: NonNullable<ControlPlaneIngestBatch["reusablePhones"]>;
    leases: NonNullable<ControlPlaneIngestBatch["leases"]>;
    stateDigest: string;
  } {
    const activeSessions: ActiveSession[] = [];
    if (this.hasTable("active_sessions")) {
      for (const row of this.options.db.all<{ record: string }>("SELECT record FROM active_sessions")) {
        try {
          const parsed = ActiveSessionSchema.safeParse(JSON.parse(row.record));
          if (parsed.success) activeSessions.push(parsed.data);
        } catch {
          // skip
        }
      }
    }

    const snapshotHealth: NonNullable<ControlPlaneIngestBatch["snapshotHealth"]> = [];
    if (this.hasTable("phone_snapshot_health")) {
      for (const row of this.options.db.all<{ record: string }>("SELECT record FROM phone_snapshot_health")) {
        try {
          const p = JSON.parse(row.record) as Record<string, unknown>;
          if (typeof p.provider === "string" && typeof p.snapshot === "string") {
            snapshotHealth.push({
              provider: p.provider,
              snapshot: p.snapshot,
              snapshotId: typeof p.snapshotId === "string" ? p.snapshotId : "",
              consecutiveFailures: typeof p.consecutiveFailures === "number" ? p.consecutiveFailures : 0,
              rebuildAttempts: typeof p.rebuildAttempts === "number" ? p.rebuildAttempts : 0,
              ...(typeof p.lastSuccessAt === "string" ? { lastSuccessAt: p.lastSuccessAt } : {}),
              ...(typeof p.lastFailureAt === "string" ? { lastFailureAt: p.lastFailureAt } : {}),
              ...(typeof p.lastError === "string" ? { lastError: redactForEgress(p.lastError) } : {}),
            });
          }
        } catch {
          // skip
        }
      }
    }

    const reusablePhones: NonNullable<ControlPlaneIngestBatch["reusablePhones"]> = [];
    if (this.hasTable("reusable_phones")) {
      for (const row of this.options.db.all<{ record: string }>("SELECT record FROM reusable_phones")) {
        try {
          const p = JSON.parse(row.record) as Record<string, unknown>;
          if (typeof p.machineId === "string" && typeof p.provider === "string") {
            reusablePhones.push({
              machineId: p.machineId,
              provider: p.provider,
              scope: typeof p.scope === "string" ? p.scope : "",
              status: typeof p.status === "string" ? p.status : "unknown",
              reuseCount: typeof p.reuseCount === "number" ? p.reuseCount : 0,
              maxReuses: typeof p.maxReuses === "number" ? p.maxReuses : 0,
              ...(typeof p.expiresAt === "string" ? { expiresAt: p.expiresAt } : {}),
            });
          }
        } catch {
          // skip
        }
      }
    }

    const leases: NonNullable<ControlPlaneIngestBatch["leases"]> = [];
    if (this.hasTable("leases")) {
      for (const row of this.options.db.all<{ run: string; state: string; ahead: number | null; updated: number }>(
        "SELECT run, state, ahead, updated FROM leases WHERE state != 'released'",
      )) {
        leases.push(row);
      }
    }

    const stateDigest = createHash("sha256")
      .update(JSON.stringify({ activeSessions, snapshotHealth, reusablePhones, leases }))
      .digest("hex")
      .slice(0, 16);

    return { activeSessions, snapshotHealth, reusablePhones, leases, stateDigest };
  }

  async syncOnce(): Promise<SyncTickSummary> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runSyncOnce().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async runSyncOnce(): Promise<SyncTickSummary> {
    const summary: SyncTickSummary = {
      ok: true,
      batchesSent: 0,
      runsSent: 0,
      stepsSent: 0,
      logsSent: 0,
      usageSent: 0,
      activeSessionsSent: 0,
      snapshotHealthSent: 0,
      reusablePhonesSent: 0,
      leasesSent: 0,
      pendingReapHooks: 0,
    };

    try {
      const hb = await this.client.heartbeat(this.options.config.hostId, {
        ...(this.options.label ? { label: this.options.label } : {}),
        ...(this.options.mode ? { mode: this.options.mode } : {}),
        ...(this.options.workspaceName ? { workspaceName: this.options.workspaceName } : {}),
        version: packageVersion(),
        projects: (this.options.projects?.() ?? []).map((p) => redactForEgress(p)),
        maxPhones: this.options.maxPhones ?? 1,
      });

      const reapActions = (hb.pendingActions ?? []).filter((a) => a.kind === "reap");
      summary.pendingReapHooks = reapActions.length;
      if (reapActions.length > 0 && this.options.onReapHook) {
        void this.options.onReapHook().catch((err) => {
          log(`Control-plane reap hook sweep warning: ${errorMessage(err)}`);
        });
      }

      // Loop up to 10 batches per tick to drain backlog cleanly.
      const prevStateDigest = this.getWatermark("state_digest");
      let sentStateThisTick = false;

      for (let round = 0; round < 10; round++) {
        const { runs, steps, runDigests } = this.collectRunBatch();
        const { logs, nextLogId } = this.collectLogBatch();
        const { usage, nextUsageRowId } = this.collectUsageBatch();
        const snap = !sentStateThisTick ? this.collectSnapshots() : undefined;
        const includeState = Boolean(snap && snap.stateDigest !== prevStateDigest);

        if (!runs.length && !steps.length && !logs.length && !usage.length && !includeState) {
          break;
        }

        const batch: ControlPlaneIngestBatch = {
          ...(runs.length ? { runs } : {}),
          ...(steps.length ? { steps } : {}),
          ...(logs.length ? { logs } : {}),
          ...(usage.length ? { usage } : {}),
          ...(includeState && snap
            ? {
                activeSessions: snap.activeSessions,
                replaceActiveSessions: true,
                snapshotHealth: snap.snapshotHealth,
                reusablePhones: snap.reusablePhones,
                leases: snap.leases,
              }
            : {}),
        };

        const idemKey = createHash("sha256")
          .update(
            JSON.stringify({
              h: this.options.config.hostId,
              r: runs.map((r) => `${r.id}:${r.status}:${r.ended ?? ""}`),
              l: nextLogId,
              u: nextUsageRowId,
              s: includeState ? snap?.stateDigest : "",
            }),
          )
          .digest("hex")
          .slice(0, 48);

        await this.client.ingest(this.options.config.hostId, batch, `sync-${idemKey}`);

        // Persist watermarks only after the control plane confirms the batch.
        if (runs.length) {
          let stored: Record<string, string> = {};
          try {
            const raw = this.getWatermark("run_digests");
            if (raw) stored = JSON.parse(raw) as Record<string, string>;
          } catch {
            stored = {};
          }
          for (const r of runs) {
            const dig = runDigests.get(r.id);
            if (dig) stored[r.id] = dig;
          }
          // Keep watermark map bounded.
          const keys = Object.keys(stored);
          if (keys.length > 500) {
            for (const oldKey of keys.slice(0, keys.length - 500)) delete stored[oldKey];
          }
          this.setWatermark("run_digests", JSON.stringify(stored));
        }
        if (logs.length) this.setWatermark("last_log_id", String(nextLogId));
        if (usage.length) this.setWatermark("last_usage_rowid", String(nextUsageRowId));
        if (includeState && snap) {
          this.setWatermark("state_digest", snap.stateDigest);
          sentStateThisTick = true;
        }

        summary.batchesSent += 1;
        summary.runsSent += runs.length;
        summary.stepsSent += steps.length;
        summary.logsSent += logs.length;
        summary.usageSent += usage.length;
        if (includeState && snap) {
          summary.activeSessionsSent += snap.activeSessions.length;
          summary.snapshotHealthSent += snap.snapshotHealth.length;
          summary.reusablePhonesSent += snap.reusablePhones.length;
          summary.leasesSent += snap.leases.length;
        }
      }

      if (this.degraded) {
        log(`Control-plane sync recovered (${this.options.config.url.origin}, host ${this.options.config.hostId}).`);
        this.degraded = false;
      }
      this.consecutiveFailures = 0;
      return summary;
    } catch (error) {
      const msg = errorMessage(error);
      this.consecutiveFailures += 1;
      if (!this.degraded) {
        this.degraded = true;
        log(`Control-plane sync degraded (${msg}); continuing locally with automatic retry.`);
      }
      return { ...summary, ok: false, error: msg };
    }
  }

  start(): void {
    if (this.stopped) return;
    const scheduleNext = (delayMs: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(async () => {
        if (this.stopped) return;
        const res = await this.syncOnce();
        const nextDelay = res.ok
          ? this.intervalMs
          : Math.min(MAX_BACKOFF_MS, this.intervalMs * 2 ** Math.min(this.consecutiveFailures, 4));
        scheduleNext(nextDelay);
      }, delayMs);
      this.timer.unref();
    };
    void this.syncOnce().finally(() => scheduleNext(this.intervalMs));
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      await this.syncOnce();
    } catch {
      // Never block daemon shutdown when control plane is offline.
    }
  }
}
