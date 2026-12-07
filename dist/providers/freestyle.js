// Freestyle (https://freestyle.sh) VMs through Freestyle's own SDK, the `freestyle` package
// (install it next to agenthaul). Freestyle VMs have /dev/kvm, so they can run the Android
// emulator, and named snapshots, so the phone image boots in seconds.
import { Freestyle } from "freestyle";
import { ProviderError } from "../core/provider.js";
import { bash, quote } from "../core/shell.js";
const NAME = "freestyle";
const fail = (message, code, cause) => new ProviderError(message, code, NAME, { cause });
const status = (error) => error.status;
/** Freestyle errors as ProviderErrors; a 404 becomes `not_found`. */
async function call(what, fn) {
    try {
        return await fn();
    }
    catch (error) {
        if (error instanceof ProviderError)
            throw error;
        const s = status(error);
        const code = s === 404 ? "not_found" : s === 429 ? "quota" : typeof s === "number" && s >= 500 ? "unavailable" : typeof s === "number" ? "provider" : "unavailable";
        throw fail(`Freestyle ${what} failed: ${error.message}`, code, error);
    }
}
export function stateOf(state) {
    if (state === "running")
        return "running";
    if (state === "paused" || state === "pausing")
        return "paused";
    if (state === "starting")
        return "starting";
    return "stopped";
}
export function freestyle(options = {}) {
    let client = options.client;
    const sdk = () => {
        if (client)
            return client;
        const apiKey = (options.apiKey ?? process.env.FREESTYLE_API_KEY)?.trim();
        if (!apiKey)
            throw fail("No Freestyle API key: set FREESTYLE_API_KEY or pass apiKey.", "invalid");
        client = new Freestyle({ apiKey, baseUrl: options.baseUrl });
        return client;
    };
    const vm = (id) => sdk().vms.ref(id);
    const images = {
        async get(name) {
            try {
                const s = await call("snapshot lookup", () => sdk().vms.snapshots.get(name));
                return { id: s.id, label: s.displayName ?? "" };
            }
            catch (error) {
                if (error instanceof ProviderError && error.code === "not_found")
                    return undefined;
                throw error;
            }
        },
        async save(machineId, name, label, replacing) {
            const take = () => call("snapshot", () => vm(machineId).snapshot({ slug: name, displayName: label }));
            try {
                await take();
            }
            catch (error) {
                if (!replacing)
                    throw error;
                // A snapshot cannot take a slug another one holds: free it (the old one keeps its id), then retry.
                await call("snapshot rename", () => sdk().vms.snapshots.update(replacing.id, { slug: "" }));
                await take();
            }
        },
        async remove(id) {
            await call("snapshot delete", () => sdk().vms.snapshots.delete(id));
        },
    };
    const provider = {
        name: NAME,
        // Without Freestyle's native guest agent one exec may last at most 5 minutes.
        maxExecMs: 280_000,
        images,
        async create(input) {
            const created = await call("VM create", () => sdk().vms.create({
                snapshotId: input.from ?? options.snapshot ?? null,
                ttlSeconds: input.lifetimeMinutes ? Math.round(input.lifetimeMinutes * 60) : null,
                idleTimeoutSeconds: options.idleTimeoutMinutes ? Math.round(options.idleTimeoutMinutes * 60) : -1,
                metadata: Object.fromEntries(Object.entries(input.labels).map(([k, v]) => [k.slice(0, 63), v.slice(0, 63)])),
                firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] },
            }));
            return created.vmId;
        },
        async lookup({ id, name }) {
            const data = await call("VM lookup", () => sdk().vms.get(id ?? name ?? ""));
            return { id: data.id, state: stateOf(data.state) };
        },
        async wake(id) {
            await call("VM start", () => vm(id).start());
        },
        async exec(id, script, { timeoutMs }) {
            const r = await call("exec", () => vm(id).exec({ command: bash(script), linuxUser: options.user ?? "root", timeoutMs }));
            const timedOut = r.statusCode === null || r.statusCode === undefined;
            return { code: timedOut ? null : r.statusCode, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut };
        },
        async write(id, path, data) {
            // Large files go up in resumable chunks (the SDK switches over above 8 MiB).
            try {
                await call(`write ${path}`, () => vm(id).fs.writeFile(path, data));
            }
            catch (error) {
                // Most likely a missing parent directory: create it and try once more.
                const dir = path.slice(0, path.lastIndexOf("/"));
                if (!dir)
                    throw error;
                const r = await provider.exec(id, `mkdir -p -- ${quote(dir)}`, { timeoutMs: 30_000 });
                if (r.code !== 0)
                    throw error;
                await call(`write ${path}`, () => vm(id).fs.writeFile(path, data));
            }
        },
        async read(id, path) {
            return call(`read ${path}`, () => vm(id).fs.readFile(path));
        },
        async destroy(id) {
            try {
                await call("VM delete", () => vm(id).delete());
            }
            catch (error) {
                if (error instanceof ProviderError && error.code === "not_found")
                    return;
                throw error;
            }
        },
    };
    return provider;
}
//# sourceMappingURL=freestyle.js.map