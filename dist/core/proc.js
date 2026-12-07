import { spawnSync } from "node:child_process";
/** Run a local program synchronously with an argument vector (no shell). */
export function runLocal(cmd, args, options = {}) {
    const r = spawnSync(cmd, args, {
        cwd: options.cwd,
        input: options.input,
        env: options.env,
        maxBuffer: 1024 * 1024 * 1024,
    });
    if (r.error)
        throw r.error;
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr?.toString() ?? "" };
}
/** Run git in `cwd` and return stdout as text; throws on failure unless allowFail. */
export function git(cwd, args, options = {}) {
    const r = runLocal("git", args, { cwd });
    if (r.code !== 0) {
        if (options.allowFail)
            return "";
        throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
    }
    return r.stdout.toString();
}
/** The repository root containing `cwd`. */
export function repoRoot(cwd = process.cwd()) {
    const root = git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true }).trim();
    if (!root)
        throw new Error(`${cwd} is not inside a git repository.`);
    return root;
}
//# sourceMappingURL=proc.js.map