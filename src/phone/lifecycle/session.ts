import {
  type Ctx,
  raceAbort,
  raceResource,
  throwIfAborted,
  errorMessage,
  acquire,
  AGENTHAUL_LABEL,
  attach,
  isPersistent,
  type Machine,
  isNotFound,
  ProviderError,
  log,
} from "../host.js";
import type { PhoneConfig } from "../config.js";
import { listPooledPhones, PROJECT_LABEL, projectIsolationKey } from "../pool/ledger.js";
import type { PooledPhone } from "../pool/types.js";
import { namedSnapshotHealthKey, namedSnapshotSlug, quarantineNamedSnapshot, resolveNamedSnapshot } from "./snapshot-library.js";
import { recordQuickBootSuccess } from "./snapshot-health.js";
import { timed } from "../timing/stages.js";
import type { DevicePlatform, MobileDevice } from "../platform.js";
import type { PhoneUpOptions } from "../types.js";

const preTestBootFailures = new WeakSet<object>();

function markPreTestBootFailure(error: unknown): void {
  if (error !== null && typeof error === "object") {
    preTestBootFailures.add(error);
  }
}

export function isPreTestBootFailure(error: unknown): boolean {
  return error !== null && typeof error === "object" && preTestBootFailures.has(error);
}

function isRetryableAcquireError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.code !== "not_found" && error.code !== "quota" && error.code !== "unsupported" && error.code !== "invalid";
  }
  const msg = errorMessage(error);
  return !/monthly budget exhausted|concurrent .* limit reached/i.test(msg);
}

export async function startDevice<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  config: PhoneConfig,
  ctx: Ctx,
  options: PhoneUpOptions,
): Promise<D> {
  const { signal, onMachine, snapshot: namedSnapshotRef } = options;
  throwIfAborted(signal);
  if (isPersistent(config.machine)) throw new Error("The phone needs an ephemeral machine spec (from + lifetimeMinutes).");
  const resolvedNamedSnapshot = namedSnapshotRef ? resolveNamedSnapshot(config, ctx, namedSnapshotRef) : undefined;
  const explicitFrom = config.machine.from;
  const usesConfiguredImage = !resolvedNamedSnapshot && Boolean(config.image && (!explicitFrom || explicitFrom === config.image.snapshot));
  let resolvedSnapshot: { id: string; label: string } | undefined;
  if (usesConfiguredImage && config.image) {
    resolvedSnapshot = await platform.ensureImage(config, ctx, {
      onlyIfStale: true,
      auto: config.image.autoRebuild ?? false,
      ...(signal !== undefined ? { signal } : {}),
      ...(onMachine !== undefined ? { onMachine } : {}),
    });
  }
  // Boot directly from the resolved immutable snapshot ID when using `config.image` so health
  // accounting always matches the exact snapshot booted (even if the slug moves or rollback failed).
  // If a concurrent refresh replaced and deleted that ID before VM creation, re-resolve once.
  const lifetimeMinutes = options.lifetimeMinutes ?? config.machine.lifetimeMinutes ?? 60;
  const labels = {
    ...config.machine.labels,
    [PROJECT_LABEL]: projectIsolationKey(ctx.root),
    ...options.labels,
  };
  const makeSpec = (from: string | undefined) => ({
    ...config.machine,
    ...(from !== undefined ? { from } : {}),
    labels,
    lifetimeMinutes,
  });
  const initialFrom = resolvedNamedSnapshot
    ? resolvedNamedSnapshot.snapshotId
    : usesConfiguredImage
      ? (resolvedSnapshot?.id ?? config.image?.snapshot)
      : explicitFrom;
  const disposeLate = (m: Machine) => {
    try {
      onMachine?.(m);
    } catch {
      // Never prevent destroying a late-acquired machine if onMachine throws.
    }
    return m.destroy();
  };
  const acquireOpts = {
    ...(options.preflight !== undefined ? { preflight: options.preflight } : {}),
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
    ...(options.approveCost !== undefined ? { approveCost: options.approveCost } : {}),
  };
  let machine: Machine;
  let vmCreateStart = performance.now();
  try {
    machine = await raceResource(
      timed("VM create", () => acquire(makeSpec(initialFrom), "phone", acquireOpts)),
      signal,
      disposeLate,
    );
  } catch (error) {
    const store = config.machine.provider.images;
    if (signal?.aborted || !usesConfiguredImage || !resolvedSnapshot || !config.image || !store || !isNotFound(error)) {
      if (!signal?.aborted && isRetryableAcquireError(error)) markPreTestBootFailure(error);
      throw error;
    }
    const refreshed = await raceAbort(store.get(config.image.snapshot), signal).catch(() => undefined);
    if (!refreshed || refreshed.id === resolvedSnapshot.id) {
      if (!signal?.aborted && isRetryableAcquireError(error)) markPreTestBootFailure(error);
      throw error;
    }
    log(`Phone image ${config.image.snapshot} moved from ${resolvedSnapshot.id} to ${refreshed.id} during startup; retrying VM create.`);
    resolvedSnapshot = refreshed;
    vmCreateStart = performance.now();
    try {
      machine = await raceResource(
        timed("VM create", () => acquire(makeSpec(refreshed.id), "phone", acquireOpts)),
        signal,
        disposeLate,
      );
    } catch (retryError) {
      if (!signal?.aborted && isRetryableAcquireError(retryError)) markPreTestBootFailure(retryError);
      throw retryError;
    }
  }
  const vmCreateMs = Math.round(performance.now() - vmCreateStart);
  onMachine?.(machine);
  let snapshotHealthy = false;
  let stage: "boot" | "post-boot" = "boot";
  try {
    const phone = platform.create(machine, config, ctx);
    await phone.boot(signal, {
      vmCreateMs,
      ...(resolvedNamedSnapshot
        ? {
            snapshotId: resolvedNamedSnapshot.snapshotId,
            snapshotSlug: namedSnapshotSlug(resolvedNamedSnapshot.name),
            ...(resolvedNamedSnapshot.quickBoot !== undefined ? { skipColdFallback: true } : { skipQuickBoot: true }),
          }
        : usesConfiguredImage && resolvedSnapshot && config.image?.snapshot
          ? { snapshotId: resolvedSnapshot.id, snapshotSlug: config.image.snapshot }
          : {}),
    });
    throwIfAborted(signal);
    if (resolvedNamedSnapshot) {
      const health = await raceAbort(timed("phone health", () => phone.healthCheck()), signal);
      if (!health.ok) {
        throw new Error(`Restored phone from snapshot "${resolvedNamedSnapshot.name}@${resolvedNamedSnapshot.version}" failed health check: ${health.reason ?? "unhealthy"}`);
      }
      recordQuickBootSuccess(namedSnapshotHealthKey(resolvedNamedSnapshot));
      snapshotHealthy = true;
    }
    stage = "post-boot";
    await raceAbort(phone.installConfiguredApp(), signal);
    await prepareDevice(platform, config, phone, ctx, options);
    throwIfAborted(signal);
    return phone;
  } catch (error) {
    if (resolvedNamedSnapshot && !snapshotHealthy && !signal?.aborted) {
      const reason = errorMessage(error);
      try {
        quarantineNamedSnapshot(resolvedNamedSnapshot, reason);
        log(
          `Quarantined snapshot "${resolvedNamedSnapshot.name}@${resolvedNamedSnapshot.version}" (${resolvedNamedSnapshot.snapshotId}) after restore failure: ${reason}`,
        );
      } catch (quarantineErr) {
        log(
          `WARNING: Failed to persist quarantine for snapshot "${resolvedNamedSnapshot.name}@${resolvedNamedSnapshot.version}" (${resolvedNamedSnapshot.snapshotId}): ${errorMessage(quarantineErr)}`,
        );
      }
    }
    try {
      await timed("cleanup", () => machine.destroy());
    } catch (destroyError) {
      log(
        `WARNING: Failed to destroy phone VM ${machine.id} after startup failure: ${errorMessage(destroyError)}. Run \`agenthaul phone down ${machine.id}\` or \`agenthaul reap\`.`,
      );
    }
    if (stage === "boot" && !signal?.aborted && !resolvedNamedSnapshot) {
      markPreTestBootFailure(error);
    }
    throw error;
  }
}

export async function assertPhoneOwnership(
  config: PhoneConfig,
  ctx: Ctx,
  id: string,
  options?: { trackedIds?: ReadonlySet<string>; signal?: AbortSignal },
): Promise<{
  source: "tracked" | "pool" | "provider";
  poolEntry?: PooledPhone & { status: "idle" | "in-use" | "expired" | "retiring" };
}> {
  throwIfAborted(options?.signal);
  if (options?.trackedIds?.has(id)) {
    return { source: "tracked" };
  }
  const projectKey = projectIsolationKey(ctx.root);
  const provider = config.machine.provider;
  const poolEntry = listPooledPhones({ provider: provider.name }).find((p) => p.machineId === id);
  if (poolEntry) {
    if (poolEntry.projectKey !== projectKey) {
      throw new Error(`Phone ${id} belongs to a different project and cannot be accessed here.`);
    }
    return { source: "pool", poolEntry };
  }
  const providerList = provider.list;
  if (!providerList) {
    throw new Error(`Phone ${id} is not an active session in this worker or owned by this project.`);
  }
  const machines = await raceAbort(providerList.call(provider), options?.signal);
  const found = machines.find((m) => m.id === id);
  if (!found) {
    throw new ProviderError(`Phone ${id} not found.`, "not_found", provider.name);
  }
  if (found.labels[AGENTHAUL_LABEL] !== "phone") {
    throw new Error(`Machine ${id} is not an agenthaul phone (not owned as a phone by this project).`);
  }
  if (found.labels[PROJECT_LABEL] !== projectKey) {
    throw new Error(`Phone ${id} is not owned by this project.`);
  }
  return { source: "provider" };
}

export async function attachDevice<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  config: PhoneConfig,
  ctx: Ctx,
  id: string,
): Promise<D> {
  return platform.create(await attach(config.machine.provider, id, { purpose: "phone" }), config, ctx);
}

export async function prepareDevice<D extends MobileDevice>(
  platform: DevicePlatform<D>,
  config: PhoneConfig,
  phone: D,
  ctx: Ctx,
  { signal, skipPrepare, args }: PhoneUpOptions,
): Promise<void> {
  if (!config.prepare || skipPrepare) return;
  throwIfAborted(signal);
  log("Running phone.prepare...");
  await raceAbort(
    timed("prepare", () => platform.prepare(config, phone, { ...ctx, ...(args !== undefined ? { args } : {}) })),
    signal,
  );
}
