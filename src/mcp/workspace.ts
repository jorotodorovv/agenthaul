import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, isAbsolute, resolve, sep } from "node:path";
import { discoverConfig } from "../config.js";
import { log } from "../core/log.js";
import { git, repoRoot } from "../core/proc.js";

function trustFile(root: string): string {
  return join(homedir(), ".agenthaul", "trusted", createHash("sha256").update(root).digest("hex"));
}

/**
 * Share trust across a repository's registered linked worktrees by keying on the
 * main worktree (from --git-common-dir). Verify `root` appears in the common dir's
 * worktree list so an untrusted directory with a spoofed `.git` file cannot inherit trust.
 */
function trustKey(root: string): string {
  const common = git(root, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim();
  if (!common) return root;
  const commonDir = realpathSync(isAbsolute(common) ? common : resolve(root, common));
  const lines = git(commonDir, ["worktree", "list", "--porcelain"], { allowFail: true }).split(/\r?\n/);
  let main: string | undefined;
  for (const line of lines) {
    if (!line.startsWith("worktree ")) continue;
    const raw = line.slice("worktree ".length);
    if (!main) {
      try { main = realpathSync(raw); } catch { return root; }
    }
    try {
      if (realpathSync(raw) === root) return main;
    } catch {
      // Ignore stale worktree entries whose directories were deleted.
    }
  }
  return root;
}

/** Trust is local to this user's repository (and its registered linked worktrees), never read from the repo. */
export function setTrust(trusted: boolean): void {
  const root = realpathSync(repoRoot());
  const key = trustKey(root);
  const file = trustFile(key);
  if (trusted) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, key, { mode: 0o600 });
  } else {
    rmSync(file, { force: true });
    if (key !== root) rmSync(trustFile(root), { force: true });
  }
  log(`${trusted ? "Trusted" : "Removed trust for"} ${key}. Reconnect global stdio or restart the HTTP server to apply.`);
}

export function trustedConfig(cwd: string) {
  try {
    const root = realpathSync(repoRoot(cwd));
    const key = trustKey(root);
    if (readFileSync(trustFile(key), "utf8") !== key) return;
    const file = discoverConfig(root);
    if (!file) return;
    const path = relative(root, realpathSync(file));
    if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return;
    return { root, file, key };
  } catch {
    // Missing checkout, missing trust grant, or an inaccessible path.
    return undefined;
  }
}
