import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { discoverConfig } from "../config.js";
import { log } from "../core/log.js";
import { repoRoot } from "../core/proc.js";

function trustFile(root: string): string {
  return join(homedir(), ".agenthaul", "trusted", createHash("sha256").update(root).digest("hex"));
}

/** Trust is local to this user's exact checkout, never read from the repository. */
export function setTrust(trusted: boolean): void {
  const root = realpathSync(repoRoot());
  const file = trustFile(root);
  if (trusted) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, root, { mode: 0o600 });
  } else {
    rmSync(file, { force: true });
  }
  log(`${trusted ? "Trusted" : "Removed trust for"} ${root}. Reconnect global stdio or restart the HTTP server to apply.`);
}

export function trustedConfig(cwd: string) {
  try {
    const root = realpathSync(repoRoot(cwd));
    if (readFileSync(trustFile(root), "utf8") !== root) return;
    const file = discoverConfig(root);
    if (!file) return;
    const path = relative(root, realpathSync(file));
    if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return;
    return { root, file };
  } catch {
    // Missing checkout, missing trust grant, or an inaccessible path.
    return undefined;
  }
}
