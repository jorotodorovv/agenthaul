import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AgenthaulConfig,
  type CostPreflightEstimate,
  type Ctx,
  DEFAULT_ESTIMATED_MINUTES,
  raceAbort,
  raceResource,
  throwIfAborted,
  errorMessage,
  log,
  type Machine,
  type MachinePreflightEstimate,
  isNotFound,
  jobSummary,
  markdownTable,
  preflightCost,
  publishPrReport,
  upload,
  type Artifact,
  type Published,
  localSink,
  type Sink,
  type UsageConfig,
  withEffectiveUsagePolicy,
} from "../host.js";
import type { PhoneConfig } from "../config.js";
import {
  claimExplicitPhone,
  claimPooledPhone,
  destroyRetiredPhones,
  PROJECT_LABEL,
  registerPooledPhone,
  releasePooledPhone,
  releaseRetirementClaim,
  REUSABLE_LABEL,
  reuseBounds,
} from "./ledger.js";
import { removePooledPhone } from "../store/pool.js";
import type { PooledPhone } from "./types.js";
import { phoneProgress, timed } from "../timing/stages.js";
import type { DevicePlatform, MobileDevice } from "../platform.js";
import { attachDevice, prepareDevice, startDevice } from "../lifecycle/session.js";
import { resolveNamedSnapshot } from "../lifecycle/snapshot-library.js";
import type { Phone } from "../android/device.js";
import type { PhoneActResult, PhoneActStep, PhoneActStepEvent, PhoneShot } from "../types.js";

export interface PhoneVerifyOptions<D extends MobileDevice = Phone> {
  /** Maestro flow file or directory (relative to repo root). */
  flow?: string;
  /** Optional batched `phone.act` steps to execute before Maestro (or standalone when `flow` is omitted). */
  steps?: readonly PhoneActStep[];
  /** Pull request number to comment uploaded screenshots on. */
  pr?: number;
  /** Sink name from `sinks` (defaults to `"default"` when `pr` is set). */
  sink?: string;
  /** Markdown table title when publishing. Default `"Screenshots"`. */
  title?: string;
  /** Upload prefix when publishing. Default `pr-<n>` when `pr` is set, else `"uploads"`. */
  prefix?: string;
  /** Substrings in React Native logcat that fail verification. */
  failOn?: readonly string[];
  /** Local output directory for screenshots and Maestro artifacts. Default: a temporary directory. */
  out?: string;
  /** Skip `phone.prepare` hook even when configured. Default false. */
  skipPrepare?: boolean;
  /** Keep the phone VM running when verification fails instead of destroying it (useful for debugging selectors). Default false. */
  keepOnFailure?: boolean;
  /** Opt-in: reuse a healthy idle phone from this trusted project's bounded pool (or boot one into the pool). Default false (disposable). */
  reusePhone?: boolean;
  /** Opt-in: explicitly reuse a specific running phone VM belonging to this trusted project. */
  phoneId?: string;
  /** Optional isolation scope tag for `reusePhone` (e.g. a PR or workflow group). Default `"default"`. */
  reuseScope?: string;
  /** Keep a newly booted phone alive in the reusable pool after verification succeeds too. Implied by `reusePhone: true`. */
  keepPhone?: boolean;
  /** Optional named snapshot to restore (`<name>` or `<name>@<version>`, e.g. `logged-in` or `logged-in@2`). */
  snapshot?: string;
  /** Optional key-value arguments forwarded to `phone.prepare(phone, { ...ctx, args })`. */
  args?: Record<string, string>;
  /** Sinks map used when `config` is a `PhoneConfig` instead of an `AgenthaulConfig`. */
  sinks?: Record<string, Sink>;
  /** Usage/cost preflight policy override (defaults to `config.usage` or active scoped policy). */
  usage?: UsageConfig;
  /** Explicit approval when estimated cost exceeds `usage.confirmAboveUsd` (`--yes` / `--approve-cost`). */
  approveCost?: boolean;
  /** Optional stage progress callback (used by MCP `notifications/progress`). */
  onProgress?: (message: string) => void;
  /** Optional per-step callback for `steps` executed via `phone.act`. */
  onStep?: (event: PhoneActStepEvent) => void;
  /** Optional live screenshot callback invoked as screenshots are captured. */
  onShot?: (shot: PhoneShot) => void;
  /** Abort verification early and destroy the VM (ignoring `keepOnFailure`). */
  signal?: AbortSignal;
  /** Called as soon as an ephemeral machine is acquired so callers can track it for shutdown cleanup. */
  onMachine?: (machine: Machine) => void;
  /** Internal hook for MCP workers to reuse an already-tracked Phone instance by ID. */
  resolveTrackedPhone?: (id: string) => D | undefined;
  /** Internal hook invoked right before booting a new VM when pool reuse falls back to a fresh boot. */
  onBeforeBoot?: () => void;
  /** Internal hook invoked whenever verification confirms a VM was destroyed (even before throwing). */
  onPhoneDestroyed?: (id: string) => void;
}

export interface PhoneVerifyResult {
  /** Correlates this run with the local phone timing log. */
  runId?: string;
  ok: boolean;
  outDir: string;
  /** Set when the phone VM remains running after verification (`kept`, `reused`, or `pooled`). */
  machineId?: string;
  /** True when the phone VM was kept running because verification failed with `keepOnFailure`. */
  kept?: boolean;
  /** True when this verification reused an already-running phone instead of booting a fresh VM. */
  reused?: boolean;
  /** True when the phone VM was returned healthy and reset to the reusable pool for subsequent opted-in verifications. */
  pooled?: boolean;
  act?: PhoneActResult;
  maestro?: { code: number | null; files: string[] };
  logcat?: { text: string; hits: string[] };
  shots: PhoneShot[];
  published?: Published[];
  prCommentUrl?: string;
  prArtifactUrl?: string;
  preflight?: CostPreflightEstimate;
  error?: string;
}

function resolvePhoneAndSinks(
  config: PhoneConfig | AgenthaulConfig,
  optionsSinks?: Record<string, Sink>,
  optionsUsage?: UsageConfig,
): { phoneConfig: PhoneConfig; sinks: Record<string, Sink> | undefined; usage: UsageConfig | undefined } {
  if ("machine" in config) {
    return { phoneConfig: config, sinks: optionsSinks, usage: optionsUsage };
  }
  if (!config.phone) {
    throw new Error("Missing phone config (phone: {...} in agenthaul.config.ts).");
  }
  return { phoneConfig: config.phone, sinks: optionsSinks ?? config.sinks, usage: optionsUsage ?? config.usage };
}

interface AcquiredPhone<D extends MobileDevice> {
  phone: D;
  reused: boolean;
  pooled: boolean;
  explicit: boolean;
  leaseId?: string;
  entry?: PooledPhone;
  tracked: boolean;
}

async function acquireForVerify<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  phoneConfig: PhoneConfig,
  ctx: Ctx,
  options: PhoneVerifyOptions<D>,
  preflight?: MachinePreflightEstimate,
): Promise<AcquiredPhone<D>> {
  const { signal, onMachine, phoneId, reusePhone, keepPhone, reuseScope, resolveTrackedPhone } = options;
  const wantPool = Boolean(reusePhone || keepPhone);

  const resolvedNamed = options.snapshot ? resolveNamedSnapshot(phoneConfig, ctx, options.snapshot) : undefined;
  const canReuseNamedSnapshot = !resolvedNamed || Boolean(resolvedNamed.quickBoot);
  if (phoneId && resolvedNamed && !canReuseNamedSnapshot) {
    throw new Error(
      `Disk-only snapshot "${resolvedNamed.name}@${resolvedNamed.version}" cannot be restored onto an existing phone (${phoneId}); omit phoneId to boot a fresh VM from the snapshot.`,
    );
  }

  // Default disposable flow (or disk-only named snapshot, which cannot restore its baseline onto a cleared pooled phone):
  // boot a fresh VM (including prepare), destroy when done.
  if ((!phoneId && !wantPool) || !canReuseNamedSnapshot) {
    phoneProgress(options.snapshot ? `Restoring cloud phone from snapshot "${options.snapshot}"...` : "Booting cloud phone...");
    const phone = await startDevice(platform, phoneConfig, ctx, {
      ...(options.skipPrepare !== undefined ? { skipPrepare: options.skipPrepare } : {}),
      ...(options.args !== undefined ? { args: options.args } : {}),
      ...(resolvedNamed ? { snapshot: `${resolvedNamed.name}@${resolvedNamed.version}` } : {}),
      ...(preflight !== undefined ? { preflight } : {}),
      ...(options.usage !== undefined ? { usage: options.usage } : {}),
      ...(options.approveCost !== undefined ? { approveCost: options.approveCost } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(onMachine !== undefined ? { onMachine } : {}),
    });
    return { phone, reused: false, pooled: false, explicit: false, tracked: false };
  }

  const snapshotCriteriaSlug = resolvedNamed
    ? `named:${resolvedNamed.name}@${resolvedNamed.version}:${resolvedNamed.snapshotId}`
    : undefined;
  const criteria = platform.poolCriteria(phoneConfig, ctx, reuseScope ?? "default", snapshotCriteriaSlug);
  const bounds = reuseBounds(phoneConfig);

  // Explicit phoneId reuse: require an existing managed pool record in this shared ledger,
  // enforce project/scope/AVD/snapshot/SDK/expiry checks, acquire exclusive lease, health-check, and reset state.
  if (phoneId) {
    const existingTracked = resolveTrackedPhone?.(phoneId);
    const claimed = await timed("phone reuse", () => claimExplicitPhone(phoneId, criteria), () => ({ reason: "reused" }));
    let phone: D | undefined;
    let tracked = false;
    try {
      if (existingTracked) {
        phone = existingTracked;
        tracked = true;
      } else {
        phone = await raceResource(attachDevice(platform, phoneConfig, ctx, phoneId), signal, (p) => p.machine.close());
      }
      const currentPhone = phone;
      const health = await raceAbort(
        timed("phone health", () => currentPhone.healthCheck(), (h) => ({ failed: !h.ok, ...(h.ok ? {} : { reason: "unhealthy" as const }) })),
        signal,
      );
      if (!health.ok) {
        throw new Error(`Phone ${phoneId} is unhealthy (${health.reason ?? "unknown"}) and cannot be reused.`);
      }
      if (resolvedNamed?.quickBoot) {
        if (!currentPhone.restoreQuickBootSnapshot) {
          throw new Error(
            `Phone ${phoneId} does not support restoring Quick Boot snapshot "${resolvedNamed.name}@${resolvedNamed.version}" in place.`,
          );
        }
        const qbName = resolvedNamed.quickBoot;
        const restoreQb = currentPhone.restoreQuickBootSnapshot.bind(currentPhone);
        await raceAbort(timed("Quick Boot", () => restoreQb(qbName)), signal);
        const restoredHealth = await raceAbort(
          timed("phone health", () => currentPhone.healthCheck(), (h) => ({ failed: !h.ok, ...(h.ok ? {} : { reason: "unhealthy" as const }) })),
          signal,
        );
        if (!restoredHealth.ok) {
          throw new Error(`Phone ${phoneId} is unhealthy after restoring snapshot "${resolvedNamed.name}@${resolvedNamed.version}" (${restoredHealth.reason ?? "unknown"}).`);
        }
      } else {
        await raceAbort(timed("phone reset", () => currentPhone.resetState()), signal);
      }
      await raceAbort(currentPhone.installConfiguredApp(), signal);
      return {
        phone: currentPhone,
        reused: true,
        pooled: claimed.entry.managed,
        explicit: true,
        leaseId: claimed.leaseId,
        entry: claimed.entry,
        tracked,
      };
    } catch (error) {
      const released = releasePooledPhone(phoneId, claimed.leaseId, { retire: claimed.entry.managed });
      if (released.shouldDestroy) {
        const removeOpts = released.retiringOwnerId !== undefined ? { retiringOwnerId: released.retiringOwnerId } : {};
        if (phone) {
          try {
            await phone.machine.destroy();
            removePooledPhone(phoneId, removeOpts);
            options.onPhoneDestroyed?.(phoneId);
          } catch (destroyError) {
            if (isNotFound(destroyError)) {
              removePooledPhone(phoneId, removeOpts);
              options.onPhoneDestroyed?.(phoneId);
            } else {
              if (released.retiringOwnerId !== undefined) releaseRetirementClaim(phoneId, released.retiringOwnerId);
              log(`Could not destroy retired explicit phone ${phoneId}: ${errorMessage(destroyError)}`);
            }
          }
        } else {
          const entryToDestroy = released.entry ?? {
            ...claimed.entry,
            ...(released.retiringOwnerId !== undefined ? { retiringOwnerId: released.retiringOwnerId } : {}),
          };
          const destroyedIds = await destroyRetiredPhones(phoneConfig, [entryToDestroy]);
          for (const id of destroyedIds) options.onPhoneDestroyed?.(id);
        }
      } else if (phone && !tracked) {
        await phone.machine.close().catch(() => {});
      }
      throw error;
    }
  }

  // Opt-in pool reuse: try healthy idle phone(s) from this trusted project first.
  if (reusePhone) {
    for (;;) {
      throwIfAborted(signal);
      const { claimed, retired } = claimPooledPhone(criteria);
      if (retired.length) {
        const destroyedIds = await destroyRetiredPhones(phoneConfig, retired);
        for (const id of destroyedIds) options.onPhoneDestroyed?.(id);
      }
      if (!claimed) break;

      const candidateId = claimed.entry.machineId;
      let phone: D | undefined;
      let tracked = false;
      const retireCandidate = async () => {
        const released = releasePooledPhone(candidateId, claimed.leaseId, { retire: true });
        if (!released.shouldDestroy) return;
        const removeOpts = released.retiringOwnerId !== undefined ? { retiringOwnerId: released.retiringOwnerId } : {};
        if (phone) {
          try {
            await phone.machine.destroy();
            removePooledPhone(candidateId, removeOpts);
            options.onPhoneDestroyed?.(candidateId);
          } catch (destroyError) {
            if (isNotFound(destroyError)) {
              removePooledPhone(candidateId, removeOpts);
              options.onPhoneDestroyed?.(candidateId);
            } else {
              if (released.retiringOwnerId !== undefined) releaseRetirementClaim(candidateId, released.retiringOwnerId);
              log(`Could not destroy retired pooled phone ${candidateId}: ${errorMessage(destroyError)}`);
            }
          }
        } else {
          const entryToDestroy = released.entry ?? {
            ...claimed.entry,
            ...(released.retiringOwnerId !== undefined ? { retiringOwnerId: released.retiringOwnerId } : {}),
          };
          const destroyedIds = await destroyRetiredPhones(phoneConfig, [entryToDestroy]);
          for (const id of destroyedIds) options.onPhoneDestroyed?.(id);
        }
      };

      try {
        const existing = resolveTrackedPhone?.(candidateId);
        if (existing) {
          phone = existing;
          tracked = true;
        } else {
          phone = await raceResource(attachDevice(platform, phoneConfig, ctx, candidateId), signal, (p) => p.machine.close());
        }
        const currentPhone = phone;
        const health = await raceAbort(
          timed("phone health", () => currentPhone.healthCheck(), (h) => ({ failed: !h.ok, ...(h.ok ? {} : { reason: "unhealthy" as const }) })),
          signal,
        );
        if (!health.ok) {
          log(`Retiring unhealthy pooled phone ${candidateId} (${health.reason ?? "unhealthy"}).`);
          await retireCandidate();
          continue;
        }
        if (resolvedNamed?.quickBoot) {
          if (!currentPhone.restoreQuickBootSnapshot) {
            log(`Retiring pooled phone ${candidateId}: platform does not support restoring Quick Boot snapshot in place.`);
            await retireCandidate();
            continue;
          }
          const qbName = resolvedNamed.quickBoot;
          const restoreQb = currentPhone.restoreQuickBootSnapshot.bind(currentPhone);
          await raceAbort(timed("Quick Boot", () => restoreQb(qbName)), signal);
          const restoredHealth = await raceAbort(
            timed("phone health", () => currentPhone.healthCheck(), (h) => ({ failed: !h.ok, ...(h.ok ? {} : { reason: "unhealthy" as const }) })),
            signal,
          );
          if (!restoredHealth.ok) {
            log(`Retiring pooled phone ${candidateId}: unhealthy after restoring snapshot "${resolvedNamed.name}@${resolvedNamed.version}" (${restoredHealth.reason ?? "unhealthy"}).`);
            await retireCandidate();
            continue;
          }
        } else {
          await raceAbort(timed("phone reset", () => currentPhone.resetState()), signal);
        }
        await raceAbort(currentPhone.installConfiguredApp(), signal);
        await timed("phone reuse", () => Promise.resolve(), () => ({ reason: "reused" }));
        return {
          phone: currentPhone,
          reused: true,
          pooled: true,
          explicit: false,
          leaseId: claimed.leaseId,
          entry: claimed.entry,
          tracked,
        };
      } catch (error) {
        if (signal?.aborted) {
          await retireCandidate();
          throw error;
        }
        log(`Pooled phone ${candidateId} failed reuse checks (${errorMessage(error)}); retiring and trying another.`);
        await retireCandidate();
      }
    }
  }

  // No reusable phone available: reserve capacity (when caller enforces slots), boot a new phone, and register it.
  options.onBeforeBoot?.();
  phoneProgress("Booting reusable cloud phone...");
  await timed("phone reuse", () => Promise.resolve(), () => ({ reason: "booted" }));
  const phone = await startDevice(platform, phoneConfig, ctx, {
    skipPrepare: true,
    ...(resolvedNamed ? { snapshot: `${resolvedNamed.name}@${resolvedNamed.version}` } : {}),
    lifetimeMinutes: bounds.lifetimeMinutes,
    labels: {
      [PROJECT_LABEL]: criteria.projectKey,
      [REUSABLE_LABEL]: "1",
    },
    ...(preflight !== undefined ? { preflight } : {}),
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
    ...(options.approveCost !== undefined ? { approveCost: options.approveCost } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(onMachine !== undefined ? { onMachine } : {}),
  });
  let registered: { entry: PooledPhone; leaseId: string };
  try {
    registered = registerPooledPhone(phone.machine.id, criteria, bounds, { createdAt: phone.machine.startedAt });
  } catch (regError) {
    try {
      await phone.machine.destroy();
      options.onPhoneDestroyed?.(phone.machine.id);
    } catch (destroyError) {
      if (isNotFound(destroyError)) {
        options.onPhoneDestroyed?.(phone.machine.id);
      } else {
        log(`WARNING: Failed to destroy phone VM ${phone.machine.id} after pool registration failure: ${errorMessage(destroyError)}.`);
      }
    }
    throw regError;
  }
  return {
    phone,
    reused: false,
    pooled: true,
    explicit: false,
    leaseId: registered.leaseId,
    entry: registered.entry,
    tracked: false,
  };
}

export async function verifyDevice<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  config: PhoneConfig | AgenthaulConfig,
  ctx: Ctx,
  options: PhoneVerifyOptions<D>,
): Promise<PhoneVerifyResult> {
  const { signal } = options;
  throwIfAborted(signal);
  const { phoneConfig, sinks, usage } = resolvePhoneAndSinks(config, options.sinks, options.usage);

  return withEffectiveUsagePolicy(usage, async () => {
    return verifyDeviceScoped(platform, phoneConfig, sinks, usage, ctx, options);
  });
}

async function verifyDeviceScoped<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  phoneConfig: PhoneConfig,
  sinks: Record<string, Sink> | undefined,
  usage: UsageConfig | undefined,
  ctx: Ctx,
  options: PhoneVerifyOptions<D>,
): Promise<PhoneVerifyResult> {
  const { signal } = options;

  const wantPublish = options.pr !== undefined || options.sink !== undefined;
  let sink: Sink | undefined;
  if (wantPublish) {
    const sinkName = options.sink ?? "default";
    sink = sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(ctx.root, "agenthaul-published") }) : undefined);
    if (!sink) throw new Error(`No sink named ${sinkName} in the config.`);
  }

  const lifetimeMinutes = "lifetimeMinutes" in phoneConfig.machine && phoneConfig.machine.lifetimeMinutes
    ? phoneConfig.machine.lifetimeMinutes
    : 60;
  const preflight = preflightCost({
    provider: phoneConfig.machine.provider.name,
    purpose: "phone",
    fallbackMinutes: Math.min(lifetimeMinutes, DEFAULT_ESTIMATED_MINUTES.phone ?? 8),
    ...(options.approveCost !== undefined ? { approved: options.approveCost } : {}),
    ...(usage !== undefined ? { config: usage } : {}),
  });
  const outDir = options.out ? resolve(options.out) : mkdtempSync(join(tmpdir(), "agenthaul-phone-verify-"));
  mkdirSync(outDir, { recursive: true });

  const acquired = await acquireForVerify(
    platform,
    phoneConfig,
    ctx,
    usage !== undefined && options.usage === undefined ? { ...options, usage } : options,
    preflight,
  );
  const { phone, reused, explicit, tracked } = acquired;
  const effectivePreflight = phone.machine.preflight ?? preflight;
  phoneProgress(`Phone ready (${phone.machine.id}${reused ? ", reused" : ""})`);

  let verified = false;
  let keptForReuse = false;
  let shouldDestroyInFinally = !acquired.pooled && !explicit;
  let completedOk = false;
  let resultPayload: PhoneVerifyResult | undefined;

  try {
    // Reused or newly pooled phones skipped `prepare` during acquisition so state resets happen first.
    if (acquired.pooled || explicit) {
      await prepareDevice(platform, phoneConfig, phone, ctx, options);
    }

    let ok = true;
    const errors: string[] = [];
    const shots: PhoneShot[] = [];
    const seenPaths = new Set<string>();

    let act: PhoneActResult | undefined;
    const steps = options.steps;
    if (steps?.length) {
      throwIfAborted(signal);
      phoneProgress(`Running ${steps.length} phone act step(s)...`);
      act = await raceAbort(
        timed(
          "actions",
          () =>
            phone.act(steps, {
              outDir,
              ...(options.onStep ? { onStep: options.onStep } : {}),
              ...(options.onShot ? { onShot: (shot) => options.onShot?.(shot) } : {}),
            }),
          (r) => ({ failed: !r.ok }),
        ),
        signal,
      );
      for (const shot of act.shots) {
        if (!seenPaths.has(shot.path)) {
          seenPaths.add(shot.path);
          shots.push(shot);
        }
      }
      if (!act.ok) {
        ok = false;
        errors.push(act.error ?? "Phone act steps failed.");
      }
    }

    let maestro: { code: number | null; files: string[] } | undefined;
    const defaultMaestroPath = resolve(ctx.root, phoneConfig.maestro?.dir ?? ".maestro");
    const shouldRunMaestro =
      ok &&
      (options.flow !== undefined ||
        (!options.steps?.length && (phoneConfig.maestro !== undefined || existsSync(defaultMaestroPath))));
    if (shouldRunMaestro) {
      throwIfAborted(signal);
      phoneProgress("Running Maestro flows...");
      maestro = await raceAbort(phone.maestro(options.flow, outDir), signal);
      for (const file of maestro.files) {
        if (!seenPaths.has(file)) {
          seenPaths.add(file);
          const shot: PhoneShot = { path: file, bytes: new Uint8Array(readFileSync(file)) };
          shots.push(shot);
          options.onShot?.(shot);
        }
      }
      if (maestro.code !== 0) {
        ok = false;
        errors.push(`Maestro exited with code ${maestro.code ?? "null"}.`);
      }
    }

    let logcat: { text: string; hits: string[] } | undefined;
    if (options.failOn?.length) {
      throwIfAborted(signal);
      phoneProgress("Checking React Native logcat...");
      logcat = await raceAbort(timed("logcat", () => phone.readLogs(options.failOn), (r) => ({ failed: r.hits.length > 0 })), signal);
      if (logcat.hits.length) {
        ok = false;
        errors.push(`Found ${logcat.hits.length} logcat line(s) matching failOn.`);
      }
    }

    let published: Published[] | undefined;
    let prCommentUrl: string | undefined;
    let prArtifactUrl: string | undefined;
    if (sink && shots.length > 0) {
      throwIfAborted(signal);
      phoneProgress(`Publishing ${shots.length} screenshot(s)...`);
      const artifacts: Artifact[] = shots.map((s) => ({
        file: s.path,
        ...(s.caption !== undefined ? { description: s.caption } : {}),
      }));
      const prefix = options.prefix ?? (options.pr !== undefined ? `pr-${options.pr}` : "uploads");
      const pr = options.pr;
      published = await raceAbort(
        timed("publish", () => upload(sink, artifacts, prefix, pr !== undefined ? { pr } : undefined)),
        signal,
      );
      const table = markdownTable(published, options.title ?? "Screenshots");
      if (pr !== undefined) {
        throwIfAborted(signal);
        const report = await raceAbort(
          timed(sink.publishPr ? "PR artifact" : "PR comment", () =>
            publishPrReport(sink, {
              pr,
              body: table,
              ...(options.title !== undefined ? { title: options.title } : {}),
            }),
          ),
          signal,
        );
        if (report.kind === "artifact") {
          prArtifactUrl = report.url;
          log(`Published PR artifact: ${prArtifactUrl}`);
        } else {
          prCommentUrl = report.url;
          log(`Commented: ${prCommentUrl}`);
        }
      }
      if (jobSummary(table)) log("Added to the GitHub job summary.");
    }

    verified = ok;
    completedOk = true;
    const keptOnFailure = Boolean(options.keepOnFailure && !ok);
    resultPayload = {
      ok,
      outDir,
      ...(keptOnFailure ? { kept: true, machineId: phone.machine.id } : {}),
      ...(reused ? { reused: true } : {}),
      ...(act !== undefined ? { act } : {}),
      ...(maestro !== undefined ? { maestro } : {}),
      ...(logcat !== undefined ? { logcat } : {}),
      shots,
      ...(published !== undefined ? { published } : {}),
      ...(prCommentUrl !== undefined ? { prCommentUrl } : {}),
      ...(prArtifactUrl !== undefined ? { prArtifactUrl } : {}),
      preflight: effectivePreflight,
      ...(errors.length ? { error: errors.join(" ") } : {}),
    };
  } finally {
    const aborted = Boolean(signal?.aborted);
    let retiringOwnerId: string | undefined;
    if (options.keepOnFailure && !verified && !aborted) {
      shouldDestroyInFinally = false;
      if (acquired.leaseId) removePooledPhone(phone.machine.id, { deleted: false });
      if (!tracked) await timed("keep phone", () => phone.machine.close());
      phoneProgress(`Keeping cloud phone (${phone.machine.id}) running after verification failure.`);
      log(
        `Keeping phone VM ${phone.machine.id} running (--keep-on-failure). Inspect with \`agenthaul phone ui ${phone.machine.id}\` and delete with \`agenthaul phone down ${phone.machine.id}\`.`,
      );
    } else if ((acquired.pooled || explicit) && !aborted) {
      // Scrub app/session/browser/clipboard/logcat state before returning the phone so credentials never sit idle.
      let resetOk = false;
      try {
        await timed("phone reset", () => phone.resetState());
        resetOk = true;
      } catch (resetError) {
        log(`Post-verification state reset failed on ${phone.machine.id} (${errorMessage(resetError)}); retiring phone.`);
      }

      if (!resetOk) {
        if (acquired.leaseId) {
          const released = releasePooledPhone(phone.machine.id, acquired.leaseId, { retire: true });
          retiringOwnerId = released.retiringOwnerId;
          shouldDestroyInFinally = released.shouldDestroy;
        } else {
          shouldDestroyInFinally = true;
        }
      } else if (acquired.leaseId) {
        const released = releasePooledPhone(phone.machine.id, acquired.leaseId, { incrementReuse: true });
        if (released.shouldDestroy) {
          log(`Retiring pooled phone ${phone.machine.id} (reached reuse or lifetime limit).`);
          retiringOwnerId = released.retiringOwnerId;
          shouldDestroyInFinally = true;
        } else {
          keptForReuse = acquired.pooled;
          if (!tracked) await phone.machine.close();
        }
      } else if (!tracked) {
        await phone.machine.close();
      }
    } else {
      if (acquired.leaseId) {
        const released = releasePooledPhone(phone.machine.id, acquired.leaseId, { retire: acquired.pooled });
        retiringOwnerId = released.retiringOwnerId;
        shouldDestroyInFinally = released.shouldDestroy;
      } else {
        shouldDestroyInFinally = !explicit || acquired.pooled;
      }
      if (!shouldDestroyInFinally && !tracked) {
        await phone.machine.close().catch(() => {});
      }
    }

    if (shouldDestroyInFinally) {
      phoneProgress(`Destroying cloud phone (${phone.machine.id})...`);
      const removeOpts = retiringOwnerId !== undefined ? { retiringOwnerId } : {};
      try {
        await timed("cleanup", () => phone.machine.destroy());
        removePooledPhone(phone.machine.id, removeOpts);
        options.onPhoneDestroyed?.(phone.machine.id);
      } catch (destroyError) {
        if (isNotFound(destroyError)) {
          removePooledPhone(phone.machine.id, removeOpts);
          options.onPhoneDestroyed?.(phone.machine.id);
        } else {
          if (retiringOwnerId !== undefined) releaseRetirementClaim(phone.machine.id, retiringOwnerId);
          log(
            `WARNING: Failed to destroy phone VM ${phone.machine.id}: ${errorMessage(destroyError)}. Run \`agenthaul phone down ${phone.machine.id}\` or \`agenthaul reap\`.`,
          );
        }
      }
    }
  }

  if (completedOk && resultPayload) {
    if (keptForReuse) {
      resultPayload.pooled = true;
      resultPayload.machineId = phone.machine.id;
    } else if (explicit && !shouldDestroyInFinally) {
      resultPayload.machineId = phone.machine.id;
    }
    return resultPayload;
  }
  throw new Error("Verification ended without a result.");
}
