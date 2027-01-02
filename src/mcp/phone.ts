import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { AgenthaulConfig, Ctx } from "../config.js";
import { raceAbort, raceResource } from "../core/abort.js";
import { coordinateGlobalPhoneSlot, releaseGlobalPhoneIds } from "../core/control-plane.js";
import { errorMessage } from "../core/json.js";
import type { Machine } from "../core/machine.js";
import { isNotFound } from "../core/provider.js";
import { assertNoSecretsInFiles } from "../core/secrets.js";
import { isExcludedSecretPath } from "../core/sync.js";
import { observer } from "../core/telemetry.js";
import type { Phone } from "../phone/index.js";
import { DEFAULT_SHARD_CONCURRENCY, MAX_SHARD_CONCURRENCY, type PhoneActStep, PhoneActStepSchema, type PhoneActStepEvent, type PhoneShot } from "../phone/types.js";
import {
  capActOutputs,
  capLogcatResult,
  InlineMediaTracker,
  resolveOutputBudget,
  writeAndCapLog,
  type CappedActOutputs,
  type McpOutputBudgetOptions,
} from "./output.js";
import { jsonText, type McpToolResult, type ProgressReporter, type RegisterTool, type ToolCallContext, type toolFields } from "./tools.js";

function emitActStep(progress: ProgressReporter, ev: PhoneActStepEvent): void {
  progress.event?.({
    type: "step",
    id: `act-${ev.index}`,
    label: ev.label,
    status: ev.status,
    index: ev.index,
    total: ev.total,
    ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
    ...(ev.error !== undefined ? { detail: ev.error } : {}),
  });
}

function emitShotCapture(progress: ProgressReporter, shot: PhoneShot): void {
  progress.event?.({
    type: "capture",
    key: shot.path,
    name: basename(shot.path),
    ...(shot.caption !== undefined ? { caption: shot.caption } : {}),
    dataUrl: `data:image/png;base64,${Buffer.from(shot.bytes).toString("base64")}`,
    mimeType: "image/png",
  });
}

const PHONE_LIMIT_ERROR =
  "Phone limit reached. List open phones with agenthaul_phone_session (action: list), reuse one or wait.";

class PhoneLimitReachedError extends Error {}

function validateInstallSteps(
  root: string,
  steps: readonly PhoneActStep[] | undefined,
  sync?: AgenthaulConfig["sync"],
): void {
  if (!steps?.length) return;
  const canonicalRoot = realpathSync(root);
  const allow = sync?.allow;
  const files: string[] = [];
  for (const step of steps) {
    if (step.action !== "install") continue;
    const target = resolve(root, step.path);
    const real = realpathSync(target);
    const rel = relative(canonicalRoot, real);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Refusing to install APK outside workspace: ${step.path}`);
    }
    if (isExcludedSecretPath(target, allow) || isExcludedSecretPath(real, allow)) {
      throw new Error(`Refusing to install excluded secret file: ${step.path}`);
    }
    files.push(target);
  }
  if (files.length > 0) {
    assertNoSecretsInFiles(files, sync);
  }
}
export class PhoneTools {
  #bootingPhones = 0;
  readonly #releases = new Map<string, () => void>();
  readonly #remoteReleases = new Map<string, () => void>();
  readonly #activePhones = new Map<string, Phone>();
  readonly #pooledMachines = new Map<string, Machine>();
  readonly #phoneLocks = new Map<string, Promise<void>>();
  readonly #tempDirs = new Set<string>();
  readonly #media: InlineMediaTracker;
  readonly #budget: Required<McpOutputBudgetOptions>;
  #slots: typeof import("./slots.js") | undefined;
  #phoneMod: typeof import("../phone/index.js") | undefined;
  shuttingDown = false;

  constructor(
    private readonly maxPhones: number | undefined,
    outputBudget?: McpOutputBudgetOptions,
    options?: { crossCallDedup?: boolean },
  ) {
    this.#budget = resolveOutputBudget(outputBudget);
    this.#media = new InlineMediaTracker(options);
  }

  #phoneResult(
    summary: { ok: boolean; [key: string]: unknown },
    shots: PhoneShot[],
    includeImages = false,
    field: "shots" | "screenshots" = "screenshots",
  ): McpToolResult {
    const { metadata, blocks } = this.#media.formatMedia(shots, {
      includeImages,
      budget: this.#budget,
    });
    const result = jsonText({ ...summary, [field]: metadata }, !summary.ok);
    for (const block of blocks) result.content.push(block);
    return result;
  }

  #capUi(ui: string | undefined, dir?: string): { ui?: string; uiFile?: string; uiTruncated?: boolean } {
    if (ui === undefined) return {};
    if (Buffer.byteLength(ui, "utf8") <= this.#budget.maxLogBytes) return { ui };
    const baseDir = dir ?? mkdtempSync(join(tmpdir(), "agenthaul-phone-ui-"));
    if (!dir) this.#trackTempDir(baseDir);
    const capped = writeAndCapLog(join(baseDir, "ui.txt"), ui, this.#budget);
    return { ui: capped.text, uiFile: capped.logFile, ...(capped.truncated ? { uiTruncated: true } : {}) };
  }

  #capOutputs(outputs: readonly string[] | undefined, dir?: string): CappedActOutputs {
    return capActOutputs(
      outputs,
      () => {
        const baseDir = dir ?? mkdtempSync(join(tmpdir(), "agenthaul-phone-outputs-"));
        if (!dir) this.#trackTempDir(baseDir);
        return join(baseDir, "adb-outputs.log");
      },
      this.#budget,
    );
  }

  async #ensureRuntime() {
    this.#phoneMod ??= await import("../phone/index.js");
    if (process.env.AGENTHAUL_DAEMON_ID) {
      this.#slots ??= await import("./slots.js");
    }
    return this.#phoneMod;
  }

  activePhoneIds(): string[] {
    return [...this.#activePhones.keys()];
  }

  /** Session-owned temp directories created by `mkdtempSync` for phone artifacts in this MCP session. */
  allowedTempDirs(): string[] {
    return [...this.#tempDirs];
  }

  #trackTempDir(dir: string): void {
    this.#tempDirs.add(dir);
  }

  drain() {
    const phones = [...this.#activePhones.values()];
    this.#activePhones.clear();
    const pooledMachines = [...this.#pooledMachines.values()];
    this.#pooledMachines.clear();
    return { phones, pooledMachines };
  }

  releaseSlot(id: string) {
    this.#releases.get(id)?.();
    this.#releases.delete(id);
    const remoteRelease = this.#remoteReleases.get(id);
    if (remoteRelease) {
      this.#remoteReleases.delete(id);
      remoteRelease();
    } else {
      releaseGlobalPhoneIds([id]);
    }
    this.#slots?.releasePhones([id]);
  }

  /**
   * Serialize operations that target the same phone machine id (`phone_act`, `phone_maestro`, `phone_session down`),
   * while allowing operations on different phones and unrelated tools to run concurrently.
   */
  async #withPhoneLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#phoneLocks.get(id) ?? Promise.resolve();
    const result = previous.then(fn);
    const tail = result.then(() => {}, () => {});
    this.#phoneLocks.set(id, tail);
    try {
      return await result;
    } finally {
      if (this.#phoneLocks.get(id) === tail) this.#phoneLocks.delete(id);
    }
  }

  #reconcilePooledPhones(): void {
    if (!this.#pooledMachines.size || !this.#phoneMod) return;
    for (const id of [...this.#pooledMachines.keys()]) {
      if (this.#activePhones.has(id)) continue;
      if (this.#phoneMod.wasPooledPhoneDeleted(id)) {
        this.#releaseTrackedPhone(id);
      }
    }
  }

  #localPhoneCount(): number {
    this.#reconcilePooledPhones();
    const ids = new Set<string>(this.#activePhones.keys());
    for (const id of this.#pooledMachines.keys()) ids.add(id);
    return ids.size + this.#bootingPhones;
  }

  #acquirePhoneSlot(): { keep: (id: string) => void; release: () => void } | undefined {
    this.#reconcilePooledPhones();
    const daemon = process.env.AGENTHAUL_DAEMON_ID;
    const slot = daemon ? this.#slots?.reserve(daemon, this.maxPhones ?? 1) : undefined;
    if (daemon ? !slot : this.#localPhoneCount() >= (this.maxPhones ?? Infinity)) {
      return undefined;
    }
    this.#bootingPhones++;
    let held = false;
    let released = false;
    return {
      keep: (id: string) => {
        if (!slot || held) return;
        slot.open(id);
        this.#releases.set(id, slot.release);
        held = true;
      },
      release: () => {
        if (released) return;
        released = true;
        if (!held) slot?.release();
        this.#bootingPhones--;
      },
    };
  }

  async #acquirePhoneSlotAsync(): Promise<{ keep: (id: string) => void; release: () => void } | undefined> {
    const localLease = this.#acquirePhoneSlot();
    if (!localLease) return undefined;
    return coordinateGlobalPhoneSlot(localLease, {
      root: process.cwd(),
      onHeldRelease: (phoneId, releaseRemote) => {
        this.#remoteReleases.set(phoneId, releaseRemote);
      },
    });
  }

  async #withPhoneSlot(fn: (keep: (id: string) => void) => Promise<McpToolResult>): Promise<McpToolResult> {
    const lease = await this.#acquirePhoneSlotAsync();
    if (!lease) {
      return jsonText({ ok: false, error: PHONE_LIMIT_ERROR }, true);
    }
    try {
      return await fn(lease.keep);
    } finally {
      lease.release();
    }
  }

  #releaseTrackedPhone(id: string) {
    this.#activePhones.delete(id);
    this.#pooledMachines.delete(id);
    this.releaseSlot(id);
  }

  async releasePhone(id: string) {
    const phoneMod = await this.#ensureRuntime();
    phoneMod.removePooledPhone(id);
    this.#releaseTrackedPhone(id);
  }

  register(register: RegisterTool, config: AgenthaulConfig, ctx: Ctx, fields: ReturnType<typeof toolFields>): void {
    const { text, strings, publishFields, asyncFields } = fields;
    const phoneConfig = config.phone;
    if (!phoneConfig) return;

    const prepareFields = {
      skipPrepare: z.boolean().exactOptional(),
      args: z.record(z.string(), z.string()).exactOptional(),
    };
    const includeImagesField = z
      .boolean()
      .optional()
      .describe("Attach inline PNG image blocks (default false; local file paths and metadata are always returned).");
    const interactiveSchema = z.object({
      id: text,
      includeImages: includeImagesField,
      logcatFailOn: strings.exactOptional(),
      logcatFilter: z.string().exactOptional().describe("Override `adb logcat -s` filter spec (empty string for all logs)."),
    });
    const phoneVerifySchema = z.object({
      flow: text.exactOptional(),
      steps: z.array(PhoneActStepSchema).exactOptional(),
      ...publishFields,
      failOn: strings.exactOptional(),
      logcatFilter: z.string().exactOptional().describe("Override `adb logcat -s` filter spec (empty string for all logs)."),
      out: text.exactOptional(),
      keepOnFailure: z.boolean().exactOptional(),
      reusePhone: z
        .boolean()
        .exactOptional()
        .describe("Opt-in: reuse a healthy idle phone in this trusted project's bounded pool (or boot one into the pool), resetting app/session state between previews. Disposable per-run VMs remain the default."),
      phoneId: text
        .exactOptional()
        .describe("Opt-in: explicitly reuse a specific idle phone in this project's managed reuse pool (health-checked and reset between runs)."),
      reuseScope: text.exactOptional().describe("Optional isolation scope tag for reusePhone (default: 'default')."),
      keepPhone: z
        .boolean()
        .exactOptional()
        .describe("Keep a newly booted phone alive in the reusable pool after verification succeeds (implied by reusePhone: true)."),
      snapshot: text
        .exactOptional()
        .describe("Optional named snapshot to restore (`<name>` or `<name>@<version>`, e.g. `logged-in` or `logged-in@2`)."),
      includeImages: includeImagesField,
      ...prepareFields,
      ...asyncFields,
    });
    let cachedProjectKey: string | undefined;
    const getProjectKey = (phoneMod: typeof import("../phone/index.js")) =>
      (cachedProjectKey ??= phoneMod.projectIsolationKey(ctx.root));
    const listProjectPooled = (phoneMod: typeof import("../phone/index.js")) =>
      phoneMod.listPooledPhones({ projectKey: getProjectKey(phoneMod), provider: phoneConfig.machine.provider.name }).map((p) => ({
        id: p.machineId,
        scope: p.scope,
        status: p.status,
        reuseCount: p.reuseCount,
        maxReuses: p.maxReuses,
        expiresAt: p.expiresAt,
      }));

    register(
      "agenthaul_phone_verify",
      "Atomically boot a cloud Android phone (or opt in to reuse a healthy running phone via `reusePhone`/`phoneId` with state reset), run prepare/act/Maestro/logcat checks, optionally publish screenshots, and clean up. Disposable VMs are the default. Prefer `async: true` on slower providers, image rebuilds, or multi-flow suites.",
      phoneVerifySchema,
      async (args, { progress, ...job }) => {
        validateInstallSteps(ctx.root, args.steps, config.sync);
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        const runVerify = async (keep?: (id: string) => void, allowDynamicSlot = false) => {
          const seenMachines = new Map<string, Machine>();
          let dynamicSlot: { keep: (id: string) => void; release: () => void } | undefined;
          const effectiveKeep = (id: string) => {
            if (keep) keep(id);
            else dynamicSlot?.keep(id);
          };
          try {
            const { shots, act, ...summary } = await phoneMod.phoneVerify(config, ctx, {
              ...args,
              onProgress: progress.emit,
              onStep: (ev) => emitActStep(progress, ev),
              onShot: (shot) => emitShotCapture(progress, shot),
              ...job,
              onMachine: (m) => {
                seenMachines.set(m.id, m);
                job.onMachine?.(m);
              },
              resolveTrackedPhone: (id) => this.#activePhones.get(id),
              onPhoneDestroyed: (id) => this.#releaseTrackedPhone(id),
              ...(allowDynamicSlot
                ? {
                    onBeforeBoot: async () => {
                      dynamicSlot = await this.#acquirePhoneSlotAsync();
                      if (!dynamicSlot) throw new PhoneLimitReachedError(PHONE_LIMIT_ERROR);
                    },
                  }
                : {}),
            });
            if (!args.out && summary.outDir) {
              this.#trackTempDir(summary.outDir);
            }
            if (summary.pooled && summary.machineId) {
              const created = seenMachines.get(summary.machineId);
              if (created) this.#pooledMachines.set(summary.machineId, created);
              effectiveKeep(summary.machineId);
            } else if (summary.kept && summary.machineId) {
              this.#pooledMachines.delete(summary.machineId);
              effectiveKeep(summary.machineId);
            }
            const cappedLogcat = summary.logcat
              ? capLogcatResult(summary.logcat, join(summary.outDir, "logcat.log"), this.#budget)
              : undefined;
            const cappedUi = act ? this.#capUi(act.ui, summary.outDir) : undefined;
            const cappedOutputs = act ? this.#capOutputs(act.outputs, summary.outDir) : undefined;
            return this.#phoneResult(
              {
                ...summary,
                ...(cappedLogcat !== undefined ? { logcat: cappedLogcat } : {}),
                act: act && { ok: act.ok, completed: act.completed, ...cappedUi, ...cappedOutputs, error: act.error },
              },
              shots,
              args.includeImages ?? false,
            );
          } catch (error) {
            if (error instanceof PhoneLimitReachedError) {
              return jsonText({ ok: false, error: error.message }, true);
            }
            throw error;
          } finally {
            dynamicSlot?.release();
          }
        };

        if (args.phoneId) {
          return this.#withPhoneLock(args.phoneId, () => runVerify());
        }
        if (args.reusePhone) {
          this.#reconcilePooledPhones();
          const projectPooled = phoneMod.listPooledPhones({
            projectKey: getProjectKey(phoneMod),
            provider: phoneConfig.machine.provider.name,
          });
          const requestedScope = args.reuseScope ?? "default";
          const candidate =
            projectPooled.find((p) => p.scope === requestedScope && p.status === "idle") ??
            projectPooled.find((p) => p.status === "expired" || p.status === "retiring");
          if (candidate) {
            return this.#withPhoneLock(candidate.machineId, () => runVerify(undefined, true));
          }
        }
        return this.#withPhoneSlot((keep) => runVerify(keep));
      },
      true,
      true,
      () => this.#ensureRuntime(),
    );

    const usePhone = (id: string, signal: AbortSignal, run: (phone: Phone) => Promise<McpToolResult>) =>
      this.#withPhoneLock(id, async () => {
        signal.throwIfAborted();
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        const tracked = this.#activePhones.get(id);
        await phoneMod.assertPhoneOwnership(phoneConfig, ctx, id, {
          trackedIds: new Set(this.#activePhones.keys()),
          signal,
        });
        if (tracked) {
          observer.getStore()?.machine(tracked.machine.provider.name, id, tracked.machine.owned);
          return run(tracked);
        }
        const phone = await raceResource(phoneMod.phoneAt(phoneConfig, ctx, id), signal, p => p.machine.close());
        try {
          return await run(phone);
        } finally {
          await phone.machine.close();
        }
      });

    const phoneSessionSchema = z.object({
      action: z.enum(["up", "down", "list"]),
      id: text.exactOptional(),
      snapshot: text
        .exactOptional()
        .describe("Optional named snapshot to restore on `up` (`<name>` or `<name>@<version>`)."),
      ...prepareFields,
      ...asyncFields,
    });
    register(
      "agenthaul_phone_session",
      "Start (`up`), list (`list`) or destroy (`down`) interactive cloud Android phones. Open phones are shared by clients of this worker until explicitly closed or the worker exits. Prefer `async: true` for `up` when booting cold or rebuilding images.",
      phoneSessionSchema,
      async (args, { progress, ...job }) => {
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        if (args.action === "list") {
          return jsonText({ ok: true, ids: this.activePhoneIds(), booting: this.#bootingPhones, pooled: listProjectPooled(phoneMod) });
        }
        if (args.action === "up") {
          return this.#withPhoneSlot(async keep => {
            progress.emit("Booting cloud phone...");
            const phone = await phoneMod.withPhoneProgress(progress.emit, () => phoneMod.phoneUp(phoneConfig, ctx, { ...args, ...job }));
            if (this.shuttingDown || job.signal.aborted) {
              await phone.machine.destroy().catch(() => undefined);
              return jsonText({ ok: false, action: "up", error: "MCP server is shutting down." }, true);
            }
            this.#activePhones.set(phone.machine.id, phone);
            keep(phone.machine.id);
            progress.emit(`Phone ready (${phone.machine.id})`);
            return jsonText({ ok: true, action: "up", id: phone.machine.id });
          });
        }
        if (!args.id) {
          return jsonText({ ok: false, error: 'Missing required "id" for action "down".' }, true);
        }
        const id = args.id;
        try {
          return await usePhone(id, job.signal, async phone => {
            progress.emit(`Destroying cloud phone (${id})...`);
            await phone.machine.destroy();
            await this.releasePhone(id);
            this.#slots?.releasePhones([id]);
            return jsonText({ ok: true, action: "down", id });
          });
        } catch (error) {
          if (isNotFound(error)) {
            const tracked = this.#releases.has(id) || this.#activePhones.has(id) || this.#pooledMachines.has(id);
            await this.releasePhone(id);
            this.#slots?.releasePhones([id]);
            if (tracked) return jsonText({ ok: true, action: "down", id });
          }
          throw error;
        }
      },
      true,
      true,
      () => this.#ensureRuntime(),
    );

    const phoneSnapshotSchema = z.object({
      action: z.enum(["create", "list", "restore", "delete"]),
      name: text.exactOptional().describe("Snapshot name (`logged-in`) or pinned version (`logged-in@2`). Required for create, restore, delete; optional filter for list."),
      phoneId: text.exactOptional().describe("Running phone VM ID to capture from (required for action `create`)."),
      appPackage: text.exactOptional().describe("Android package name metadata for `create`."),
      description: text.exactOptional().describe("Optional human-readable description for `create`."),
      retention: z.number().int().positive().exactOptional().describe("Max versions to retain for this snapshot name (default 3)."),
      validate: z.boolean().exactOptional().describe("Validate newly captured snapshot on a fresh VM before marking healthy (default true)."),
      includeQuarantined: z.boolean().exactOptional().describe("Include quarantined snapshots in `list` output (default true)."),
      ...prepareFields,
      ...asyncFields,
    });
    register(
      "agenthaul_phone_snapshot",
      "Manage named, versioned emulator snapshots: `create` from a prepared phone, `list` with metadata and sizes, `restore` onto a fresh phone session, or `delete`.",
      phoneSnapshotSchema,
      async (args, { progress, ...job }) => {
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        if (args.action === "list") {
          const snapshots = phoneMod.listNamedSnapshots(phoneConfig, ctx, {
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(args.includeQuarantined !== undefined ? { includeQuarantined: args.includeQuarantined } : {}),
          }).map((s) => ({ ...s, sizeFormatted: phoneMod.formatSnapshotSize(s.sizeBytes) }));
          return jsonText({ ok: true, action: "list", snapshots });
        }
        if (args.action === "create") {
          if (!args.phoneId || !args.name) {
            return jsonText({ ok: false, error: 'Action "create" requires both "phoneId" and "name".' }, true);
          }
          const { assertPhoneOwnership, claimExplicitPhone, createNamedSnapshot, formatSnapshotSize, releasePooledPhone } = phoneMod;
          const phoneId = args.phoneId;
          const snapName = args.name;
          const effectiveValidate = args.validate ?? phoneConfig.snapshots?.validate ?? true;
          return this.#withPhoneLock(phoneId, async () => {
            const tracked = this.#activePhones.get(phoneId);
            let pooledLease: { leaseId: string } | undefined;
            let ownership;
            try {
              ownership = await assertPhoneOwnership(phoneConfig, ctx, phoneId, {
                trackedIds: new Set(this.#activePhones.keys()),
                signal: job.signal,
              });
            } catch (error) {
              if (job.signal.aborted) throw error;
              const message = isNotFound(error)
                ? `Phone ${phoneId} is not owned by this project and cannot be snapshotted.`
                : errorMessage(error);
              return jsonText({ ok: false, error: message }, true);
            }
            if (ownership.source === "pool" && ownership.poolEntry) {
              const { poolEntry } = ownership;
              if (poolEntry.status !== "idle") {
                return jsonText({ ok: false, error: `Phone ${phoneId} is ${poolEntry.status} and cannot be snapshotted.` }, true);
              }
              const claimed = claimExplicitPhone(phoneId, {
                projectKey: poolEntry.projectKey,
                scope: poolEntry.scope,
                provider: poolEntry.provider,
                avd: poolEntry.avd,
                snapshotSlug: poolEntry.snapshotSlug,
                expoSdk: poolEntry.expoSdk,
              });
              pooledLease = { leaseId: claimed.leaseId };
            }

            let validationSlot: { keep: (id: string) => void; release: () => void } | undefined;
            if (effectiveValidate) {
              validationSlot = this.#acquirePhoneSlot();
              if (!validationSlot) {
                if (pooledLease) releasePooledPhone(phoneId, pooledLease.leaseId);
                return jsonText({ ok: false, error: PHONE_LIMIT_ERROR }, true);
              }
            }

            try {
              progress.emit(`Creating snapshot "${snapName}" from phone ${phoneId}...`);
              const result = await phoneMod.withPhoneProgress(progress.emit, () =>
                createNamedSnapshot(phoneConfig, ctx, tracked ?? phoneId, snapName, {
                  ...(args.appPackage !== undefined ? { appPackage: args.appPackage } : {}),
                  ...(args.description !== undefined ? { description: args.description } : {}),
                  ...(args.retention !== undefined ? { retention: args.retention } : {}),
                  ...(args.validate !== undefined ? { validate: args.validate } : {}),
                  restartAfterCapture: Boolean(tracked || pooledLease),
                  signal: job.signal,
                  ...(job.onMachine !== undefined ? { onMachine: job.onMachine } : {}),
                }),
              );
              return jsonText({
                ok: true,
                action: "create",
                snapshot: { ...result.snapshot, sizeFormatted: formatSnapshotSize(result.snapshot.sizeBytes) },
                pruned: result.pruned.map((p) => `${p.name}@${p.version}`),
                ...(result.pruneErrors?.length
                  ? {
                      pruneErrors: result.pruneErrors.map((e) => ({
                        snapshot: `${e.snapshot.name}@${e.snapshot.version}`,
                        error: e.error,
                      })),
                    }
                  : {}),
              });
            } finally {
              validationSlot?.release();
              if (pooledLease) releasePooledPhone(phoneId, pooledLease.leaseId);
            }
          });
        }
        if (args.action === "restore") {
          if (!args.name) {
            return jsonText({ ok: false, error: 'Action "restore" requires "name" (e.g. "logged-in" or "logged-in@2").' }, true);
          }
          const ref = args.name;
          return this.#withPhoneSlot(async (keep) => {
            progress.emit(`Restoring snapshot "${ref}"...`);
            const { phone, snapshot } = await phoneMod.withPhoneProgress(progress.emit, () =>
              phoneMod.restoreNamedSnapshot(phoneConfig, ctx, ref, {
                skipPrepare: args.skipPrepare ?? true,
                ...(args.args !== undefined ? { args: args.args } : {}),
                signal: job.signal,
                ...(job.onMachine !== undefined ? { onMachine: job.onMachine } : {}),
              }),
            );
            if (this.shuttingDown || job.signal.aborted) {
              await phone.machine.destroy().catch(() => undefined);
              return jsonText({ ok: false, action: "restore", error: "MCP server is shutting down." }, true);
            }
            this.#activePhones.set(phone.machine.id, phone);
            keep(phone.machine.id);
            progress.emit(`Restored phone ready (${phone.machine.id})`);
            return jsonText({
              ok: true,
              action: "restore",
              id: phone.machine.id,
              snapshot: { ...snapshot, sizeFormatted: phoneMod.formatSnapshotSize(snapshot.sizeBytes) },
            });
          });
        }
        if (!args.name) {
          return jsonText({ ok: false, error: 'Action "delete" requires "name" (e.g. "logged-in" or "logged-in@2").' }, true);
        }
        const result = await phoneMod.deleteNamedSnapshot(phoneConfig, ctx, args.name);
        return jsonText({
          ok: result.errors.length === 0,
          action: "delete",
          deleted: result.deleted.map((d) => `${d.name}@${d.version}`),
          errors: result.errors.map((e) => ({ snapshot: `${e.snapshot.name}@${e.snapshot.version}`, error: e.error })),
        }, result.errors.length > 0);
      },
      true,
      true,
      () => this.#ensureRuntime(),
    );

    const runInteractive = (
      args: z.infer<typeof interactiveSchema>,
      { progress, signal }: ToolCallContext,
      field: "shots" | "screenshots",
      run: (phone: Phone) => Promise<{ ok: boolean; shots: PhoneShot[]; outDir?: string; ui?: string; outputs?: string[]; error?: string }>,
    ) => usePhone(args.id, signal, async phone => {
      const { shots, ui, outputs, ...rest } = await run(phone);
      const cappedUi = this.#capUi(ui, rest.outDir);
      const cappedOutputs = this.#capOutputs(outputs, rest.outDir);
      const result = { ...rest, ...cappedUi, ...cappedOutputs };
      if (!args.logcatFailOn?.length) return this.#phoneResult(result, shots, args.includeImages ?? false, field);
      progress.emit("Checking logcat...");
      const rawLogcat = await raceAbort(phone.readLogs(args.logcatFailOn, args.logcatFilter), signal);
      const logDir = rest.outDir ?? mkdtempSync(join(tmpdir(), "agenthaul-phone-logcat-"));
      if (!rest.outDir) this.#trackTempDir(logDir);
      const logcat = capLogcatResult(rawLogcat, join(logDir, "logcat.log"), this.#budget);
      const hits = rawLogcat.hits.length;
      const errors = [result.error, hits ? `Found ${hits} logcat line(s) matching logcatFailOn.` : undefined];
      return this.#phoneResult({
        ...result, logcat, ok: result.ok && !hits, error: errors.filter(Boolean).join(" ") || undefined,
      }, shots, args.includeImages ?? false, field);
    });

    register(
      "agenthaul_phone_act",
      "Run a batch of UI/adb/screenshot steps on an open cloud Android phone, returning the latest UI tree and screenshot file paths/metadata (set `includeImages: true` to attach inline PNGs).",
      interactiveSchema.extend({ steps: z.array(PhoneActStepSchema).min(1) }),
      async (args, call) => runInteractive(args, call, "shots", async phone => {
        validateInstallSteps(ctx.root, args.steps, config.sync);
        call.progress.event?.({ type: "machine", machineId: phone.machine.id, provider: phone.machine.provider.name });
        call.progress.emit(`Running ${args.steps.length} step(s) on phone ${args.id}...`);
        const shotSteps = args.steps.filter((step) => step.action === "shot");
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        const res = await phoneMod.withPhoneProgress(call.progress.emit, () =>
          phone.act(args.steps, {
            onStep: (ev) => emitActStep(call.progress, ev),
            onShot: (shot) => emitShotCapture(call.progress, shot),
          }),
        );
        for (let i = 0; i < res.shots.length; i++) {
          if (!shotSteps[i]?.path) {
            const shot = res.shots[i];
            if (shot) this.#trackTempDir(dirname(shot.path));
          }
        }
        return res;
      }),
      false,
      true,
    );
    register(
      "agenthaul_phone_maestro",
      "Run a Maestro flow or suite on an open cloud Android phone session, returning screenshot file paths/metadata (set `includeImages: true` to attach inline PNGs) and optional logcat checks. Prefer `async: true` for multi-flow suites.",
      interactiveSchema.extend({ flow: text.exactOptional(), out: text.exactOptional(), ...asyncFields }),
      async (args, call) => runInteractive(args, call, "screenshots", async phone => {
        call.progress.event?.({ type: "machine", machineId: phone.machine.id, provider: phone.machine.provider.name });
        call.progress.emit(`Running Maestro flows${args.flow ? ` (${args.flow})` : ""} on phone ${args.id}...`);
        const outDir = args.out ? resolve(ctx.root, args.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-maestro-"));
        if (!args.out) this.#trackTempDir(outDir);
        mkdirSync(outDir, { recursive: true });
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        const maestro = await raceAbort(
          phoneMod.withPhoneProgress(call.progress.emit, () =>
            phone.maestro(args.flow, outDir, { onProgress: call.progress.emit }),
          ),
          call.signal,
        );
        const shots = maestro.files.map(path => {
          const shot: PhoneShot = { path, bytes: readFileSync(path) };
          emitShotCapture(call.progress, shot);
          return shot;
        });
        const ok = maestro.code === 0;
        return {
          ok, id: args.id, outDir, maestro, shots,
          ...(!ok && { error: `Maestro exited with code ${maestro.code ?? "null"}.` }),
        };
      }),
      true,
      true,
      () => this.#ensureRuntime(),
    );

    const phoneShardSchema = z.object({
      matrix: z.boolean().exactOptional().describe("Fan out across configured phone.matrix device profiles."),
      flow: text.exactOptional().describe("Flow file or directory relative to the repo root, or a configured matrix capture ID."),
      flows: z.array(text).min(1).exactOptional().describe("Explicit list of flow files or configured capture IDs to shard."),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(MAX_SHARD_CONCURRENCY)
        .exactOptional()
        .describe(`Maximum concurrent cloud phones (1..${MAX_SHARD_CONCURRENCY}, default ${DEFAULT_SHARD_CONCURRENCY}).`),
      snapshot: text
        .exactOptional()
        .describe("Optional named snapshot to restore on every leg (<name> or <name>@<version>, e.g. logged-in or logged-in@2)."),
      legTimeoutSeconds: z
        .number()
        .int()
        .positive()
        .max(2_147_483)
        .exactOptional()
        .describe("Optional per-leg timeout in seconds (timed-out legs fail in isolation)."),
      pr: z.number().int().positive().exactOptional(),
      sink: text.exactOptional(),
      title: text.exactOptional(),
      prefix: text.exactOptional(),
      failOn: z.array(text).exactOptional(),
      logcatFilter: z.string().exactOptional().describe("Override `adb logcat -s` filter spec (empty string for all logs)."),
      out: text.exactOptional(),
      includeImages: includeImagesField,
      ...prepareFields,
      ...asyncFields,
    });

    register(
      "agenthaul_phone_shard",
      "Run flows on parallel Android phones with bounded concurrency, failure isolation, teardown and a merged report. Use matrix: true for configured device profiles. Prefer `async: true`.",
      phoneShardSchema,
      async (args, { progress, ...job }) => {
        if (this.shuttingDown || job.signal.aborted) {
          return jsonText({ ok: false, error: "MCP server is shutting down." }, true);
        }
        const phoneMod = this.#phoneMod ?? await this.#ensureRuntime();
        const leases: Array<{ release: () => void }> = [];
        try {
          const { legTimeoutSeconds, includeImages, ...rest } = args;
          const result = await phoneMod.phoneShard(config, ctx, {
            ...rest,
            reserveSlots: (count) => {
              for (let i = 0; i < count; i++) {
                const lease = this.#acquirePhoneSlot();
                if (!lease) break;
                leases.push(lease);
              }
              if (!leases.length) throw new PhoneLimitReachedError(PHONE_LIMIT_ERROR);
              return leases.length;
            },
            ...(legTimeoutSeconds !== undefined ? { legTimeoutMs: legTimeoutSeconds * 1000 } : {}),
            onProgress: progress.emit,
            onShardDone: (shardIndex) => {
              leases[shardIndex]?.release();
            },
            ...job,
          });
          if (!args.out && result.outDir) {
            this.#trackTempDir(result.outDir);
          }
          const allShots = result.legs.flatMap((leg) => leg.shots);
          const legs = result.legs.map(({ shots, logcat, ...leg }) => ({
            ...leg,
            ...(logcat ? { logcat: capLogcatResult(logcat, join(leg.outDir, "logcat.log"), this.#budget) } : {}),
            shots: shots.map(({ path, caption, bytes }) => ({ path, ...(caption !== undefined ? { caption } : {}), bytes: bytes.byteLength })),
          }));
          const reportCapped =
            Buffer.byteLength(result.reportMarkdown, "utf8") > this.#budget.maxLogBytes
              ? writeAndCapLog(join(result.outDir, "report.md"), result.reportMarkdown, this.#budget)
              : undefined;
          return this.#phoneResult(
            {
              ...result,
              ...(reportCapped
                ? {
                    reportMarkdown: reportCapped.text,
                    reportFile: reportCapped.logFile,
                    ...(reportCapped.truncated ? { reportTruncated: true } : {}),
                  }
                : {}),
              legs,
            },
            allShots,
            includeImages ?? false,
          );
        } catch (error) {
          if (error instanceof PhoneLimitReachedError) return jsonText({ ok: false, error: PHONE_LIMIT_ERROR }, true);
          throw error;
        } finally {
          for (const lease of leases) lease.release();
        }
      },
      true,
      true,
      () => this.#ensureRuntime(),
    );
  }
}
