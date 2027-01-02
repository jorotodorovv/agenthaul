import {
  acquire,
  attach,
  errorMessage,
  isNotFound,
  isPersistent,
  log,
  quote,
  raceAbort,
  raceResource,
  throwIfAborted,
  type Ctx,
  type ImageStore,
  type Machine,
} from "../host.js";
import type { PhoneConfig } from "../config.js";
import { phoneDefaults } from "../defaults.js";
import { normalizeExpoSdk } from "../android/expo.js";
import { Phone } from "../android/device.js";
import { PROJECT_LABEL, projectIsolationKey } from "../pool/ledger.js";
import {
  clearSnapshotHealth,
  getSnapshotHealth,
  isSnapshotQuarantined,
  recordQuickBootFailure,
  recordQuickBootSuccess,
  type SnapshotHealthKey,
} from "./snapshot-health.js";
import {
  deleteNamedSnapshotRecord,
  getNamedSnapshotRecord,
  insertNamedSnapshotRecord,
  listNamedSnapshotRecords,
  updateNamedSnapshotHealthRecord,
  type NamedSnapshotRecord,
} from "../store/snapshot-library.js";
import { timed } from "../timing/stages.js";

export const DEFAULT_SNAPSHOT_RETENTION = 3;
const SNAPSHOT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface NamedSnapshotRef {
  name: string;
  version?: number;
}

export interface SnapshotLibraryOptions {
  /** Optional SQLite ledger path override (primarily for tests). */
  ledgerPath?: string;
  /** Optional clock override (primarily for tests). */
  now?: () => number;
}

export interface CreateNamedSnapshotOptions extends SnapshotLibraryOptions {
  /** Android package name associated with this snapshot (defaults to `maestro.appId` or Expo Go). */
  appPackage?: string;
  /** Optional human-readable description. */
  description?: string;
  /** Optional key-value labels stored alongside the snapshot metadata. */
  labels?: Record<string, string>;
  /** Maximum versions to retain for this snapshot name. Defaults to `phone.snapshots.maxVersions` or `3`. */
  retention?: number;
  /** Validate the newly captured snapshot on a fresh VM before marking it healthy. Defaults to `phone.snapshots.validate ?? true`. */
  validate?: boolean;
  /** Restart the source emulator after capture (recommended for live interactive sessions). Default `false`. */
  restartAfterCapture?: boolean;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Called when an ephemeral validator VM is acquired. */
  onMachine?: (machine: Machine) => void;
}

export interface CreateNamedSnapshotResult {
  snapshot: NamedSnapshotRecord;
  pruned: NamedSnapshotRecord[];
  pruneErrors?: Array<{ snapshot: NamedSnapshotRecord; error: string }>;
}

export interface ListNamedSnapshotsOptions extends SnapshotLibraryOptions {
  /** Filter by snapshot name. */
  name?: string;
  /** Include quarantined snapshots in the result. Default `true`. */
  includeQuarantined?: boolean;
}

export interface RestoreNamedSnapshotOptions extends SnapshotLibraryOptions {
  /** Skip `phone.prepare` hook after restore. Default `true` (snapshot already holds the desired state). */
  skipPrepare?: boolean;
  /** Optional key-value arguments passed to `phone.prepare` when `skipPrepare` is false. */
  args?: Record<string, string>;
  /** Optional hard lifetime override in minutes. */
  lifetimeMinutes?: number;
  /** Optional extra VM labels. */
  labels?: Record<string, string>;
  /** Abort signal. */
  signal?: AbortSignal;
  /** Called as soon as the restored VM is acquired. */
  onMachine?: (machine: Machine) => void;
}

export interface RestoreNamedSnapshotResult {
  phone: Phone;
  snapshot: NamedSnapshotRecord;
}

export interface DeleteNamedSnapshotOptions extends SnapshotLibraryOptions {
  /** Specific version to delete (overrides `@version` in `ref`). */
  version?: number;
}

export interface DeleteNamedSnapshotResult {
  deleted: NamedSnapshotRecord[];
  errors: Array<{ snapshot: NamedSnapshotRecord; error: string }>;
}

/** Parse a snapshot reference of the form `<name>` or `<name>@<version>` (e.g. `logged-in` or `logged-in@2`). */
export function parseSnapshotRef(ref: string): NamedSnapshotRef {
  const trimmed = ref.trim();
  if (!trimmed) throw new Error("Snapshot name cannot be empty.");
  const at = trimmed.lastIndexOf("@");
  if (at === -1) {
    validateSnapshotName(trimmed);
    return { name: trimmed };
  }
  const name = trimmed.slice(0, at);
  const rawVersion = trimmed.slice(at + 1);
  validateSnapshotName(name);
  if (!/^[1-9]\d*$/.test(rawVersion)) {
    throw new Error(`Invalid snapshot version "${rawVersion}" in "${ref}". Expected a positive integer (e.g. "${name}@1").`);
  }
  return { name, version: Number(rawVersion) };
}

function validateSnapshotName(name: string): void {
  if (!SNAPSHOT_NAME_RE.test(name)) {
    throw new Error(
      `Invalid snapshot name "${name}". Use 1-64 characters: letters, digits, ".", "_" or "-", starting with a letter or digit.`,
    );
  }
}

/** Format a byte count into a concise human-readable size (e.g. `1.8 GB`, `420 MB`). */
export function formatSnapshotSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}

export function namedSnapshotSlug(name: string): string {
  return `named:${name}`;
}

export function namedSnapshotHealthKey(record: Pick<NamedSnapshotRecord, "provider" | "name" | "snapshotId">): SnapshotHealthKey {
  return {
    provider: record.provider,
    snapshot: namedSnapshotSlug(record.name),
    snapshotId: record.snapshotId,
  };
}

function requireImageStore(config: PhoneConfig): ImageStore {
  const store = config.machine.provider.images;
  if (!store) {
    throw new Error(
      `Named phone snapshots require a provider with image/snapshot storage (e.g. Freestyle); ${config.machine.provider.name} has none.`,
    );
  }
  return store;
}

interface DeviceMetadata {
  apiLevel?: string;
  deviceProfile?: string;
  locale?: string;
  sizeBytes?: number;
}

async function collectDeviceMetadata(phone: Phone): Promise<DeviceMetadata> {
  const { avd, user } = phone.d;
  const avdDirExpr = `"$(getent passwd ${quote(user)} | cut -d: -f6)/.android/avd/"${quote(`${avd}.avd`)}`;
  const script = `a=${quote(phone.adb)}
avd_dir=${avdDirExpr}
api="$(timeout 10 "$a" shell getprop ro.build.version.sdk 2>/dev/null | tr -d '\\r\\n' || true)"
model="$(timeout 10 "$a" shell getprop ro.product.model 2>/dev/null | tr -d '\\r\\n' || true)"
locale="$(timeout 10 "$a" shell getprop persist.sys.locale 2>/dev/null | tr -d '\\r\\n' || true)"
if [ -z "$locale" ]; then
  locale="$(timeout 10 "$a" shell getprop ro.product.locale 2>/dev/null | tr -d '\\r\\n' || true)"
fi
size="$(du -sb "$avd_dir" 2>/dev/null | awk '{print $1}' || true)"
printf 'api=%s\\nmodel=%s\\nlocale=%s\\nsize=%s\\n' "$api" "$model" "$locale" "$size"`;
  try {
    const r = await phone.machine.sh(script, { timeoutMs: 25_000 });
    const parsed: Record<string, string> = {};
    for (const line of r.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (v) parsed[k] = v;
    }
    const sizeNum = parsed.size ? Number(parsed.size) : Number.NaN;
    return {
      ...(parsed.api ? { apiLevel: parsed.api } : {}),
      deviceProfile: parsed.model || avd,
      ...(parsed.locale ? { locale: parsed.locale } : {}),
      ...(Number.isFinite(sizeNum) && sizeNum >= 0 ? { sizeBytes: sizeNum } : {}),
    };
  } catch {
    return { deviceProfile: avd };
  }
}

async function validateCapturedSnapshot(
  config: PhoneConfig,
  ctx: Ctx,
  snapshotId: string,
  quickBoot: string | false,
  signal?: AbortSignal,
  onMachine?: (machine: Machine) => void,
): Promise<void> {
  throwIfAborted(signal);
  const vmCreateStart = performance.now();
  const machine = await raceResource(
    acquire(
      {
        provider: config.machine.provider,
        from: snapshotId,
        lifetimeMinutes: 20,
      },
      "phone-snapshot-validate",
    ),
    signal,
    (m) => m.destroy(),
  );
  const vmCreateMs = Math.round(performance.now() - vmCreateStart);
  onMachine?.(machine);
  const phone = new Phone(machine, config, ctx);
  try {
    log(`Validating named snapshot ${snapshotId} on a fresh VM...`);
    await phone.boot(signal, quickBoot !== false ? { skipColdFallback: true, vmCreateMs } : { skipQuickBoot: true, vmCreateMs });
    const health = await raceAbort(phone.healthCheck(), signal);
    if (!health.ok) {
      throw new Error(`Snapshot health check failed: ${health.reason ?? "unhealthy"}`);
    }
  } finally {
    try {
      await timed("cleanup", () => machine.destroy());
    } catch (destroyErr) {
      log(
        `WARNING: Failed to destroy snapshot validator VM ${machine.id}: ${errorMessage(destroyErr)}. Run \`agenthaul reap\` to clean up.`,
      );
    }
  }
}

/** Mark a named snapshot version quarantined in both `snapshot_health` and the snapshot library ledger. */
export function quarantineNamedSnapshot(
  record: NamedSnapshotRecord,
  reason: string,
  options: SnapshotLibraryOptions = {},
): NamedSnapshotRecord {
  const healthKey = namedSnapshotHealthKey(record);
  const { record: health } = recordQuickBootFailure(healthKey, reason, {
    quarantineThreshold: 1,
    ...(options.now ? { now: options.now } : {}),
    ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
  });
  const quarantinedAt = health.quarantinedAt ?? new Date((options.now ?? Date.now)()).toISOString();
  const updated = updateNamedSnapshotHealthRecord(
    {
      projectKey: record.projectKey,
      provider: record.provider,
      name: record.name,
      version: record.version,
      snapshotId: record.snapshotId,
    },
    {
      healthStatus: "quarantined",
      quarantinedAt,
      quarantineReason: reason,
    },
    options.ledgerPath,
  );
  return updated ?? { ...record, healthStatus: "quarantined", quarantinedAt, quarantineReason: reason };
}

function enrichWithHealth(record: NamedSnapshotRecord, ledgerPath?: string): NamedSnapshotRecord {
  const health = getSnapshotHealth(namedSnapshotHealthKey(record), {
    ...(ledgerPath !== undefined ? { ledgerPath } : {}),
  });
  if (health?.quarantinedAt && record.healthStatus !== "quarantined") {
    return {
      ...record,
      healthStatus: "quarantined",
      quarantinedAt: health.quarantinedAt,
      ...(health.quarantineReason ? { quarantineReason: health.quarantineReason } : {}),
    };
  }
  return record;
}

/**
 * Capture a named, versioned emulator snapshot from a prepared running phone.
 * Saves Quick Boot state (when enabled), flushes disk, captures via the provider's `ImageStore`,
 * validates on a fresh VM (quarantining on failure), and prunes versions beyond retention.
 */
export async function createNamedSnapshot(
  config: PhoneConfig,
  ctx: Ctx,
  phoneOrId: Phone | string,
  name: string,
  options: CreateNamedSnapshotOptions = {},
): Promise<CreateNamedSnapshotResult> {
  validateSnapshotName(name);
  const { signal, onMachine } = options;
  throwIfAborted(signal);
  const store = requireImageStore(config);
  const { avd, quickBoot } = phoneDefaults(config);
  const providerName = config.machine.provider.name;
  const projectKey = projectIsolationKey(ctx.root);
  const retention = Math.max(1, options.retention ?? config.snapshots?.maxVersions ?? DEFAULT_SNAPSHOT_RETENTION);
  const shouldValidate = options.validate ?? config.snapshots?.validate ?? true;
  const expo = normalizeExpoSdk(config.expoGo?.sdk(ctx));
  const appPackage = options.appPackage ?? config.maestro?.appId ?? (config.expoGo ? "host.exp.exponent" : undefined);

  const attachedHere = typeof phoneOrId === "string";
  const phone = attachedHere
    ? new Phone(await raceAbort(attach(config.machine.provider, phoneOrId, { purpose: "phone" }), signal), config, ctx)
    : phoneOrId;

  let metadata: DeviceMetadata;
  let capturedSnapshotId: string | undefined;
  let emulatorStopped = false;
  let captureError: unknown;
  let hasCaptureError = false;
  let restartError: unknown;
  try {
    metadata = await raceAbort(collectDeviceMetadata(phone), signal);
    if (quickBoot !== false) {
      log(`Saving emulator Quick Boot state "${quickBoot}" for snapshot "${name}"...`);
      await raceAbort(
        phone.adbRun(["shell", "sync; su 0 sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches' >/dev/null 2>&1 || true"], 30_000).catch(() => undefined),
        signal,
      );
      const saveRes = await raceAbort(phone.adbRun(["emu", "avd", "snapshot", "save", quickBoot], 120_000), signal);
      // Some emulator consoles print KO on stdout but adb still exits zero.
      if (!saveRes.ok || /^KO:/m.test(saveRes.output)) {
        const detail = saveRes.stderr.trim() || saveRes.stdout.trim() || `exit ${saveRes.code ?? "null"}`;
        throw new Error(`Failed to save emulator Quick Boot state "${quickBoot}" for snapshot "${name}": ${detail}`);
      }
    }
    emulatorStopped = true;
    await raceAbort(phone.stopEmulator(), signal);
    await raceAbort(phone.machine.must("sync"), signal);

    const captureLabel = `agenthaul-snapshot:${name}:${new Date((options.now ?? Date.now)()).toISOString()}`;
    if (store.stage) {
      const stageFn = store.stage.bind(store);
      const staged = await raceResource(
        timed("image stage", () => stageFn(phone.machine.id, captureLabel)),
        signal,
        (s) => store.remove(s.id).catch(() => {}),
      );
      capturedSnapshotId = staged.id;
    } else {
      const slug = `agenthaul-${projectKey}-${name}-${Date.now()}`;
      await raceAbort(timed("image stage", () => store.save(phone.machine.id, slug, captureLabel)), signal);
      const saved = await raceAbort(store.get(slug), signal);
      if (!saved) {
        throw new Error(`Provider ${providerName} saved snapshot "${slug}" but returned no snapshot ID.`);
      }
      capturedSnapshotId = saved.id;
    }
  } catch (error) {
    hasCaptureError = true;
    captureError = error;
    throw error;
  } finally {
    if (options.restartAfterCapture && emulatorStopped && !signal?.aborted) {
      try {
        await phone.boot(signal, quickBoot === false ? { skipQuickBoot: true } : {});
      } catch (err) {
        if (hasCaptureError) {
          log(`WARNING: Failed to restart source emulator on ${phone.machine.id} after capture error (${errorMessage(captureError)}): ${errorMessage(err)}.`);
        } else {
          restartError = err;
        }
      }
    }
    if (attachedHere) {
      await phone.machine.close().catch(() => {});
    }
  }

  if (!capturedSnapshotId) {
    throw new Error(`Snapshot capture for "${name}" did not return a snapshot ID.`);
  }
  const snapshotId = capturedSnapshotId;

  const removeCapturedSnapshot = async (context: string) => {
    await store.remove(snapshotId).catch((removeErr) => {
      if (!isNotFound(removeErr)) {
        log(`WARNING: Failed to delete ${context} snapshot ${snapshotId}: ${errorMessage(removeErr)}.`);
      }
    });
  };

  if (restartError !== undefined) {
    await removeCapturedSnapshot("unrecorded");
    throw new Error(
      `Failed to restart source emulator on ${phone.machine.id} after snapshot capture: ${errorMessage(restartError)}`,
      { cause: restartError },
    );
  }

  const createdAt = new Date((options.now ?? Date.now)()).toISOString();
  const baseRecord: Omit<NamedSnapshotRecord, "version"> = {
    projectKey,
    provider: providerName,
    name,
    snapshotId,
    createdAt,
    avd,
    ...(metadata.sizeBytes !== undefined ? { sizeBytes: metadata.sizeBytes } : {}),
    ...(metadata.apiLevel !== undefined ? { apiLevel: metadata.apiLevel } : {}),
    ...(metadata.deviceProfile !== undefined ? { deviceProfile: metadata.deviceProfile } : {}),
    ...(metadata.locale !== undefined ? { locale: metadata.locale } : {}),
    ...(appPackage ? { appPackage } : {}),
    ...(expo?.major ? { expoSdk: expo.major } : {}),
    ...(quickBoot !== false ? { quickBoot } : {}),
    ...(options.description ? { description: options.description } : {}),
    ...(options.labels && Object.keys(options.labels).length ? { labels: options.labels } : {}),
    healthStatus: shouldValidate ? "unverified" : "healthy",
  };

  if (shouldValidate) {
    try {
      await timed("image validate", () => validateCapturedSnapshot(config, ctx, snapshotId, quickBoot, signal, onMachine));
    } catch (error) {
      if (signal?.aborted) {
        await removeCapturedSnapshot("cancelled");
        throw error;
      }
      const reason = errorMessage(error);
      let versionLabel = "";
      try {
        const { record: inserted } = insertNamedSnapshotRecord(
          { ...baseRecord, healthStatus: "quarantined", quarantinedAt: createdAt, quarantineReason: reason },
          options.ledgerPath,
        );
        versionLabel = `v${inserted.version}, `;
        try {
          quarantineNamedSnapshot(inserted, reason, options);
        } catch (quarantineErr) {
          log(`WARNING: Failed to persist quarantine state for "${name}" (${snapshotId}): ${errorMessage(quarantineErr)}.`);
        }
      } catch (insertErr) {
        log(`WARNING: Failed to record rejected snapshot "${name}" (${snapshotId}) in ledger: ${errorMessage(insertErr)}.`);
      } finally {
        await removeCapturedSnapshot("rejected");
      }
      throw new Error(
        `Snapshot "${name}" (${versionLabel}${snapshotId}) failed validation and was quarantined: ${reason}`,
        { cause: error },
      );
    }
  }

  let record: NamedSnapshotRecord;
  let versions: NamedSnapshotRecord[];
  try {
    ({ record, versions } = insertNamedSnapshotRecord({ ...baseRecord, healthStatus: "healthy" }, options.ledgerPath));
  } catch (insertErr) {
    await removeCapturedSnapshot("unrecorded");
    throw insertErr;
  }
  clearSnapshotHealth(namedSnapshotHealthKey(record), {
    ...(options.now ? { now: options.now } : {}),
    ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
  });

  // Bound total stored versions (including quarantined ones) to `retention` so provider storage stays bounded.
  const toPrune = versions.slice(retention);
  const pruned: NamedSnapshotRecord[] = [];
  const pruneErrors: Array<{ snapshot: NamedSnapshotRecord; error: string }> = [];
  for (const old of toPrune) {
    try {
      await store.remove(old.snapshotId);
    } catch (removeErr) {
      if (!isNotFound(removeErr)) {
        const errMsg = errorMessage(removeErr);
        pruneErrors.push({ snapshot: old, error: errMsg });
        log(`WARNING: Could not delete pruned snapshot ${old.name}@${old.version} (${old.snapshotId}): ${errMsg}.`);
        continue;
      }
    }
    deleteNamedSnapshotRecord(
      {
        projectKey: old.projectKey,
        provider: old.provider,
        name: old.name,
        version: old.version,
        snapshotId: old.snapshotId,
      },
      options.ledgerPath,
    );
    pruned.push(old);
  }

  log(
    `Created snapshot "${record.name}@${record.version}" (${record.snapshotId}${
      record.sizeBytes !== undefined ? `, ${formatSnapshotSize(record.sizeBytes)}` : ""
    })${pruned.length ? `; pruned ${pruned.length} older version(s)` : ""}.`,
  );
  return {
    snapshot: record,
    pruned,
    ...(pruneErrors.length ? { pruneErrors } : {}),
  };
}

/** List named snapshots for this project and provider, enriched with live health status. */
export function listNamedSnapshots(
  config: PhoneConfig,
  ctx: Ctx,
  options: ListNamedSnapshotsOptions = {},
): NamedSnapshotRecord[] {
  const projectKey = projectIsolationKey(ctx.root);
  const provider = config.machine.provider.name;
  const records = listNamedSnapshotRecords(
    {
      projectKey,
      provider,
      ...(options.name !== undefined ? { name: options.name } : {}),
      includeQuarantined: options.includeQuarantined ?? true,
    },
    options.ledgerPath,
  );
  return records
    .map((r) => enrichWithHealth(r, options.ledgerPath))
    .filter((r) => (options.includeQuarantined ?? true) || r.healthStatus !== "quarantined");
}

/**
 * Resolve a snapshot reference (`name` or `name@version`) to a healthy snapshot record.
 * Never returns a quarantined snapshot: throws a descriptive error if the requested version
 * (or all versions of the name) is quarantined.
 */
export function resolveNamedSnapshot(
  config: PhoneConfig,
  ctx: Ctx,
  ref: string | NamedSnapshotRef,
  options: SnapshotLibraryOptions & { apiLevel?: number } = {},
): NamedSnapshotRecord {
  const parsed = typeof ref === "string" ? parseSnapshotRef(ref) : ref;
  validateSnapshotName(parsed.name);
  const projectKey = projectIsolationKey(ctx.root);
  const provider = config.machine.provider.name;

  const compatible = (r: NamedSnapshotRecord) => options.apiLevel === undefined || r.apiLevel === String(options.apiLevel);
  if (parsed.version !== undefined) {
    const raw = getNamedSnapshotRecord(
      { projectKey, provider, name: parsed.name, version: parsed.version },
      { includeQuarantined: true, ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}) },
    );
    if (!raw) {
      throw new Error(`Snapshot "${parsed.name}@${parsed.version}" not found.`);
    }
    if (!compatible(raw)) throw new Error(`Snapshot "${parsed.name}@${parsed.version}" does not match API ${options.apiLevel}.`);
    const record = enrichWithHealth(raw, options.ledgerPath);
    if (record.healthStatus === "quarantined" || isSnapshotQuarantined(namedSnapshotHealthKey(record), options)) {
      throw new Error(
        `Snapshot "${record.name}@${record.version}" (${record.snapshotId}) is quarantined${
          record.quarantineReason ? ` (${record.quarantineReason})` : ""
        } and cannot be restored.`,
      );
    }
    return record;
  }

  const all = listNamedSnapshots(config, ctx, {
    name: parsed.name,
    includeQuarantined: true,
    ...options,
  }).filter(compatible);
  if (!all.length) {
    throw new Error(`Snapshot "${parsed.name}" not found${options.apiLevel ? ` for API ${options.apiLevel}` : ""}.`);
  }
  const healthy = all.find(
    (r) => r.healthStatus !== "quarantined" && !isSnapshotQuarantined(namedSnapshotHealthKey(r), options),
  );
  if (!healthy) {
    const latest = all[0];
    throw new Error(
      `All versions of snapshot "${parsed.name}" are quarantined (latest v${latest?.version ?? "?"}${
        latest?.quarantineReason ? `: ${latest.quarantineReason}` : ""
      }). Create a new snapshot to recover.`,
    );
  }
  return healthy;
}

/**
 * Restore a named snapshot onto a fresh phone VM, verifying health after boot.
 * If boot or health check fails, the snapshot version is quarantined immediately and the VM is destroyed.
 */
export async function restoreNamedSnapshot(
  config: PhoneConfig,
  ctx: Ctx,
  ref: string | NamedSnapshotRef,
  options: RestoreNamedSnapshotOptions = {},
): Promise<RestoreNamedSnapshotResult> {
  const { signal, onMachine } = options;
  throwIfAborted(signal);
  if (isPersistent(config.machine)) {
    throw new Error("Restoring a named phone snapshot requires an ephemeral machine spec.");
  }

  const snapshot = resolveNamedSnapshot(config, ctx, ref, options);
  const lifetimeMinutes = options.lifetimeMinutes ?? config.machine.lifetimeMinutes ?? 60;
  const labels = {
    ...config.machine.labels,
    [PROJECT_LABEL]: projectIsolationKey(ctx.root),
    ...options.labels,
  };

  const vmCreateStart = performance.now();
  const machine = await raceResource(
    timed("VM create", () =>
      acquire(
        {
          ...config.machine,
          from: snapshot.snapshotId,
          labels,
          lifetimeMinutes,
        },
        "phone",
      ),
    ),
    signal,
    (m) => m.destroy(),
  );
  const vmCreateMs = Math.round(performance.now() - vmCreateStart);
  onMachine?.(machine);

  const phone = new Phone(machine, config, ctx);
  let snapshotHealthy = false;
  try {
    await phone.boot(signal, {
      vmCreateMs,
      snapshotId: snapshot.snapshotId,
      snapshotSlug: namedSnapshotSlug(snapshot.name),
      ...(snapshot.quickBoot !== undefined ? { skipColdFallback: true } : { skipQuickBoot: true }),
    });
    throwIfAborted(signal);
    const health = await raceAbort(
      timed("phone health", () => phone.healthCheck()),
      signal,
    );
    if (!health.ok) {
      throw new Error(`Restored phone failed health check: ${health.reason ?? "unhealthy"}`);
    }
    recordQuickBootSuccess(namedSnapshotHealthKey(snapshot), {
      ...(options.now ? { now: options.now } : {}),
      ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
    });
    snapshotHealthy = true;
    const prepare = config.prepare;
    if (options.skipPrepare === false && prepare) {
      await raceAbort(
        timed("prepare", async () => {
          await prepare(phone, { ...ctx, ...(options.args !== undefined ? { args: options.args } : {}) });
        }),
        signal,
      );
    }
    return { phone, snapshot };
  } catch (error) {
    if (!snapshotHealthy && !signal?.aborted) {
      const reason = errorMessage(error);
      try {
        quarantineNamedSnapshot(snapshot, reason, options);
        log(`Quarantined snapshot "${snapshot.name}@${snapshot.version}" (${snapshot.snapshotId}) after restore failure: ${reason}`);
      } catch (quarantineErr) {
        log(
          `WARNING: Failed to persist quarantine for snapshot "${snapshot.name}@${snapshot.version}" (${snapshot.snapshotId}): ${errorMessage(quarantineErr)}`,
        );
      }
    }
    try {
      await timed("cleanup", () => machine.destroy());
    } catch (destroyErr) {
      log(`WARNING: Failed to destroy phone VM ${machine.id} after snapshot restore failure: ${errorMessage(destroyErr)}.`);
    }
    throw error;
  }
}

/** Delete a specific snapshot version (`name@version`) or all versions of `name`. */
export async function deleteNamedSnapshot(
  config: PhoneConfig,
  ctx: Ctx,
  ref: string | NamedSnapshotRef,
  options: DeleteNamedSnapshotOptions = {},
): Promise<DeleteNamedSnapshotResult> {
  const parsed = typeof ref === "string" ? parseSnapshotRef(ref) : ref;
  validateSnapshotName(parsed.name);
  const version = options.version ?? parsed.version;
  const store = requireImageStore(config);

  const targets = listNamedSnapshots(config, ctx, {
    name: parsed.name,
    includeQuarantined: true,
    ...options,
  }).filter((r) => version === undefined || r.version === version);

  const deleted: NamedSnapshotRecord[] = [];
  const errors: Array<{ snapshot: NamedSnapshotRecord; error: string }> = [];

  for (const target of targets) {
    try {
      await store.remove(target.snapshotId);
    } catch (removeErr) {
      if (!isNotFound(removeErr)) {
        errors.push({ snapshot: target, error: errorMessage(removeErr) });
        continue;
      }
    }
    deleteNamedSnapshotRecord(
      {
        projectKey: target.projectKey,
        provider: target.provider,
        name: target.name,
        version: target.version,
        snapshotId: target.snapshotId,
      },
      options.ledgerPath,
    );
    deleted.push(target);
  }

  return { deleted, errors };
}
