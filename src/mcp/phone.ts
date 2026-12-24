import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { AgenthaulConfig, Ctx } from "../config.js";
import { raceAbort, raceResource } from "../core/abort.js";
import type { Machine } from "../core/machine.js";
import { isNotFound } from "../core/provider.js";
import { observer } from "../core/telemetry.js";
import {
  DEFAULT_SHARD_CONCURRENCY, MAX_SHARD_CONCURRENCY,
  type Phone, PhoneActStepSchema, phoneAt, phoneShard, phoneUp, type PhoneShot, phoneVerify,
  listPooledPhones, projectIsolationKey, removePooledPhone, wasPooledPhoneDeleted,
} from "../phone/index.js";
import { releasePhones, reserve } from "./slots.js";
import { jsonText, type McpToolResult, type RegisterTool, type ToolCallContext, type toolFields } from "./tools.js";

const PHONE_LIMIT_ERROR =
  "Phone limit reached. List open phones with agenthaul_phone_session (action: list), reuse one or wait.";

class PhoneLimitReachedError extends Error {}

function phoneResult(
  summary: { ok: boolean; [key: string]: unknown },
  shots: PhoneShot[],
  includeImages = true,
  field: "shots" | "screenshots" = "screenshots",
) {
  const metadata = shots.map(({ path, caption }) => ({ path, caption }));
  const result = jsonText({ ...summary, [field]: metadata }, !summary.ok);
  if (includeImages) {
    for (const { bytes } of shots) {
      result.content.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" });
    }
  }
  return result;
}

export class PhoneTools {
  #bootingPhones = 0;
  readonly #releases = new Map<string, () => void>();
  readonly #activePhones = new Map<string, Phone>();
  readonly #pooledMachines = new Map<string, Machine>();
  readonly #phoneLocks = new Map<string, Promise<void>>();
  shuttingDown = false;

  constructor(private readonly maxPhones: number | undefined) {}

  activePhoneIds(): string[] {
    return [...this.#activePhones.keys()];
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
    releasePhones([id]);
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
    for (const id of [...this.#pooledMachines.keys()]) {
      if (this.#activePhones.has(id)) continue;
      if (wasPooledPhoneDeleted(id)) {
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
    const slot = daemon ? reserve(daemon, this.maxPhones ?? 1) : undefined;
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

  async #withPhoneSlot(fn: (keep: (id: string) => void) => Promise<McpToolResult>): Promise<McpToolResult> {
    const lease = this.#acquirePhoneSlot();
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

  releasePhone(id: string) {
    removePooledPhone(id);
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
    const interactiveSchema = z.object({
      id: text,
      includeImages: z.boolean().optional(),
      logcatFailOn: strings.exactOptional(),
    });
    const phoneVerifySchema = z.object({
      flow: text.exactOptional(),
      steps: z.array(PhoneActStepSchema).exactOptional(),
      ...publishFields,
      failOn: strings.exactOptional(),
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
      includeImages: z.boolean().optional(),
      ...prepareFields,
      ...asyncFields,
    });
    const projectKey = projectIsolationKey(ctx.root);
    const listProjectPooled = () =>
      listPooledPhones({ projectKey, provider: phoneConfig.machine.provider.name }).map((p) => ({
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
        const runVerify = async (keep?: (id: string) => void, allowDynamicSlot = false) => {
          const seenMachines = new Map<string, Machine>();
          let dynamicSlot: { keep: (id: string) => void; release: () => void } | undefined;
          const effectiveKeep = (id: string) => {
            if (keep) keep(id);
            else dynamicSlot?.keep(id);
          };
          try {
            const { shots, act, ...summary } = await phoneVerify(config, ctx, {
              ...args,
              onProgress: progress.emit,
              ...job,
              onMachine: (m) => {
                seenMachines.set(m.id, m);
                job.onMachine?.(m);
              },
              resolveTrackedPhone: (id) => this.#activePhones.get(id),
              onPhoneDestroyed: (id) => this.#releaseTrackedPhone(id),
              ...(allowDynamicSlot
                ? {
                    onBeforeBoot: () => {
                      dynamicSlot = this.#acquirePhoneSlot();
                      if (!dynamicSlot) throw new PhoneLimitReachedError(PHONE_LIMIT_ERROR);
                    },
                  }
                : {}),
            });
            if (summary.pooled && summary.machineId) {
              const created = seenMachines.get(summary.machineId);
              if (created) this.#pooledMachines.set(summary.machineId, created);
              effectiveKeep(summary.machineId);
            } else if (summary.kept && summary.machineId) {
              this.#pooledMachines.delete(summary.machineId);
              effectiveKeep(summary.machineId);
            }
            return phoneResult(
              {
                ...summary,
                act: act && { ok: act.ok, completed: act.completed, ui: act.ui, error: act.error },
              },
              shots,
              args.includeImages,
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
          const projectPooled = listPooledPhones({
            projectKey,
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
    );

    const usePhone = (id: string, signal: AbortSignal, run: (phone: Phone) => Promise<McpToolResult>) =>
      this.#withPhoneLock(id, async () => {
        signal.throwIfAborted();
        const tracked = this.#activePhones.get(id);
        if (tracked) {
          observer.getStore()?.machine(tracked.machine.provider.name,id,tracked.machine.owned);
          return run(tracked);
        }
        const phone = await raceResource(phoneAt(phoneConfig, ctx, id), signal, p => p.machine.close());
        try {
          return await run(phone);
        } finally {
          await phone.machine.close();
        }
      });

    const phoneSessionSchema = z.object({
      action: z.enum(["up", "down", "list"]),
      id: text.exactOptional(),
      ...prepareFields,
      ...asyncFields,
    });
    register(
      "agenthaul_phone_session",
      "Start (`up`), list (`list`) or destroy (`down`) interactive cloud Android phones. Open phones are shared by clients of this worker until explicitly closed or the worker exits. Prefer `async: true` for `up` when booting cold or rebuilding images.",
      phoneSessionSchema,
      async (args, { progress, ...job }) => {
        if (args.action === "list") {
          return jsonText({ ok: true, ids: this.activePhoneIds(), booting: this.#bootingPhones, pooled: listProjectPooled() });
        }
        if (args.action === "up") {
          return this.#withPhoneSlot(async keep => {
            progress.emit("Booting cloud phone...");
            const phone = await phoneUp(phoneConfig, ctx, { ...args, ...job });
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
            this.releasePhone(id);
            releasePhones([id]);
            return jsonText({ ok: true, action: "down", id });
          });
        } catch (error) {
          if (isNotFound(error)) {
            const tracked = this.#releases.has(id) || this.#activePhones.has(id);
            this.releasePhone(id);
            releasePhones([id]);
            if (tracked) return jsonText({ ok: true, action: "down", id });
          }
          throw error;
        }
      },
      true,
    );

    const runInteractive = (
      args: z.infer<typeof interactiveSchema>,
      { progress, signal }: ToolCallContext,
      field: "shots" | "screenshots",
      run: (phone: Phone) => Promise<{ ok: boolean; shots: PhoneShot[]; error?: string }>,
    ) => usePhone(args.id, signal, async phone => {
      const { shots, ...result } = await run(phone);
      if (!args.logcatFailOn?.length) return phoneResult(result, shots, args.includeImages, field);
      progress.emit("Checking React Native logcat...");
      const logcat = await raceAbort(phone.readLogs(args.logcatFailOn), signal);
      const hits = logcat.hits.length;
      const errors = [result.error, hits ? `Found ${hits} logcat line(s) matching logcatFailOn.` : undefined];
      return phoneResult({
        ...result, logcat, ok: result.ok && !hits, error: errors.filter(Boolean).join(" ") || undefined,
      }, shots, args.includeImages, field);
    });

    register(
      "agenthaul_phone_act",
      "Run a batch of UI/adb/screenshot steps on an open cloud Android phone, returning the latest UI tree and inline PNG screenshots.",
      interactiveSchema.extend({ steps: z.array(PhoneActStepSchema).min(1) }),
      async (args, call) => runInteractive(args, call, "shots", async phone => {
        call.progress.emit(`Running ${args.steps.length} step(s) on phone ${args.id}...`);
        return phone.act(args.steps);
      }),
    );
    register(
      "agenthaul_phone_maestro",
      "Run a Maestro flow or suite on an open cloud Android phone session, returning captured screenshots inline and optional logcat checks. Prefer `async: true` for multi-flow suites.",
      interactiveSchema.extend({ flow: text.exactOptional(), out: text.exactOptional(), ...asyncFields }),
      async (args, call) => runInteractive(args, call, "screenshots", async phone => {
        call.progress.emit(`Running Maestro flows${args.flow ? ` (${args.flow})` : ""} on phone ${args.id}...`);
        const outDir = args.out ? resolve(ctx.root, args.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-maestro-"));
        mkdirSync(outDir, { recursive: true });
        const maestro = await raceAbort(phone.maestro(args.flow, outDir), call.signal);
        const shots = maestro.files.map(path => ({ path, bytes: readFileSync(path) }));
        const ok = maestro.code === 0;
        return {
          ok, id: args.id, outDir, maestro, shots,
          ...(!ok && { error: `Maestro exited with code ${maestro.code ?? "null"}.` }),
        };
      }),
      true,
    );

    const phoneShardSchema = z.object({
      flow: text.exactOptional().describe("Maestro flow directory or single flow file (relative to repo root)."),
      flows: z.array(text).min(1).exactOptional().describe("Explicit list of Maestro flow files to shard."),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(MAX_SHARD_CONCURRENCY)
        .exactOptional()
        .describe(`Maximum concurrent cloud phones (1..${MAX_SHARD_CONCURRENCY}, default ${DEFAULT_SHARD_CONCURRENCY}).`),
      snapshot: text
        .exactOptional()
        .describe("Optional named snapshot / Quick Boot snapshot to restore on every leg."),
      legTimeoutSeconds: z
        .number()
        .int()
        .positive()
        .exactOptional()
        .describe("Optional per-leg timeout in seconds (timed-out legs fail in isolation)."),
      pr: z.number().int().positive().exactOptional(),
      sink: text.exactOptional(),
      title: text.exactOptional(),
      prefix: text.exactOptional(),
      failOn: z.array(text).exactOptional(),
      out: text.exactOptional(),
      includeImages: z.boolean().optional(),
      ...prepareFields,
      ...asyncFields,
    });

    register(
      "agenthaul_phone_shard",
      "Shard a Maestro flow suite across multiple parallel cloud Android phones (one flow per phone) with a concurrency cap, failure isolation, guaranteed teardown, cost visibility, and a merged report. Prefer `async: true`.",
      phoneShardSchema,
      async (args, { progress, ...job }) => {
        const requestedConcurrency = args.concurrency ?? DEFAULT_SHARD_CONCURRENCY;
        const effectiveConcurrency =
          this.maxPhones !== undefined ? Math.min(requestedConcurrency, this.maxPhones) : requestedConcurrency;
        if (effectiveConcurrency < 1) {
          return jsonText({ ok: false, error: PHONE_LIMIT_ERROR }, true);
        }
        const { legTimeoutSeconds, includeImages, ...rest } = args;
        const result = await phoneShard(config, ctx, {
          ...rest,
          concurrency: effectiveConcurrency,
          ...(legTimeoutSeconds !== undefined ? { legTimeoutMs: legTimeoutSeconds * 1000 } : {}),
          onProgress: progress.emit,
          ...job,
        });
        const allShots = result.legs.flatMap((leg) => leg.shots);
        const legs = result.legs.map(({ shots, ...leg }) => ({
          ...leg,
          shots: shots.map(({ path, caption }) => ({ path, caption })),
        }));
        return phoneResult(
          {
            ...result,
            legs,
          },
          allShots,
          includeImages ?? false,
        );
      },
      true,
    );
  }
}
