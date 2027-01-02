import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { computeConfigDigest, discoverConfig } from "../config.js";
import { log } from "../core/log.js";
import { git, repoRoot } from "../core/proc.js";

const TrustRecordSchema = z.strictObject({
  version: z.literal(1),
  key: z.string().min(1),
  configPath: z.string().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});

function trustFile(root: string): string {
  return join(homedir(), ".agenthaul", "trusted", createHash("sha256").update(root).digest("hex"));
}

/** Resolve the canonical Git checkout root containing `cwd`, or undefined outside Git. */
export function canonicalGitRoot(cwd: string = process.cwd()): string | undefined {
  try {
    return realpathSync(repoRoot(cwd));
  } catch {
    return undefined;
  }
}

/**
 * Share trust across a repository's registered linked worktrees by keying on the
 * main worktree (from --git-common-dir). Verify `root` appears in the common dir's
 * worktree list so an untrusted directory with a spoofed `.git` file cannot inherit trust.
 */
export function trustKey(root: string): string {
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
    const configFile = discoverConfig(root);
    if (!configFile) {
      throw new Error(`No agenthaul config found in ${root}. Create one before running \`agenthaul mcp trust\`.`);
    }
    const digest = computeConfigDigest(root, configFile);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({ version: 1, key, configPath: digest.configPath, hash: digest.hash }),
      { mode: 0o600 },
    );
    log(`Trusted ${key} (${digest.configPath} @ ${digest.hash.slice(0, 12)}). Reconnect global stdio or restart the HTTP server to apply.`);
  } else {
    rmSync(file, { force: true });
    if (key !== root) rmSync(trustFile(root), { force: true });
    log(`Removed trust for ${key}. Reconnect global stdio or restart the HTTP server to apply.`);
  }
}

export function trustedConfig(cwd: string): { root: string; file: string; key: string; hash: string } | undefined {
  try {
    const root = realpathSync(repoRoot(cwd));
    const key = trustKey(root);
    const raw: unknown = JSON.parse(readFileSync(trustFile(key), "utf8"));
    const parsed = TrustRecordSchema.safeParse(raw);
    if (!parsed.success || parsed.data.key !== key) return undefined;
    const file = discoverConfig(root);
    if (!file) return undefined;
    const digest = computeConfigDigest(root, file);
    if (parsed.data.configPath !== digest.configPath || parsed.data.hash !== digest.hash) return undefined;
    return { root, file, key, hash: digest.hash };
  } catch {
    // Missing checkout, missing/legacy trust grant, invalid digest, or an inaccessible path.
    return undefined;
  }
}
