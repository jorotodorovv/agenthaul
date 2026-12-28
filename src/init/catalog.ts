import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tryParseJson } from "../core/json.js";
import { git } from "../core/proc.js";
import { parseGitHubRepo } from "../providers/codespaces.js";

export type InitProviderId =
  | "instabox"
  | "freestyle"
  | "github-actions"
  | "codespaces"
  | "modal"
  | "ssh"
  | "codemagic";

export type InitPresetId = "checks" | "t3os" | "phone" | "ios" | "gpu";
export type ConfigSection = "check" | "run" | "phone" | "ios" | "workspace";
export type ConfigImportMode = "standalone" | "sdk" | "agenthaul";
export type ConfigFormat = "auto" | "ts" | "mjs";

export interface CredentialSpec {
  envVar: string;
  label: string;
  secret: boolean;
  required: boolean;
  hint?: string;
}

export interface PresetSpec {
  id: InitPresetId;
  label: string;
  description: string;
  defaultSection: ConfigSection;
}

export interface ProviderCatalogEntry {
  id: InitProviderId;
  aliases?: readonly string[];
  label: string;
  summary: string;
  costNote: string;
  recommended?: boolean;
  kind: "provider" | "runner";
  credentials: readonly CredentialSpec[];
  presets: readonly PresetSpec[];
  defaultPreset: InitPresetId;
  optionalPackage?: string;
}

/** Primary providers shown in interactive `agenthaul init` selection (ordered with recommended default first). */
export const INIT_PROVIDERS: readonly ProviderCatalogEntry[] = [
  {
    id: "instabox",
    label: "Instabox",
    summary: "Fast Firecracker microVMs for remote checks, commands, and t3os dev boxes.",
    costNote: "Free tier: 1 machine (4 vCPU / 8 GiB / 20 GiB disk), 5 snapshots, 100 GiB egress/mo. Paid from $20/mo. No extra package.",
    recommended: true,
    kind: "provider",
    credentials: [
      {
        envVar: "INSTABOX_API_KEY",
        label: "Instabox API key",
        secret: true,
        required: true,
        hint: "Create a workspace API key at https://instabox.sh",
      },
    ],
    presets: [
      {
        id: "checks",
        label: "Remote checks",
        description: "Ephemeral by default, or persistent shared machine with --machine",
        defaultSection: "check",
      },
      {
        id: "t3os",
        label: "t3os template",
        description: "t3os dev box / checks (adds workspace config when --machine is set)",
        defaultSection: "check",
      },
    ],
    defaultPreset: "checks",
  },
  {
    id: "freestyle",
    label: "Freestyle",
    summary: "KVM-enabled VMs with named snapshots — supports cloud Android phones and remote checks.",
    costNote: "Free tier: 200 vCPU-h, 400 GiB RAM-h/mo (4 vCPU / 8 GiB, ephemeral). Paid from $50/mo. Needs optional `freestyle` package.",
    kind: "provider",
    optionalPackage: "freestyle",
    credentials: [
      {
        envVar: "FREESTYLE_API_KEY",
        label: "Freestyle API key",
        secret: true,
        required: true,
        hint: "Create an API key at https://freestyle.sh",
      },
    ],
    presets: [
      {
        id: "phone",
        label: "Cloud Android phone",
        description: "KVM emulator with Quick Boot snapshots",
        defaultSection: "phone",
      },
      {
        id: "checks",
        label: "Remote checks",
        description: "Ephemeral Freestyle VMs for repo checks",
        defaultSection: "check",
      },
    ],
    defaultPreset: "phone",
  },
  {
    id: "github-actions",
    aliases: ["gha"],
    label: "GitHub Actions",
    summary: "Batch CI runner for Apple Silicon iOS Simulator + Maestro runs and Linux checks.",
    costNote: "Unlimited on public repos; private Free: 2,000 Linux min/mo (~200 macOS min/mo at 10x). No extra package.",
    kind: "runner",
    credentials: [
      {
        envVar: "GITHUB_TOKEN",
        label: "GitHub token",
        secret: true,
        required: false,
        hint: "Optional if `gh auth login` is already configured",
      },
    ],
    presets: [
      {
        id: "checks",
        label: "Linux checks",
        description: "Uses ubuntu-latest to preserve macOS minutes",
        defaultSection: "ios",
      },
      {
        id: "ios",
        label: "iOS Simulator + checks",
        description: "Apple Silicon macos-latest simulator and checks",
        defaultSection: "ios",
      },
    ],
    defaultPreset: "checks",
  },
  {
    id: "codespaces",
    label: "GitHub Codespaces",
    summary: "Cloud Linux VMs via your existing `gh` CLI login and multiplexed OpenSSH.",
    costNote: "Personal Free: 120 core-h/mo (60h on 2-core) + 15 GB-mo storage. Orgs pay-as-you-go ($0.09/core-h). No API key needed.",
    kind: "provider",
    credentials: [],
    presets: [
      {
        id: "checks",
        label: "Remote checks",
        description: "Ephemeral with 15m idle / 0h retention to save free quota (or persistent with --machine)",
        defaultSection: "check",
      },
    ],
    defaultPreset: "checks",
  },
  {
    id: "modal",
    label: "Modal",
    summary: "Fast-booting serverless Linux sandboxes billed per second with GPUs and persistent cache Volumes.",
    costNote: "Starter ($0): $30/mo recurring credits, $0 idle cost, up to 10 GPUs. Needs optional `modal` package.",
    kind: "provider",
    optionalPackage: "modal",
    credentials: [
      {
        envVar: "MODAL_TOKEN_ID",
        label: "Modal token ID",
        secret: true,
        required: true,
        hint: "Create tokens at https://modal.com/settings/tokens (or run `modal token new`)",
      },
      {
        envVar: "MODAL_TOKEN_SECRET",
        label: "Modal token secret",
        secret: true,
        required: true,
      },
    ],
    presets: [
      {
        id: "checks",
        label: "Remote checks",
        description: "Ephemeral sandboxes with a persistent cache Volume",
        defaultSection: "check",
      },
      {
        id: "gpu",
        label: "GPU checks / runs",
        description: "Defaults to T4 GPU (override with --gpu)",
        defaultSection: "check",
      },
    ],
    defaultPreset: "checks",
  },
  {
    id: "ssh",
    label: "SSH",
    summary: "Any Linux host reachable via SSH (Oracle Cloud Always Free, GCP, Hetzner, home server, exe.dev).",
    costNote: "$0 on self-hosted or always-free cloud VMs; flat VPS pricing otherwise. No extra package.",
    kind: "provider",
    credentials: [],
    presets: [
      {
        id: "checks",
        label: "Remote checks",
        description: "Persistent SSH host with on-machine FIFO queue",
        defaultSection: "check",
      },
      {
        id: "phone",
        label: "Cloud Android phone",
        description: "KVM-capable SSH host (run `agenthaul probe phone` to verify /dev/kvm)",
        defaultSection: "phone",
      },
    ],
    defaultPreset: "checks",
  },
];

const EXTRA_PROVIDERS: readonly ProviderCatalogEntry[] = [
  {
    id: "codemagic",
    label: "Codemagic",
    summary: "Batch CI runner with 500 free Apple Silicon Mac mini M2 min/mo and Linux checks.",
    costNote: "Free tier: 500 Mac mini M2 min/mo, 1 concurrent build. Paid PAYG: $0.095/m M2, $0.045/m Linux X2. No extra package.",
    kind: "runner",
    credentials: [
      {
        envVar: "CODEMAGIC_APP_ID",
        label: "Codemagic app ID",
        secret: false,
        required: true,
        hint: "Find your app ID in the Codemagic dashboard URL",
      },
      {
        envVar: "CODEMAGIC_API_TOKEN",
        label: "Codemagic API token",
        secret: true,
        required: true,
        hint: "Create a token in Codemagic User Settings > Integrations",
      },
    ],
    presets: [
      {
        id: "ios",
        label: "iOS Simulator + checks",
        description: "Apple Silicon mac_mini_m2 simulator and checks",
        defaultSection: "ios",
      },
      {
        id: "checks",
        label: "Linux checks",
        description: "Uses linux_x2 to preserve macOS minutes",
        defaultSection: "ios",
      },
    ],
    defaultPreset: "ios",
  },
];

const ALL_PROVIDERS: readonly ProviderCatalogEntry[] = [...INIT_PROVIDERS, ...EXTRA_PROVIDERS];

/** Resolve a provider id or alias (case-insensitive) to its catalog entry. */
export function resolveProviderOption(raw: string): ProviderCatalogEntry | undefined {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  return ALL_PROVIDERS.find(
    (entry) => entry.id === normalized || entry.aliases?.includes(normalized),
  );
}

/** Parse `host`, `user@host`, `host:port`, or `user@host:port` into structured SSH host fields. */
export function parseSshHostSpec(raw: string): { host: string; user?: string; port?: number } {
  let rest = raw.trim();
  if (!rest) throw new Error("SSH host cannot be empty.");

  let user: string | undefined;
  const at = rest.indexOf("@");
  if (at > 0) {
    user = rest.slice(0, at).trim();
    rest = rest.slice(at + 1).trim();
  }

  let host = rest;
  let port: number | undefined;
  if (rest.startsWith("[")) {
    const closeBracket = rest.indexOf("]");
    if (closeBracket < 0) throw new Error(`Invalid SSH host "${raw}": missing closing ']'.`);
    host = rest.slice(1, closeBracket);
    const tail = rest.slice(closeBracket + 1);
    if (tail.startsWith(":")) {
      const p = Number(tail.slice(1));
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid SSH port in "${raw}".`);
      port = p;
    } else if (tail.length > 0) {
      throw new Error(`Invalid SSH host "${raw}".`);
    }
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon > 0 && rest.indexOf(":") === colon) {
      const maybePort = rest.slice(colon + 1);
      if (/^\d+$/.test(maybePort)) {
        const p = Number(maybePort);
        if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid SSH port in "${raw}".`);
        port = p;
        host = rest.slice(0, colon);
      }
    }
  }

  if (!host || /\s/.test(host)) throw new Error(`Invalid SSH host "${raw}".`);
  return {
    host,
    ...(user ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

const PackageJsonMetaSchema = z.object({
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

export interface RepoDefaults {
  setup?: string;
  steps: Record<string, string>;
  defaultModalImage: string;
  gitRepo?: string;
  isExpoOrMobile: boolean;
  importMode: ConfigImportMode;
  supportsTs: boolean;
  isBun: boolean;
}

/** Check whether the current runtime executes `.ts` config files natively (Bun or Node >= 23.6). */
function runtimeSupportsTs(
  versions: { bun?: string; node: string } = {
    ...(process.versions.bun ? { bun: process.versions.bun } : {}),
    node: process.versions.node,
  },
): boolean {
  if (versions.bun) return true;
  const parts = versions.node.split(".");
  const major = Number(parts[0] ?? 0);
  const minor = Number(parts[1] ?? 0);
  return major > 23 || (major === 23 && minor >= 6);
}

/** Inspect a repository to infer sensible setup, check steps, image, import mode, and repo slug defaults. */
export function detectRepoDefaults(root: string): RepoDefaults {
  const hasBunLock = existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"));
  const hasPnpmLock = existsSync(join(root, "pnpm-lock.yaml"));
  const hasYarnLock = existsSync(join(root, "yarn.lock"));
  const hasNpmLock = existsSync(join(root, "package-lock.json"));
  const hasPyProject = existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "requirements.txt"));

  const pkgPath = join(root, "package.json");
  const pkg = existsSync(pkgPath) ? tryParseJson(readFileSync(pkgPath, "utf8"), PackageJsonMetaSchema) : undefined;
  const scripts = pkg?.scripts ?? {};
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };

  const runner = hasBunLock ? "bun run" : hasPnpmLock ? "pnpm run" : hasYarnLock ? "yarn" : "npm run";
  const setup = hasBunLock
    ? "bun install --frozen-lockfile"
    : hasPnpmLock
      ? "pnpm install --frozen-lockfile"
      : hasYarnLock
        ? "yarn install --frozen-lockfile"
        : hasNpmLock
          ? "npm ci"
          : pkg
            ? "npm install"
            : undefined;

  const steps: Record<string, string> = {};
  for (const name of ["typecheck", "lint", "test"] as const) {
    if (typeof scripts[name] === "string" && scripts[name].trim().length > 0) {
      steps[name] = `${runner} ${name}`;
    }
  }
  if (Object.keys(steps).length === 0) {
    steps.smoke = "echo 'agenthaul ready'";
  }

  const defaultModalImage = hasBunLock
    ? "oven/bun:1-debian"
    : pkg
      ? "node:22-bookworm"
      : hasPyProject
        ? "python:3.12-slim"
        : "ubuntu:24.04";

  const originUrl = git(root, ["remote", "get-url", "origin"], { allowFail: true }).trim();
  const gitRepo = originUrl ? parseGitHubRepo(originUrl) : undefined;
  const isExpoOrMobile = Boolean(deps.expo || deps["react-native"]);

  const importMode: ConfigImportMode = existsSync(join(root, "node_modules", "@agenthaul", "sdk"))
    ? "sdk"
    : existsSync(join(root, "node_modules", "agenthaul"))
      ? "agenthaul"
      : "standalone";

  return {
    ...(setup !== undefined ? { setup } : {}),
    steps,
    defaultModalImage,
    ...(gitRepo !== undefined ? { gitRepo } : {}),
    isExpoOrMobile,
    importMode,
    supportsTs: runtimeSupportsTs(),
    isBun: hasBunLock,
  };
}
