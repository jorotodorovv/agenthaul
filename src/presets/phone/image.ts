import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx, PhoneConfig } from "../../config.js";
import { raceAbort, raceResource, sleepAbortable, throwIfAborted } from "../../core/abort.js";
import { errorMessage } from "../../core/json.js";
import { acquire, type Machine } from "../../core/machine.js";
import type { ImageStore } from "../../core/provider.js";
import { exportsFor, quote } from "../../core/shell.js";
import { log } from "../../core/log.js";
import { startStage, timed } from "./timing.js";
import { asUser, phoneDefaults } from "./index.js";

/** The phone image setup script shipped with the package. */
const IMAGE_SCRIPT = new URL("../../../assets/phone-image.sh", import.meta.url);

function images(config: PhoneConfig): ImageStore {
  const store = config.machine.provider.images;
  if (!store) throw new Error(`Phone images need a provider with named images (Freestyle); ${config.machine.provider.name} has none.`);
  return store;
}

interface SnapshotInfo {
  id: string;
  label: string;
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
 * stale image only produces a warning. Builds start from the current image when `reuse` says the
 * Android parts still match (fast), else from plain Ubuntu (about 6 minutes).
 */
export async function ensureImage(
  config: PhoneConfig,
  ctx: Ctx,
  options: { onlyIfStale?: boolean; auto?: boolean; full?: boolean; signal?: AbortSignal; onMachine?: (machine: Machine) => void } = {},
): Promise<void> {
  const { signal, onMachine } = options;
  throwIfAborted(signal);
  const image = config.image;
  if (!image) throw new Error("No phone.image in the config.");
  const want = image.label(ctx);
  const lookup = () => raceAbort(
    timed("image lookup", () => currentSnapshot(config), (s) => ({
      reason: !s ? "missing" : s.label === want ? "cached" : "stale",
    })),
    signal,
  );
  const current = await lookup();
  if (options.onlyIfStale && current?.label === want) return;
  if (options.onlyIfStale && current && !options.auto) {
    log(`Phone image ${image.snapshot} is stale ("${current.label}", want "${want}"). Run \`agenthaul phone image\` to rebuild it.`);
    return;
  }
  await withLocalLock(`image-${image.snapshot}`, async () => {
    const again = await lookup();
    if (options.onlyIfStale && again?.label === want) return;
    await timed("image rebuild", () => buildImage(config, ctx, want, again, options.full === true, signal, onMachine));
  }, signal);
}

async function buildImage(
  config: PhoneConfig,
  ctx: Ctx,
  label: string,
  old: SnapshotInfo | undefined,
  full: boolean,
  signal?: AbortSignal,
  onMachine?: (machine: Machine) => void,
): Promise<void> {
  throwIfAborted(signal);
  const image = config.image;
  if (!image) throw new Error("Phone image is not configured.");
  const { avd, user } = phoneDefaults(config);
  const fromCurrent = !full && old !== undefined && (image.reuse?.(old.label, label) ?? false);
  log(fromCurrent ? `Updating ${image.snapshot} from the current image.` : `Building ${image.snapshot} from plain Ubuntu (about 6 minutes).`);
  const machine = await raceResource(
    acquire(
      {
        provider: config.machine.provider,
        ...(fromCurrent && old ? { from: old.id } : {}),
        lifetimeMinutes: 90,
      },
      "phone-image",
    ),
    signal,
    (m) => m.destroy(),
  );
  onMachine?.(machine);
  const onLine = (line: string) => process.stderr.write(`  ${line}\n`);
  try {
    if (!fromCurrent) {
      throwIfAborted(signal);
      await raceAbort(machine.write("/tmp/agenthaul-phone-image.sh", readFileSync(IMAGE_SCRIPT)), signal);
      const env = exportsFor({ AVD: avd, EXPO_SDK: image.expoSdk?.(ctx) ?? "", MAESTRO_VERSION: config.maestro?.version ?? "2.13.0" });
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
    const store = images(config);
    await raceAbort(store.save(machine.id, image.snapshot, label, old), signal);
    if (old) {
      await store.remove(old.id).catch(() => log(`Could not delete the old image ${old.id}; it may still be billed. Delete it in the provider's dashboard.`));
    }
    log(`Phone image ${image.snapshot} ready ("${label}").`);
  } finally {
    try {
      await timed("image cleanup", () => machine.destroy());
    } catch (destroyError) {
      log(
        `WARNING: Failed to destroy phone image builder VM ${machine.id}: ${errorMessage(destroyError)}. Run \`agenthaul reap\` to clean up.`,
      );
    }
  }
}
