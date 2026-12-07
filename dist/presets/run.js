import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { acquire, isPersistent } from "../core/machine.js";
import { takeLease } from "../core/lease.js";
import { uploadTree } from "../core/workspace.js";
import { runLocal } from "../core/proc.js";
import { exportsFor, quote } from "../core/shell.js";
import { log, seconds } from "../core/log.js";
import { MACHINE_QUEUE } from "./check.js";
/** `agenthaul run -- <cmd>`: upload the tree, run any command remotely, stream it, pull artifacts back. */
export async function runRemote(spec, ctx, options) {
    const started = Date.now();
    const timeoutMinutes = options.timeoutMinutes ?? 30;
    const machine = await acquire(spec, "run");
    const lease = isPersistent(spec) && spec.queue !== false
        ? await takeLease(machine, MACHINE_QUEUE, { leaseMinutes: timeoutMinutes + 5 })
        : undefined;
    try {
        const ws = await uploadTree(machine, ctx.root, options.sync);
        log(`Machine ${machine.id} ready in ${seconds(Date.now() - started)} (${ws.files} files)`);
        const r = await machine.job(`${exportsFor({ CI: "1", ...options.env })} cd ${quote(ws.dir)} && { ${options.command}\n}`, {
            name: "run",
            timeoutMs: timeoutMinutes * 60_000,
            onLine: (line) => process.stdout.write(`${line}\n`),
        });
        if (options.artifacts?.length) {
            const out = resolve(options.out ?? "agenthaul-artifacts");
            mkdirSync(out, { recursive: true });
            // Globs expand on the machine; missing matches are skipped rather than failing the copy.
            const globs = options.artifacts.map((g) => g.replace(/[^A-Za-z0-9_@%+=:,./*?[\]-]/g, "")).join(" ");
            const pack = await machine.sh(`cd ${quote(ws.dir)} && shopt -s nullglob globstar && set -- ${globs} && [ $# -gt 0 ] && tar -czf /tmp/agenthaul-artifacts.tgz "$@"`);
            if (pack.ok) {
                const bytes = await machine.read("/tmp/agenthaul-artifacts.tgz");
                const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
                if (x.code === 0)
                    log(`Artifacts saved to ${out}`);
            }
            else {
                log("No artifacts matched.");
            }
        }
        if (r.timedOut)
            log(`Timed out after ${timeoutMinutes} minutes.`);
        return r.code ?? 124;
    }
    finally {
        await lease?.release();
        await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
    }
}
//# sourceMappingURL=run.js.map