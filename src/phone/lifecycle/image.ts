import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Ctx,
  raceAbort,
  raceResource,
  sleepAbortable,
  throwIfAborted,
  errorMessage,
  acquire,
  type Machine,
  type ImageStore,
  exportsFor,
  quote,
  log,
} from "../host.js";
import type { PhoneConfig } from "../config.js";
import { normalizeExpoSdk, type NormalizedExpoSdk } from "../android/expo.js";
import {
  canAttemptAutoRecovery,
  clearSnapshotHealth,
  isSnapshotQuarantined,
  recordRecoveryAttempt,
  recordRecoveryFailure,
} from "./snapshot-health.js";
import { startStage, timed } from "../timing/stages.js";
import { asUser, phoneDefaults } from "../defaults.js";
import { Phone } from "../android/device.js";

/** The phone image setup script shipped with the package. */
const IMAGE_SCRIPT = new URL("../../../assets/phone-image.sh", import.meta.url);

function images(config: PhoneConfig): ImageStore {
  const store = config.machine.provider.images;
  if (!store) throw new Error(`Phone images need a provider with named images (Freestyle); ${config.machine.provider.name} has none.`);
  return store;
}

export interface SnapshotInfo {
  id: string;
  label: string;
}

/** Resolve the Expo SDK expected in the phone image (explicit `image.expoSdk`, else `phone.expoGo.sdk`). */
export function resolveImageExpoSdk(config: PhoneConfig, ctx: Ctx): NormalizedExpoSdk | undefined {
  return normalizeExpoSdk(config.image?.expoSdk?.(ctx) ?? config.expoGo?.sdk(ctx));
}

/** The image behind the configured name, or undefined when there is none. */
export async function currentSnapshot(config: PhoneConfig): Promise<SnapshotInfo | undefined> {
  if (!config.image) throw new Error("Phone image is not configured.");
  return images(config).get(config.image.snapshot);
}

/** A lock on this machine so parallel threads never build two images (each one is billed monthly). */
async function withLocalLock<T>(name: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  const dir = join(tmpdir(), `agenthaul-${name}.lock`);
  const acquired = startStage("image lock");
  for (let i = 0; ; i++) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "pid"), String(process.pid));
      break;
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(join(dir, "pid"), "utf8"));
      } catch {
        // Being written right now.
      }
      const alive = holder > 0 && (() => {
        try {
          process.kill(holder, 0);
          return true;
        } catch {
          return false;
        }
      })();
      const old = Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 2 * 3600_000;
      if (holder > 0 && (!alive || old)) rmSync(dir, { recursive: true, force: true });
      if (i % 12 === 0) log(`Waiting for another ${name} to finish...`);
      await sleepAbortable(5_000, signal);
    }
  }
  try {
    acquired();
    return await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Make sure the phone image exists and matches `image.label`. With onlyIfStale and not auto, a
 * stale image only produces a warning. Quarantined snapshots (repeated Quick Boot failures) trigger
 * a bounded clean auto-recovery rebuild when `auto` is enabled, or skip Quick Boot with a warning.
 */
export async function ensureImage(
  config: PhoneConfig,
  ctx: Ctx,
  options: { onlyIfStale?: boolean; auto?: boolean; full?: boolean; signal?: AbortSignal; onMachine?: (machine: Machine) => void } = {},
): Promise<SnapshotInfo | undefined> {
  const { signal, onMachine } = options;
  throwIfAborted(signal);
  const image = config.image;
  if (!image) throw new Error("No phone.image in the config.");
  const providerName = config.machine.provider.name;
  const want = image.label(ctx);
  const lookup = () => raceAbort(
    timed("image lookup", () => currentSnapshot(config), (s) => ({
      reason: !s
        ? "missing"
        : s.label !== want
          ? "stale"
          : isSnapshotQuarantined({ provider: providerName, snapshot: image.snapshot, snapshotId: s.id })
            ? "quarantined"
            : "cached",
    })),
    signal,
  );
  const current = await lookup();
  if (options.onlyIfStale && current?.label === want) {
    const key = { provider: providerName, snapshot: image.snapshot, snapshotId: current.id };
    if (!isSnapshotQuarantined(key)) return current;
    if (!options.auto) {
      log(
        `Phone image ${image.snapshot} (${current.id}) is quarantined after repeated Quick Boot failures; skipping Quick Boot. Run \`agenthaul phone image\` to refresh it incrementally (or \`--full\` for a clean rebuild from Ubuntu).`,
      );
      return current;
    }
    const check = canAttemptAutoRecovery(key, image.recovery);
    if (!check.allowed) {
      const detail = check.reason === "max-rebuilds"
        ? `reached max automatic recovery rebuilds (${image.recovery?.maxAutoRebuilds ?? 2})`
        : `in recovery cooldown (${Math.max(1, Math.ceil((check.retryAfterMs ?? 0) / 60_000))}m remaining)`;
      log(`Phone image ${image.snapshot} (${current.id}) is quarantined (${detail}); skipping Quick Boot and cold booting.`);
      return current;
    }
    return withLocalLock(`image-${image.snapshot}`, async () => {
      const again = await lookup();
      if (!again || again.id !== current.id) return again;
      const againKey = { provider: providerName, snapshot: image.snapshot, snapshotId: again.id };
      const recheck = canAttemptAutoRecovery(againKey, image.recovery);
      if (!recheck.allowed) return again;
      const useFullRebuild = (recheck.record?.rebuildAttempts ?? 0) > 0;
      log(
        useFullRebuild
          ? `Phone image ${image.snapshot} (${again.id}) is quarantined; attempting clean recovery rebuild from Ubuntu...`
          : `Phone image ${image.snapshot} (${again.id}) is quarantined; attempting incremental in-place AVD/snapshot refresh...`,
      );
      const attempt = recordRecoveryAttempt(againKey, image.recovery);
      if (!attempt.persisted) {
        log(
          `Could not persist automatic recovery guard for ${image.snapshot} (${again.id}); skipping automatic recovery rebuild and falling back to cold boot.`,
        );
        return again;
      }
      try {
        const rebuilt = await timed(
          "image rebuild",
          () => buildImage(config, ctx, want, again, useFullRebuild, signal, onMachine, { forceRefresh: true }),
          () => ({ reason: "auto-recovered" }),
        );
        return rebuilt ?? (await lookup());
      } catch (error) {
        if (signal?.aborted) throw error;
        recordRecoveryFailure(againKey, image.recovery);
        const live = await lookup().catch(() => undefined);
        if (!live) {
          log(
            `WARNING: Live slug "${image.snapshot}" is unavailable after failed recovery rebuild; falling back directly to retained snapshot ID ${again.id}.`,
          );
        }
        log(
          `Automatic recovery rebuild for ${image.snapshot} failed (${errorMessage(error)}); preserving existing image ${again.id} and falling back to cold boot.`,
        );
        return live ?? again;
      }
    }, signal);
  }
  if (options.onlyIfStale && current && !options.auto) {
    log(`Phone image ${image.snapshot} is stale ("${current.label}", want "${want}"). Run \`agenthaul phone image\` to rebuild it.`);
    return current;
  }
  return withLocalLock(`image-${image.snapshot}`, async () => {
    const again = await lookup();
    if (options.onlyIfStale && again?.label === want && !isSnapshotQuarantined({ provider: providerName, snapshot: image.snapshot, snapshotId: again.id })) {
      return again;
    }
    const built = await timed("image rebuild", () => buildImage(config, ctx, want, again, options.full === true, signal, onMachine));
    return built ?? (await lookup());
  }, signal);
}

/**
 * Validate a newly captured staged snapshot on a fresh VM before promoting it:
 * 1. Quick Boot restore (unless `quickBoot: false`): ADB + Android + network + Expo Go + offline APK cache.
 * 2. Cold boot (`-no-snapshot`): ADB + Android + network + Expo Go persistence after disk flush.
 */
async function validateStagedSnapshot(
  config: PhoneConfig,
  ctx: Ctx,
  stagedId: string,
  expectedExpo: NormalizedExpoSdk | undefined,
  signal?: AbortSignal,
  onMachine?: (machine: Machine) => void,
): Promise<void> {
  throwIfAborted(signal);
  const { quickBoot } = phoneDefaults(config);
  const vmCreateStart = performance.now();
  const machine = await raceResource(
    acquire(
      {
        provider: config.machine.provider,
        from: stagedId,
        lifetimeMinutes: 25,
      },
      "phone-image-validate",
    ),
    signal,
    (m) => m.destroy(),
  );
  const vmCreateMs = Math.round(performance.now() - vmCreateStart);
  onMachine?.(machine);
  const phone = new Phone(machine, config, ctx);

  const assertExpoGo = async (phase: string) => {
    if (!expectedExpo) return;
    const ready = await raceAbort(phone.checkExpoGo(expectedExpo), signal);
    if (!ready.ok) {
      const { status } = ready;
      throw new Error(
        `Staged snapshot validation (${phase}) failed: expected valid Expo Go SDK ${expectedExpo.major}${ready.expectedVersion ? ` (${ready.expectedVersion})` : ""}, got ${
          status.brokenPkg
            ? "broken package (pkg=null)"
            : status.versionName ?? "none"
        }${status.packagePath ? "" : " (missing pm path)"}.`,
      );
    }
  };

  const assertExpoCache = async () => {
    if (!expectedExpo) return;
    const cache = await raceAbort(phone.verifyExpoGoCache(expectedExpo.major), signal);
    if (cache.status !== "valid") {
      throw new Error(
        `Staged snapshot validation failed: offline Expo Go APK cache for SDK ${expectedExpo.major} is ${cache.status}${cache.detail ? ` (${cache.detail})` : ""}.`,
      );
    }
  };

  try {
    if (quickBoot !== false) {
      log(`Validating staged snapshot ${stagedId}: Quick Boot restore...`);
      await phone.boot(signal, { skipColdFallback: true, vmCreateMs });
      await assertExpoGo("Quick Boot");
      await assertExpoCache();
      await raceAbort(phone.stopEmulator(), signal);
    }

    log(`Validating staged snapshot ${stagedId}: cold boot...`);
    await phone.boot(signal, { skipQuickBoot: true });
    await assertExpoGo("cold boot");
    if (quickBoot === false) await assertExpoCache();
  } finally {
    try {
      await timed("image cleanup", () => machine.destroy());
    } catch (destroyError) {
      log(
        `WARNING: Failed to destroy phone image validator VM ${machine.id}: ${errorMessage(destroyError)}. Run \`agenthaul reap\` to clean up.`,
      );
    }
  }
}

async function buildImage(
  config: PhoneConfig,
  ctx: Ctx,
  label: string,
  old: SnapshotInfo | undefined,
  full: boolean,
  signal?: AbortSignal,
  onMachine?: (machine: Machine) => void,
  options: { forceRefresh?: boolean } = {},
): Promise<SnapshotInfo | undefined> {
  throwIfAborted(signal);
  const image = config.image;
  if (!image) throw new Error("Phone image is not configured.");
  const { avd, user, quickBoot } = phoneDefaults(config);
  const expectedExpo = resolveImageExpoSdk(config, ctx);
  const warmOnly = !full && !options.forceRefresh && old !== undefined && (image.reuse?.(old.label, label) ?? false);
  const refreshFromCurrent = !full && !warmOnly && old !== undefined;
  const bootFromCurrent = warmOnly || refreshFromCurrent;
  log(
    warmOnly
      ? `Updating ${image.snapshot} from the current image.`
      : refreshFromCurrent
        ? `Refreshing ${image.snapshot} incrementally from the current image (reusing installed Android SDK).`
        : `Building ${image.snapshot} from plain Ubuntu (about 6 minutes).`,
  );
  const machine = await raceResource(
    acquire(
      {
        provider: config.machine.provider,
        ...(bootFromCurrent && old ? { from: old.id } : {}),
        lifetimeMinutes: 90,
      },
      "phone-image",
    ),
    signal,
    (m) => m.destroy(),
  );
  onMachine?.(machine);
  const onLine = (line: string) => process.stderr.write(`  ${line}\n`);
  const store = images(config);
  const shouldStage = Boolean(store.stage && store.promote && image.validate !== false);
  let staged: SnapshotInfo | undefined;

  try {
    if (!warmOnly) {
      throwIfAborted(signal);
      await raceAbort(machine.write("/tmp/agenthaul-phone-image.sh", readFileSync(IMAGE_SCRIPT)), signal);
      const env = exportsFor({
        AVD: avd,
        EXPO_SDK: expectedExpo?.full ?? "",
        QUICK_BOOT_SNAPSHOT: quickBoot === false ? "" : quickBoot,
        MAESTRO_VERSION: config.maestro?.version ?? "2.13.0",
        RESET_AVD: refreshFromCurrent ? "1" : "0",
        ...(image.ramMb !== undefined ? { ANDROID_RAM_MB: String(image.ramMb) } : {}),
      });
      // The image's user must exist before setup runs as it.
      await raceAbort(machine.must(`id ${quote(user)} >/dev/null 2>&1 || sudo -n useradd -m -s /bin/bash ${quote(user)}; chmod 0755 /tmp/agenthaul-phone-image.sh`), signal);
      const r = await raceAbort(machine.job(asUser(user, `${env} bash /tmp/agenthaul-phone-image.sh`), { name: "phone-image", timeoutMs: 45 * 60_000, onLine }), signal);
      if (r.code !== 0) throw new Error(`Phone image setup failed (exit ${r.code}).`);
    }
    const warm = image.warm?.(ctx);
    if (warm) {
      throwIfAborted(signal);
      for (const [path, data] of Object.entries(warm.files ?? {})) {
        await raceAbort(machine.write(path, data), signal);
        await raceAbort(machine.must(`chmod a+r ${quote(path)}`), signal);
      }
      const r = await raceAbort(machine.job(asUser(user, warm.script), { name: "phone-warm", timeoutMs: 30 * 60_000, onLine }), signal);
      if (r.code !== 0) throw new Error(`Phone image warm step failed (exit ${r.code}).`);
    }
    throwIfAborted(signal);
    await raceAbort(machine.must("sync"), signal);

    if (shouldStage && store.stage) {
      const stageFn = store.stage.bind(store);
      staged = await raceResource(
        timed("image stage", () => stageFn(machine.id, label)),
        signal,
        (snapshot) =>
          store.remove(snapshot.id).catch((removeErr) => {
            log(`WARNING: Failed to delete cancelled staged snapshot ${snapshot.id}: ${errorMessage(removeErr)}.`);
          }),
      );
    } else {
      await raceAbort(store.save(machine.id, image.snapshot, label, old), signal);
      if (old) {
        await store.remove(old.id).catch(() => log(`Could not delete the old image ${old.id}; it may still be billed. Delete it in the provider's dashboard.`));
      }
      const saved = await store.get(image.snapshot).catch(() => undefined);
      if (saved) {
        clearSnapshotHealth({ provider: config.machine.provider.name, snapshot: image.snapshot, snapshotId: saved.id });
      }
      log(`Phone image ${image.snapshot} ready ("${label}").`);
      return saved;
    }
  } finally {
    try {
      await timed("image cleanup", () => machine.destroy());
    } catch (destroyError) {
      log(
        `WARNING: Failed to destroy phone image builder VM ${machine.id}: ${errorMessage(destroyError)}. Run \`agenthaul reap\` to clean up.`,
      );
    }
  }

  // Validate staged snapshot on a fresh VM after the builder VM is destroyed, preserving `old` on any failure.
  if (!staged || !store.promote) return undefined;
  const stagedSnapshot = staged;
  const promoteFn = store.promote.bind(store);
  let promotePromise: Promise<void> | undefined;
  try {
    await timed("image validate", () => validateStagedSnapshot(config, ctx, stagedSnapshot.id, expectedExpo, signal, onMachine));
    throwIfAborted(signal);
    promotePromise = timed("image promote", () => promoteFn(stagedSnapshot.id, image.snapshot, label, old));
    await raceAbort(promotePromise, signal);
  } catch (error) {
    let shouldDeleteStaged = true;
    if (promotePromise) {
      // Wait for an in-flight promotion to settle and verify live binding before deleting the staged snapshot,
      // so cancellation cannot delete a snapshot that just became the live image. Treat failed lookups as
      // unknown state (preserve the staged snapshot) rather than proof that deletion is safe.
      try {
        await promotePromise;
        shouldDeleteStaged = false;
        clearSnapshotHealth({ provider: config.machine.provider.name, snapshot: image.snapshot, snapshotId: stagedSnapshot.id });
        try {
          const live = await store.get(image.snapshot);
          if (live?.id === stagedSnapshot.id) {
            if (old && old.id !== stagedSnapshot.id) {
              await store.remove(old.id).catch(() => log(`Could not delete the old image ${old.id}; it may still be billed. Delete it in the provider's dashboard.`));
            }
            log(`Promotion of staged snapshot ${stagedSnapshot.id} completed during cancellation; preserving newly live image.`);
          } else {
            log(`Promotion of staged snapshot ${stagedSnapshot.id} completed during cancellation, but live slug lookup returned ${live?.id ?? "none"}; preserving staged snapshot.`);
          }
        } catch (lookupErr) {
          log(`Promotion of staged snapshot ${stagedSnapshot.id} completed during cancellation, and live binding lookup failed (${errorMessage(lookupErr)}); preserving staged snapshot.`);
        }
      } catch {
        try {
          const live = await store.get(image.snapshot);
          if (live?.id === stagedSnapshot.id) shouldDeleteStaged = false;
        } catch (lookupErr) {
          shouldDeleteStaged = false;
          log(`Could not confirm live binding after promotion failure (${errorMessage(lookupErr)}); preserving staged snapshot ${stagedSnapshot.id}.`);
        }
      }
    }
    if (shouldDeleteStaged) {
      log(`Validation or promotion failed for staged snapshot ${stagedSnapshot.id}; preserving existing image${old ? ` ${old.id}` : ""}.`);
      await store.remove(stagedSnapshot.id).catch((removeErr) => {
        log(`WARNING: Failed to delete rejected staged snapshot ${stagedSnapshot.id}: ${errorMessage(removeErr)}.`);
      });
    }
    throw error;
  }

  clearSnapshotHealth({ provider: config.machine.provider.name, snapshot: image.snapshot, snapshotId: stagedSnapshot.id });
  if (old) {
    await store.remove(old.id).catch(() => log(`Could not delete the old image ${old.id}; it may still be billed. Delete it in the provider's dashboard.`));
  }
  log(`Phone image ${image.snapshot} validated and ready ("${label}", ${stagedSnapshot.id}).`);
  return { id: stagedSnapshot.id, label };
}
