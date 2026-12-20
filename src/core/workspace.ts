import { observer } from "../core/telemetry.js";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { tryParseJson } from "./json.js";
import type { Machine } from "./machine.js";
import { git } from "./proc.js";
import { assertNoSecrets } from "./secrets.js";
import { quote } from "./shell.js";
import { listFiles, tarball, type SyncOptions } from "./sync.js";

export interface Workspace {
  /** Absolute path of the uploaded tree on the machine. */
  dir: string;
  home: string;
  files: number;
  bytes: number;
}

const ManifestSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.string()),
});

/**
 * The repository's name, the same for all of its git worktrees (the main checkout's directory
 * name), so worktrees share one work directory and one warm node_modules on a shared machine.
 */
export function repoName(root: string): string {
  const common = git(root, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim();
  if (!common) return basename(root);
  return basename(dirname(isAbsolute(common) ? common : resolve(root, common)));
}

function hashFile(root: string, rel: string): string {
  const full = join(root, rel);
  const st = lstatSync(full);
  const h = createHash("sha256");
  if (st.isSymbolicLink()) {
    h.update("symlink:");
    h.update(readlinkSync(full));
  } else {
    h.update(st.mode & 0o111 ? "x:" : "f:");
    h.update(readFileSync(full));
  }
  return h.digest("hex");
}

function buildManifest(root: string, files: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) out[f] = hashFile(root, f);
  return out;
}

/**
 * Upload the working tree (see listFiles) into `~/.agenthaul/work/<repo>` on the machine.
 * Uses a content manifest so unchanged files and untracked caches (like `node_modules`) are
 * preserved across runs; only changed/new files are uploaded and removed tracked files deleted.
 */
export async function uploadTree(machine: Machine, root: string, sync?: SyncOptions): Promise<Workspace> {
  const files = listFiles(root, sync);
  const localManifest = buildManifest(root, files);
  const home = await machine.home();
  const repo = repoName(root);
  const dir = `${home}/.agenthaul/work/${repo}`;
  const manifestPath = `${home}/.agenthaul/manifests/${repo}.json`;

  await machine.must(`mkdir -p ${quote(`${home}/.agenthaul/manifests`)} ${quote(dir)}`);

  let prevFiles: Record<string, string> | undefined;
  try {
    const raw = new TextDecoder().decode(await machine.read(manifestPath));
    const parsed = tryParseJson(raw, ManifestSchema);
    if (parsed) prevFiles = parsed.files;
  } catch {
    // First sync or missing manifest; upload full tree without wiping dir (preserves node_modules).
  }

  let toUpload: string[];
  let toDelete: string[];
  if (prevFiles) {
    toUpload = files.filter((f) => prevFiles[f] !== localManifest[f]);
    const currentSet = new Set(files);
    toDelete = Object.keys(prevFiles).filter((f) => !currentSet.has(f));
  } else {
    toUpload = [...files];
    toDelete = [];
  }

  if (toUpload.length > 0) {
    assertNoSecrets(root, toUpload, sync);
  }

  for (let i = 0; i < toDelete.length; i += 200) {
    const chunk = toDelete.slice(i, i + 200);
    await machine.must(`cd ${quote(dir)} && rm -f -- ${chunk.map(quote).join(" ")}`);
  }

  let bytes = 0;
  if (toUpload.length > 0) {
    const archive = tarball(root, toUpload);
    bytes = archive.length;
    await machine.write(`${home}/.agenthaul/src.tgz`, archive);
    await machine.must(
      `tar -xzf "$HOME/.agenthaul/src.tgz" -C ${quote(dir)} && rm -f "$HOME/.agenthaul/src.tgz"`,
      { timeoutMs: 300_000 },
    );
  }

  await machine.write(manifestPath, JSON.stringify({ version: 1, files: localManifest }));
  observer.getStore()?.sync(toUpload.length, bytes);
  return { dir, home, files: files.length, bytes };
}
