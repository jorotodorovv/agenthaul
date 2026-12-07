import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox } from "agenthaul-providers";
import type { Ctx, PhoneConfig } from "../../config.js";
import { Machine } from "../../core/machine.js";
import { exportsFor, quote } from "../../core/shell.js";
import { log, sleep } from "../../core/log.js";
import { asUser, phoneDefaults } from "./index.js";

/** The phone image setup script shipped with the package. */
export const IMAGE_SCRIPT = new URL("../../../assets/phone-image.sh", import.meta.url);

interface FreestyleApi {
  request<T = unknown>(method: string, path: string, options?: { body?: unknown }): Promise<T>;
}

function api(config: PhoneConfig): FreestyleApi {
  const provider = config.machine.provider as unknown as { name: string; api?: FreestyleApi };
  if (provider.name !== "freestyle" || !provider.api) {
    throw new Error("Phone image builds need a Freestyle provider for now (snapshots with slugs).");
  }
  return provider.api;
}

export interface SnapshotInfo {
  id: string;
  label: string;
}

/** The snapshot behind a slug, or undefined when there is none. */
export async function currentSnapshot(config: PhoneConfig): Promise<SnapshotInfo | undefined> {
  const slug = config.image!.snapshot;
  try {
    const s = await api(config).request<Record<string, unknown>>("GET", `/v5/snapshots/${encodeURIComponent(slug)}`);
    const id = (s.snapshotId ?? s.id) as string | undefined;
    return id ? { id, label: String(s.displayName ?? "") } : undefined;
  } catch (error) {
    if ((error as { code?: string }).code === "not_found") return undefined;
    throw error;
  }
}

/** A lock on this machine so parallel threads never build two images (each one is billed monthly). */
async function withLocalLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const dir = join(tmpdir(), `agenthaul-${name}.lock`);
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
      await sleep(5_000);
    }
  }
  try {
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
  options: { onlyIfStale?: boolean; auto?: boolean; full?: boolean } = {},
): Promise<void> {
  const image = config.image;
  if (!image) throw new Error("No phone.image in the config.");
  const want = image.label(ctx);
  const current = await currentSnapshot(config);
  if (options.onlyIfStale && current?.label === want) return;
  if (options.onlyIfStale && current && !options.auto) {
    log(`Phone image ${image.snapshot} is stale ("${current.label}", want "${want}"). Run \`agenthaul phone image\` to rebuild it.`);
    return;
  }
  await withLocalLock(`image-${image.snapshot}`, async () => {
    const again = await currentSnapshot(config);
    if (options.onlyIfStale && again?.label === want) return;
    await buildImage(config, ctx, want, again, options.full === true);
  });
}

async function buildImage(config: PhoneConfig, ctx: Ctx, label: string, old: SnapshotInfo | undefined, full: boolean): Promise<void> {
  const image = config.image!;
  const { avd, user } = phoneDefaults(config);
  const fromCurrent = !full && old !== undefined && (image.reuse?.(old.label, label) ?? false);
  log(fromCurrent ? `Updating ${image.snapshot} from the current image.` : `Building ${image.snapshot} from plain Ubuntu (about 6 minutes).`);
  const box = await createSandbox(config.machine.provider, {
    from: fromCurrent ? old!.id : undefined,
    timeoutMs: 90 * 60_000,
    labels: { agenthaul: "phone-image" },
  });
  const machine = new Machine(box, config.machine.provider, true);
  const onLine = (line: string) => process.stderr.write(`  ${line}\n`);
  try {
    if (!fromCurrent) {
      await machine.write("/tmp/agenthaul-phone-image.sh", readFileSync(IMAGE_SCRIPT));
      const env = exportsFor({ AVD: avd, EXPO_SDK: image.expoSdk?.(ctx) ?? "", MAESTRO_VERSION: config.maestro?.version ?? "2.13.0" });
      // The image's user must exist before setup runs as it.
      await machine.must(`id ${quote(user)} >/dev/null 2>&1 || sudo -n useradd -m -s /bin/bash ${quote(user)}; chmod 0755 /tmp/agenthaul-phone-image.sh`);
      const r = await machine.job(asUser(user, `${env} bash /tmp/agenthaul-phone-image.sh`), { name: "phone-image", timeoutMs: 45 * 60_000, onLine });
      if (r.code !== 0) throw new Error(`Phone image setup failed (exit ${r.code}).`);
    }
    const warm = image.warm?.(ctx);
    if (warm) {
      for (const [path, data] of Object.entries(warm.files ?? {})) {
        await machine.write(path, data);
        await machine.must(`chmod a+r ${quote(path)}`);
      }
      const r = await machine.job(asUser(user, warm.script), { name: "phone-warm", timeoutMs: 30 * 60_000, onLine });
      if (r.code !== 0) throw new Error(`Phone image warm step failed (exit ${r.code}).`);
    }
    await machine.must("sync");
    const freestyle = api(config);
    const take = () =>
      freestyle.request<Record<string, unknown>>("POST", `/v5/vms/${encodeURIComponent(machine.id)}/snapshot`, {
        body: { slug: image.snapshot, displayName: label },
      });
    try {
      await take();
    } catch (error) {
      if (!old) throw error;
      // Snapshots cannot reassign a slug: free it from the old one (which keeps its id), then retry.
      await freestyle.request("PATCH", `/v5/snapshots/${encodeURIComponent(old.id)}`, { body: { slug: "" } });
      await take();
    }
    if (old) {
      await freestyle.request("DELETE", `/v5/snapshots/${encodeURIComponent(old.id)}`).catch(() =>
        log(`Could not delete the old snapshot ${old.id}; it is still billed. Delete it in Freestyle's dashboard.`),
      );
    }
    log(`Phone image ${image.snapshot} ready ("${label}").`);
  } finally {
    await machine.destroy().catch(() => undefined);
  }
}
