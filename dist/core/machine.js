import { randomUUID } from "node:crypto";
import { exportsFor, quote } from "./shell.js";
import { log, sleep } from "./log.js";
import { cleanupScript, killScript, LineSplitter, parsePoll, pollScript, startScript } from "./jobs.js";
export const isPersistent = (spec) => "persistent" in spec;
/** Longest a job's output is kept in memory for its result (it is still streamed to onLine). */
const KEEP_BYTES = 32 * 1024 * 1024;
const prefix = (options) => `${options.cwd ? `cd ${quote(options.cwd)} || exit 1; ` : ""}${options.env ? exportsFor(options.env) : ""}\n`;
/** A machine from any provider, with bash-first helpers that work the same everywhere. */
export class Machine {
    provider;
    id;
    owned;
    #home;
    constructor(provider, id, 
    /** True when this run created the machine and should delete it at the end. */
    owned) {
        this.provider = provider;
        this.id = id;
        this.owned = owned;
    }
    /**
     * Run a bash script and collect its output. Scripts that may run longer than the provider's
     * per-command cap run as a detached job, transparently.
     */
    async sh(script, options = {}) {
        const timeoutMs = options.timeoutMs ?? 120_000;
        const full = prefix(options) + script;
        const r = timeoutMs <= this.provider.maxExecMs
            ? await this.provider.exec(this.id, full, { timeoutMs })
            : await this.job(full, { timeoutMs, name: "sh" });
        const ok = r.code === 0 && !r.timedOut;
        return { ok, code: r.code, stdout: r.stdout, stderr: r.stderr, output: r.stdout + r.stderr, timedOut: r.timedOut };
    }
    /** Like sh, but throws with the output when the script fails; returns stdout. */
    async must(script, options = {}) {
        const r = await this.sh(script, options);
        if (!r.ok) {
            const why = r.timedOut ? "timed out" : `exited ${r.code}`;
            throw new Error(`Remote command ${why}: ${script.slice(0, 120)}\n${r.output.trim().slice(-2000)}`);
        }
        return r.stdout;
    }
    /**
     * A long script as a detached job (see jobs.ts): survives per-command caps and dropped
     * connections, streams its lines to onLine, and is killed with its whole process group when
     * it runs past timeoutMs.
     */
    async job(script, options = {}) {
        const id = `${(options.name ?? "job").replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 40)}-${randomUUID().slice(0, 8)}`;
        const deadline = Date.now() + (options.timeoutMs ?? 30 * 60_000);
        const quick = Math.min(this.provider.maxExecMs, 60_000);
        const onLine = options.onLine ?? (() => undefined);
        const out = new LineSplitter(onLine);
        const err = new LineSplitter(onLine);
        const kept = { out: [], err: [], bytes: 0 };
        const keep = (stream, text) => {
            if (kept.bytes >= KEEP_BYTES || !text)
                return;
            kept[stream].push(text);
            kept.bytes += text.length;
        };
        const result = (code, timedOut) => {
            keep("out", out.end());
            keep("err", err.end());
            return { code, timedOut, stdout: kept.out.join(""), stderr: kept.err.join("") };
        };
        const started = await this.provider.exec(this.id, startScript(id, prefix(options) + script), { timeoutMs: quick });
        if (started.code !== 0)
            throw new Error(`Could not start a job on ${this.id}: ${(started.stderr || started.stdout).trim().slice(-500)}`);
        let offsets = { out: 0, err: 0 };
        let failures = 0;
        // Long polls while the job runs; the window stays well inside the provider's exec cap.
        const window = Math.max(1_000, Math.min(20_000, this.provider.maxExecMs / 2));
        try {
            for (;;) {
                const left = deadline - Date.now();
                if (left <= 0) {
                    await this.provider.exec(this.id, killScript(id), { timeoutMs: quick }).catch(() => undefined);
                    await this.#drain(id, offsets, out, err, keep);
                    return result(null, true);
                }
                let poll;
                try {
                    const r = await this.provider.exec(this.id, pollScript(id, offsets.out, offsets.err, Math.min(window, left) / 1000), {
                        timeoutMs: Math.min(Math.min(window, left) + 30_000, this.provider.maxExecMs),
                    });
                    poll = parsePoll(r.stdout);
                    failures = 0;
                }
                catch (error) {
                    // A flaky connection or a busy control plane: the job keeps running, so poll again.
                    if (++failures > 5)
                        throw error;
                    log(`Lost touch with job ${id} on ${this.id} (${error.message.split("\n")[0]}); retrying.`);
                    await sleep(2_000 * failures);
                    continue;
                }
                if (poll.kind === "missing")
                    throw new Error(`Job ${id} disappeared from ${this.id} (was the machine reset?).`);
                keep("out", out.push(poll.out));
                keep("err", err.push(poll.err));
                offsets = { out: offsets.out + poll.out.length, err: offsets.err + poll.err.length };
                const drained = offsets.out >= poll.outSize && offsets.err >= poll.errSize;
                if (poll.exit !== undefined && drained)
                    return result(poll.exit, false);
                if (!poll.alive && drained)
                    return result(null, false);
            }
        }
        finally {
            await this.provider.exec(this.id, cleanupScript(id), { timeoutMs: quick }).catch(() => undefined);
        }
    }
    /** Collect what a killed job printed before it died, without waiting for more. */
    async #drain(id, offsets, out, err, keep) {
        try {
            const r = await this.provider.exec(this.id, pollScript(id, offsets.out, offsets.err, 0), { timeoutMs: Math.min(30_000, this.provider.maxExecMs) });
            const poll = parsePoll(r.stdout);
            if (poll.kind === "state") {
                keep("out", out.push(poll.out));
                keep("err", err.push(poll.err));
            }
        }
        catch {
            // Best effort only.
        }
    }
    async write(path, data) {
        await this.provider.write(this.id, path, typeof data === "string" ? new TextEncoder().encode(data) : data);
    }
    async read(path) {
        return this.provider.read(this.id, path);
    }
    /** The remote user's home directory. */
    async home() {
        this.#home ??= (await this.must('printf %s "$HOME"')).trim();
        return this.#home;
    }
    /** Let go of the machine without deleting it (it keeps running). */
    async close() { }
    /** Delete the machine (a static SSH host is released instead). */
    async destroy() {
        await this.provider.destroy(this.id);
    }
}
/** Get the machine a spec describes: boot a fresh one, or wake and attach to the persistent one. */
export async function acquire(spec, purpose) {
    const { provider } = spec;
    if (!isPersistent(spec)) {
        const id = await provider.create({ from: spec.from, lifetimeMinutes: spec.lifetimeMinutes, labels: { agenthaul: purpose, ...spec.labels } });
        return new Machine(provider, id, true);
    }
    const { id, name } = spec.persistent;
    if (!id && !name)
        throw new Error(`The persistent machine for ${purpose} needs an id or a name.`);
    const info = await provider.lookup({ id, name });
    if (info.state !== "running") {
        log(`Waking ${provider.name} machine ${name ?? info.id}...`);
        await provider.wake(info.id);
    }
    return new Machine(provider, info.id, false);
}
/** Attach to a machine by id (e.g. a phone booted by an earlier `phone up`). */
export async function attach(provider, id) {
    const info = await provider.lookup({ id });
    return new Machine(provider, info.id, false);
}
//# sourceMappingURL=machine.js.map