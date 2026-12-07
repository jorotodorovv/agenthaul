import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { localEnv } from "./core/env.js";
import { repoRoot } from "./core/proc.js";
export function defineConfig(config) {
    return config;
}
export const CONFIG_FILES = ["agenthaul.config.ts", "agenthaul.config.mts", "agenthaul.config.js", "agenthaul.config.mjs"];
export function makeCtx(root) {
    return { root, env: (name) => localEnv(name, root) };
}
/** Load the config: --config path, else agenthaul.config.* at the repo root. */
export async function loadConfig(explicit, cwd = process.cwd()) {
    const root = repoRoot(cwd);
    const file = explicit ? resolve(cwd, explicit) : CONFIG_FILES.map((f) => join(root, f)).find((f) => existsSync(f));
    if (!file || !existsSync(file)) {
        throw new Error(`No agenthaul config found. Create ${CONFIG_FILES[0]} at ${root}, or pass --config <file>.`);
    }
    const mod = (await import(pathToFileURL(file).href));
    if (!mod.default)
        throw new Error(`${file} has no default export (use \`export default defineConfig({...})\`).`);
    return { config: mod.default, root, file };
}
//# sourceMappingURL=config.js.map