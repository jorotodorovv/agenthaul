import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire } from "../../core/machine.js";
import { exportsFor, quote } from "../../core/shell.js";
import { log, sleep } from "../../core/log.js";
import { asUser, phoneDefaults } from "./index.js";
/** The phone image setup script shipped with the package. */
export const IMAGE_SCRIPT = new URL("../../../assets/phone-image.sh", import.meta.url);
function images(config) {
    const store = config.machine.provider.images;
    if (!store)
        throw new Error(`Phone images need a provider with named images (Freestyle); ${config.machine.provider.name} has none.`);
    return store;
}
/** The image behind the configured name, or undefined when there is none. */
export async function currentSnapshot(config) {
    return images(config).get(config.image.snapshot);
}
/** A lock on this machine so parallel threads never build two images (each one is billed monthly). */
async function withLocalLock(name, fn) {
    const dir = join(tmpdir(), `agenthaul-${name}.lock`);
    for (let i = 0;; i++) {
        try {
            mkdirSync(dir);
            writeFileSync(join(dir, "pid"), String(process.pid));
            break;
        }
        catch {
            let holder = 0;
            try {
                holder = Number(readFileSync(join(dir, "pid"), "utf8"));
            }
            catch {
                // Being written right now.
            }
            const alive = holder > 0 && (() => {
                try {
                    process.kill(holder, 0);
                    return true;
                }
                catch {
                    return false;
                }
            })();
            const old = Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 2 * 3600_000;
            if (holder > 0 && (!alive || old))
                rmSync(dir, { recursive: true, force: true });
            if (i % 12 === 0)
                log(`Waiting for another ${name} to finish...`);
            await sleep(5_000);
        }
    }
    try {
        return await fn();
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
/**
 * Make sure the phone image exists and matches `image.label`. With onlyIfStale and not auto, a
 * stale image only produces a warning. Builds start from the current image when `reuse` says the
 * Android parts still match (fast), else from plain Ubuntu (about 6 minutes).
 */
export async function ensureImage(config, ctx, options = {}) {
    const image = config.image;
    if (!image)
        throw new Error("No phone.image in the config.");
    const want = image.label(ctx);
    const current = await currentSnapshot(config);
    if (options.onlyIfStale && current?.label === want)
        return;
    if (options.onlyIfStale && current && !options.auto) {
        log(`Phone image ${image.snapshot} is stale ("${current.label}", want "${want}"). Run \`agenthaul phone image\` to rebuild it.`);
        return;
    }
    await withLocalLock(`image-${image.snapshot}`, async () => {
        const again = await currentSnapshot(config);
        if (options.onlyIfStale && again?.label === want)
            return;
        await buildImage(config, ctx, want, again, options.full === true);
    });
}
async function buildImage(config, ctx, label, old, full) {
    const image = config.image;
    const { avd, user } = phoneDefaults(config);
    const fromCurrent = !full && old !== undefined && (image.reuse?.(old.label, label) ?? false);
    log(fromCurrent ? `Updating ${image.snapshot} from the current image.` : `Building ${image.snapshot} from plain Ubuntu (about 6 minutes).`);
    const machine = await acquire({ provider: config.machine.provider, from: fromCurrent ? old.id : undefined, lifetimeMinutes: 90 }, "phone-image");
    const onLine = (line) => process.stderr.write(`  ${line}\n`);
    try {
        if (!fromCurrent) {
            await machine.write("/tmp/agenthaul-phone-image.sh", readFileSync(IMAGE_SCRIPT));
            const env = exportsFor({ AVD: avd, EXPO_SDK: image.expoSdk?.(ctx) ?? "", MAESTRO_VERSION: config.maestro?.version ?? "2.13.0" });
            // The image's user must exist before setup runs as it.
            await machine.must(`id ${quote(user)} >/dev/null 2>&1 || sudo -n useradd -m -s /bin/bash ${quote(user)}; chmod 0755 /tmp/agenthaul-phone-image.sh`);
            const r = await machine.job(asUser(user, `${env} bash /tmp/agenthaul-phone-image.sh`), { name: "phone-image", timeoutMs: 45 * 60_000, onLine });
            if (r.code !== 0)
                throw new Error(`Phone image setup failed (exit ${r.code}).`);
        }
        const warm = image.warm?.(ctx);
        if (warm) {
            for (const [path, data] of Object.entries(warm.files ?? {})) {
                await machine.write(path, data);
                await machine.must(`chmod a+r ${quote(path)}`);
            }
            const r = await machine.job(asUser(user, warm.script), { name: "phone-warm", timeoutMs: 30 * 60_000, onLine });
            if (r.code !== 0)
                throw new Error(`Phone image warm step failed (exit ${r.code}).`);
        }
        await machine.must("sync");
        const store = images(config);
        await store.save(machine.id, image.snapshot, label, old);
        if (old) {
            await store.remove(old.id).catch(() => log(`Could not delete the old image ${old.id}; it may still be billed. Delete it in the provider's dashboard.`));
        }
        log(`Phone image ${image.snapshot} ready ("${label}").`);
    }
    finally {
        await machine.destroy().catch(() => undefined);
    }
}
//# sourceMappingURL=image.js.map