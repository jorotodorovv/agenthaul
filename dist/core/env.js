import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { git } from "./proc.js";
/** Parse a dotenv file's text. Later assignments win; values are never evaluated. */
export function parseEnvFile(text) {
    const out = {};
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#"))
            continue;
        const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!match)
            continue;
        const [, key, rest] = match;
        let value = rest;
        if (value.startsWith('"')) {
            const end = value.match(/^"((?:[^"\\]|\\.)*)"/);
            value = end ? end[1].replace(/\\(["\\])/g, "$1").replace(/\\n/g, "\n") : value.slice(1);
        }
        else if (value.startsWith("'")) {
            const end = value.indexOf("'", 1);
            value = end >= 0 ? value.slice(1, end) : value.slice(1);
        }
        else {
            value = value.replace(/\s+#.*$/, "").trim();
        }
        out[key] = value;
    }
    return out;
}
/**
 * The .env.local files to read, in order: the checkout's own, then the main checkout's when this
 * is a linked git worktree, so worktrees work without copying secrets around.
 */
export function envFiles(root) {
    const files = [join(root, ".env.local")];
    const common = git(root, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim();
    if (common) {
        const main = dirname(isAbsolute(common) ? common : resolve(root, common));
        if (resolve(main) !== resolve(root))
            files.push(join(main, ".env.local"));
    }
    return files;
}
/**
 * Read a variable from the process environment, else the checkout's .env.local, else the main
 * checkout's. Returns undefined when unset or empty. Never logs the value.
 */
export function localEnv(name, root, env = process.env) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
        return undefined;
    const direct = env[name];
    if (direct)
        return direct;
    for (const file of envFiles(root)) {
        if (!existsSync(file))
            continue;
        const value = parseEnvFile(readFileSync(file, "utf8"))[name];
        if (value)
            return value;
    }
    return undefined;
}
/** Like localEnv, but throws a clear error naming where to set it. */
export function requireEnv(name, root) {
    const value = localEnv(name, root);
    if (!value)
        throw new Error(`Missing ${name}: set it in your environment or .env.local.`);
    return value;
}
/**
 * For config files: read a variable from the environment or the current checkout's .env.local
 * (falling back to the main checkout's), e.g. `freestyle({ apiKey: fromEnv("FREESTYLE_API_KEY") })`.
 */
export function fromEnv(name) {
    let root = process.cwd();
    try {
        root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim() || root;
    }
    catch {
        // Not in a git checkout: only the environment and ./.env.local count.
    }
    return localEnv(name, root);
}
//# sourceMappingURL=env.js.map