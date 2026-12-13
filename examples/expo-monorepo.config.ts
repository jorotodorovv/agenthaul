// A real-world config: a bun + Turbo monorepo with an Expo app. Checks run on one
// persistent Instabox machine; the phone boots on Freestyle from a shared snapshot.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { instabox } from "agenthaul/instabox";
import { freestyle } from "agenthaul/freestyle";
import { defineConfig, defineTool, fromEnv, githubBranchSink, type Ctx } from "agenthaul";

const git = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, maxBuffer: 1 << 30 }).stdout;

/** Expo SDK major of apps/mobile, at a git ref or in the working tree. */
function expoSdk(root: string, ref?: string): string {
  const text = ref ? git(root, "show", `${ref}:apps/mobile/package.json`).toString() : readFileSync(join(root, "apps/mobile/package.json"), "utf8");
  const sdk = ((JSON.parse(text) as { dependencies?: Record<string, string> }).dependencies?.expo ?? "").match(/\d+/)?.[0];
  if (!sdk) throw new Error("apps/mobile/package.json has no pinned expo version.");
  return sdk;
}

/** The image follows main: its Expo Go and its bun package cache. */
function imageLabel({ root }: Ctx): string {
  spawnSync("git", ["fetch", "-q", "origin", "main"], { cwd: root });
  const lock = createHash("sha256").update(git(root, "show", "origin/main:bun.lock")).digest("hex").slice(0, 12);
  return `Expo SDK ${expoSdk(root, "origin/main")}, bun.lock ${lock}`;
}

const encodeIfUrl = (v: string) => (/^https?:\/\//.test(v) ? encodeURIComponent(v) : v);

const turboApi = fromEnv("TURBO_API");
const turboToken = fromEnv("TURBO_TOKEN");
const turboSignatureKey = fromEnv("TURBO_REMOTE_CACHE_SIGNATURE_KEY");

export default defineConfig({
  // Optional Turborepo Remote Cache (e.g. Cloudflare Workers + R2 via `agenthaul cache init`).
  // Enabled automatically whenever TURBO_API is set in the environment or .env.local.
  ...(turboApi
    ? {
        cache: {
          url: turboApi,
          team: fromEnv("TURBO_TEAM") ?? "my-org",
          ...(turboToken !== undefined ? { token: turboToken } : {}),
          ...(turboSignatureKey !== undefined ? { signatureKey: turboSignatureKey } : {}),
        },
      }
    : {}),

  check: {
    machine: {
      provider: instabox({ apiKey: fromEnv("INSTABOX_API_KEY") }),
      persistent: { name: fromEnv("INSTABOX_MACHINE") ?? "my-org" },
    },
    setup: "bun install --frozen-lockfile",
    steps: {
      typecheck: "bun x turbo run typecheck --ui=stream",
      lint: "bun x turbo run lint --ui=stream",
      test: "bun x turbo run test --ui=stream",
      build: "bun x turbo run build --ui=stream",
      export: "cd apps/mobile && bun run export:validate",
    },
    forwardEnv: ["CONVEX_DEPLOYMENT"],
    env: { TURBO_CACHE_DIR: "~/.cache/turbo", TURBO_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" },
  },

  phone: {
    machine: { provider: freestyle({ apiKey: fromEnv("FREESTYLE_API_KEY") }), lifetimeMinutes: 60 },
    avd: "my_app_pixel",
    expoGo: { sdk: ({ root }) => expoSdk(root) },
    // Optional hook run after boot + Expo Go (skip with `--no-prepare`).
    // Opens the requested URL and runs any repo-specific sign-in/onboarding steps.
    prepare: async (phone, { args, env }) => {
      const url = args?.url ?? env("PREVIEW_URL");
      if (!url) return;
      const result = await phone.act([
        { action: "open", url },
        { action: "wait", ms: 3_000 },
        { action: "ui" },
      ]);
      if (!result.ok) throw new Error(result.error ?? "Phone prepare failed.");
    },
    maestro: {
      // Flows that use ${PREVIEW_URL} get the PR's published preview and share-import test URLs.
      env: ({ flows, env }): Record<string, string> => {
        if (!flows.includes("PREVIEW_URL")) return {};
        const preview =
          env("PREVIEW_URL") ??
          spawnSync("bash", ["scripts/preview-url.sh", "preview-url", ...(env("PREVIEW_BRANCH") ? [env("PREVIEW_BRANCH")!] : [])]).stdout.toString().trim();
        if (!preview) throw new Error("PREVIEW_URL is required for these flows (set it, or make `preview-url.sh` succeed).");
        return {
          PREVIEW_URL: preview.replace(/\/$/, ""),
          VALID_URL: encodeIfUrl(env("VALID_URL") ?? env("TEST_VALID_URL") ?? "https://example.com/items/demo"),
          INVALID_URL: encodeIfUrl(env("INVALID_URL") ?? env("TEST_INVALID_URL") ?? "https://example.com/invalid"),
        };
      },
    },
    image: {
      snapshot: "my-app-android",
      label: imageLabel,
      autoRebuild: true,
      expoSdk: ({ root }) => `${expoSdk(root, "origin/main")}.0.0`,
      // Same Expo SDK: only refresh the package cache (under a minute) instead of a full build.
      reuse: (current, want) => current.split(",")[0] === want.split(",")[0],
      warm: ({ root }) => ({
        files: { "/tmp/agenthaul-main.tgz": git(root, "archive", "--format=tar.gz", "origin/main") },
        script:
          'set -e; export PATH="$HOME/.bun/bin:$PATH"; rm -rf ~/warm && mkdir -p ~/warm && tar -xzf /tmp/agenthaul-main.tgz -C ~/warm; ' +
          "(cd ~/warm && bun install --frozen-lockfile >/dev/null); rm -rf ~/warm",
      }),
    },
  },

  sinks: {
    // Screenshots live on a branch with no shared history, so main never carries images.
    default: githubBranchSink({ branch: "pr-screenshots" }),
  },

  // Repo-specific custom tools exposed via both `agenthaul tool <name>` and `agenthaul mcp`.
  tools: {
    preview_url: defineTool({
      description: "Resolve the Expo preview URL for the current or specified git branch.",
      input: z.object({
        branch: z.string().min(1).optional(),
      }),
      run: ({ branch }, { env }) => {
        const fromEnvUrl = env("PREVIEW_URL");
        if (fromEnvUrl && !branch) return { url: fromEnvUrl.replace(/\/$/, "") };
        const targetBranch = branch ?? env("PREVIEW_BRANCH");
        const resolved = spawnSync("bash", [
          "scripts/preview-url.sh",
          "preview-url",
          ...(targetBranch ? [targetBranch] : []),
        ])
          .stdout.toString()
          .trim();
        if (!resolved) {
          throw new Error("Could not resolve preview URL (set PREVIEW_URL or ensure scripts/preview-url.sh succeeds).");
        }
        return { url: resolved.replace(/\/$/, "") };
      },
    }),
  },
});
