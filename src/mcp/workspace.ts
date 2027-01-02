import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { computeConfigDigest, discoverConfig } from "../config.js";
import { log } from "../core/log.js";
import { gitWorktreeInfo, repoRoot } from "../core/proc.js";

const DigestEntrySchema = z.strictObject({
  configPath: z.string().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});

const TrustRecordSchema = z.strictObject({
  version: z.literal(1),
  key: z.string().min(1),
  configPath: z.string().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  worktrees: z.record(z.string().min(1), DigestEntrySchema).optional(),
});

type DigestEntry = z.infer<typeof DigestEntrySchema>;
type TrustRecord = z.infer<typeof TrustRecordSchema>;

function trustFile(root: string): string {
  return join(homedir(), ".agenthaul", "trusted", createHash("sha256").update(root).digest("hex"));
}

function readTrustRecord(file: string, key: string): TrustRecord | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    const parsed = TrustRecordSchema.safeParse(raw);
    if (!parsed.success || parsed.data.key !== key) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

function digestMatches(entry: DigestEntry | undefined, digest: DigestEntry): boolean {
  return entry !== undefined && entry.configPath === digest.configPath && entry.hash === digest.hash;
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
  return gitWorktreeInfo(root).main;
}

/** Trust is local to this user's repository (and its registered linked worktrees), never read from the repo. */
export function setTrust(trusted: boolean): void {
  const root = realpathSync(repoRoot());
  const { main: key, worktrees: registered } = gitWorktreeInfo(root);
  const file = trustFile(key);
  if (trusted) {
    const configFile = discoverConfig(root);
    if (!configFile) {
      throw new Error(`No agenthaul config found in ${root}. Create one before running \`agenthaul mcp trust\`.`);
    }
    const digest = computeConfigDigest(root, configFile);
    const entry: DigestEntry = { configPath: digest.configPath, hash: digest.hash };
    const existing = readTrustRecord(file, key);
    const nextWorktrees: Record<string, DigestEntry> = {};
    if (existing?.worktrees) {
      for (const [wtPath, wtEntry] of Object.entries(existing.worktrees)) {
        if (registered.has(wtPath) && wtPath !== key) nextWorktrees[wtPath] = wtEntry;
      }
    }

    let base: DigestEntry;
    if (root !== key && existing) {
      // Preserve the main checkout's baseline digest so trusting a linked worktree
      // with local config changes never invalidates main or sibling worktrees.
      base = { configPath: existing.configPath, hash: existing.hash };
      if (digestMatches(base, entry)) delete nextWorktrees[root];
      else nextWorktrees[root] = entry;
    } else {
      base = entry;
      for (const [wtPath, wtEntry] of Object.entries(nextWorktrees)) {
        if (digestMatches(base, wtEntry)) delete nextWorktrees[wtPath];
      }
    }

    const record: TrustRecord =
      Object.keys(nextWorktrees).length > 0
        ? { version: 1, key, configPath: base.configPath, hash: base.hash, worktrees: nextWorktrees }
        : { version: 1, key, configPath: base.configPath, hash: base.hash };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    log(`Trusted ${root} (${digest.configPath} @ ${digest.hash.slice(0, 12)}). Reconnect global stdio to apply; the HTTP daemon reloads it automatically on the next request.`);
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
    const parsed = readTrustRecord(trustFile(key), key);
    if (!parsed) return undefined;
    const file = discoverConfig(root);
    if (!file) return undefined;
    const digest = computeConfigDigest(root, file);
    const worktreeEntry =
      root !== key && parsed.worktrees && Object.hasOwn(parsed.worktrees, root)
        ? parsed.worktrees[root]
        : undefined;
    if (!digestMatches(worktreeEntry, digest) && !digestMatches(parsed, digest)) return undefined;
    return { root, file, key, hash: digest.hash };
  } catch {
    // Missing checkout, missing/legacy trust grant, invalid digest, or an inaccessible path.
    return undefined;
  }
}
