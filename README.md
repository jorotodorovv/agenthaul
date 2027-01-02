# agenthaul

[![M8ven Score](https://m8ven.ai/badge/mcp/jorotodorovv/agenthaul)](https://m8ven.ai/mcp/jorotodorovv/agenthaul?s=readme) [![npm](https://img.shields.io/npm/v/agenthaul)](https://www.npmjs.com/package/agenthaul) [![Docs](https://img.shields.io/badge/docs-mintlify-18E299)](https://agenthaul.mintlify.site/)

Haul heavy dev work off your laptop. agenthaul uploads your working tree to a cloud machine, runs your checks there, boots a cloud Android phone for UI checks, and posts screenshots to your pull request. It's built for coding agents running in parallel, and works the same for people and CI.

```sh
bunx agenthaul check typecheck test        # your repo's checks, on a remote machine
bunx agenthaul run --artifact 'app/build/outputs/**/*.apk' -- ./gradlew assembleDebug
vm=$(bunx agenthaul phone up)              # a cloud Android phone, in about 30 seconds
bunx agenthaul phone open "$vm" exp://u.expo.dev/...
bunx agenthaul phone shot "$vm" home.png
bunx agenthaul publish --pr 123 home.png::"Home, dark mode"
bunx agenthaul phone down "$vm"
```

Machines come from five built-in providers: [Freestyle](https://freestyle.sh) VMs (through Freestyle's own SDK), [Instabox](https://instabox.sh) machines (through its REST API), [GitHub Codespaces](https://github.com/features/codespaces) (through your `gh` CLI login), [Modal](https://modal.com) Sandboxes (through Modal's TypeScript SDK), and any Linux host you can `ssh` into: Oracle Cloud, a Google Cloud VM, a home server, exe.dev. Adding another is one small interface (see [Providers](#providers)).

## Quick Start

Go from zero to a first verified remote run in one command (works with nothing preinstalled):

```sh
npx agenthaul init
# or
bunx agenthaul init
```

`init` walks you through choosing a provider (Instabox, Freestyle, GitHub Actions, GitHub Codespaces, Modal, or SSH) with free-tier notes, prompts only for the keys that provider needs (masked, stored in `.env.local` with `0600` permissions, and added to `.gitignore`), writes a ready-to-run config with sensible defaults, validates capability requirements before boot (KVM, GPU, persistence, macOS), and runs a quick smoke test. Re-running `init` safely lets you keep, extend (add another provider), or overwrite your existing config.

For unattended or coding-agent setup, pass flags and supply keys via environment variables or `.env.local`:

```sh
INSTABOX_API_KEY=... npx agenthaul init --non-interactive --provider instabox --preset t3os --write-env
```

## Why

- **Your laptop stays usable.** Five agents running `turbo test` at once will melt a laptop. On a remote machine they queue fairly and reuse a warm cache.
- **Agents get a real phone.** `phone ui` lists on-screen labels with tap points, `phone tap` taps by label, and `phone shot` saves a PNG the agent can look at. Maestro flows run on the same phone, and the phone lifecycle is property-tested against VM leaks, double-destroys, and concurrent task races.
- **Results land where reviewers look.** `publish` uploads screenshots to a GitHub branch or any S3-compatible bucket and comments them on the PR as a table.

## Install

### One runtime for multiple projects

Install the CLI and MCP runtime once with `npm install -g agenthaul`. In each configured repo run `npm install -D @agenthaul/sdk zod@4`. Import config helpers and provider factories from [`@agenthaul/sdk`](sdk/README.md). Upgrade the runtime with `npm update -g agenthaul` and reconnect MCP clients. Compatible runtime updates leave project lockfiles unchanged.

### Project-local runtime

Run directly with `bunx` or `npx`, or add it to a repository as a dev dependency:

```sh
bunx agenthaul --help
# or
npx agenthaul --help
```

```sh
bun add -d agenthaul
# or: npm install -D agenthaul

# Freestyle and Modal ship as optional runtime dependencies.
```

It needs Node 22.13+ (23.4+ on the Node 23 line) or Bun. A TypeScript config file (`agenthaul.config.ts`) needs Bun or Node 23.6+; `agenthaul.config.mjs` works everywhere.

Also mirrored to [GitHub Packages](https://github.com/jorotodorovv/agenthaul/packages) as `@jorotodorovv/agenthaul`. GitHub Packages requires a token with `read:packages` even for public packages — add to `.npmrc` and install:

```ini
@jorotodorovv:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

```sh
bun add -d @jorotodorovv/agenthaul
# or: npm install -D @jorotodorovv/agenthaul
```

[Release Please](CONTRIBUTING.md#ci--releases) versions the runtime (`v<version>`) and project SDK (`sdk-v<version>`) independently. Each release publishes to npm with provenance. The runtime also ships to GitHub Packages as `@jorotodorovv/agenthaul`.

### Agent skill

From your project root, install the [agenthaul skill](skills/agenthaul/SKILL.md) with [skills.sh](https://skills.sh/docs).

```sh
npx skills add jorotodorovv/agenthaul
```

The skill teaches your agent to run remote checks, test mobile apps and publish screenshots. It uses your existing CLI or [MCP server](#mcp-server--custom-tools). Once you've [configured your project](#configure), try asking your agent to “run the configured checks with agenthaul and summarize any failures.”

## Configure

The CLI prefers an explicit `--config <file>`, then searches the Git root, `.agenthaul/` and `tools/agenthaul/` for `agenthaul.config.*`. Configs are also checked against static provider capability metadata at load time (for example, binding `phone` to a non-KVM provider, setting `gpu` on a non-GPU provider, using `persistent` on Modal, or pointing simulator options at a Linux runner fails before boot; host-dependent SSH capabilities warn and suggest `probe`).

Example local `agenthaul.config.ts` at the repository root:

```ts
import { instabox } from "agenthaul/instabox";
import { freestyle } from "agenthaul/freestyle";
import { defineConfig, fromEnv, githubBranchSink } from "agenthaul";

export default defineConfig({
  check: {
    // One persistent machine keeps caches warm; parallel runs queue for it.
    machine: { provider: instabox({ apiKey: fromEnv("INSTABOX_API_KEY") }), persistent: { name: "ci-box" } },
    setup: "bun install --frozen-lockfile",
    steps: {
      typecheck: "bun x turbo run typecheck",
      test: "bun x turbo run test",
    },
    forwardEnv: ["CONVEX_DEPLOYMENT"],
    env: { TURBO_CACHE_DIR: "~/.cache/turbo" },
  },
  phone: {
    // A fresh machine per phone, deleted after an hour even if nobody calls `phone down`.
    machine: { provider: freestyle({ apiKey: fromEnv("FREESTYLE_API_KEY") }), lifetimeMinutes: 60 },
    image: { snapshot: "my-android", label: () => "Expo SDK 58" },
    expoGo: { sdk: () => "58" },
  },
  sinks: { default: githubBranchSink({ branch: "pr-screenshots" }) },
});
```

`fromEnv` reads the environment, then `.env.local` in this checkout, then the main checkout's `.env.local`, so linked git worktrees work without copying secrets. Use `forwardEnv` to pass variables to remote commands. Phone typing has its own allowlist. Before uploading changed files (`toUpload`), agenthaul also runs a built-in zero-dependency secret scanner (plus optional `gitleaks` when installed) and aborts on hardcoded keys or private key blocks without printing the matched secret values. Configure per-repo allowlists under `sync.secretScan` (`allowPaths`, `allowPatterns`, `allowRules`, `gitleaks`), annotate safe fixture lines with `agenthaul:allow-secret`, or pass `--skip-secret-scan` as an explicit escape hatch.

[`examples/expo-monorepo.config.ts`](examples/expo-monorepo.config.ts) is a complete example config: a bun and Turbo monorepo with an Expo app, Maestro flows and an image that follows `main`.

### Machines

| Spec | Behaviour |
|---|---|
| `{ provider, from?, lifetimeMinutes? }` | A fresh machine per run, deleted at the end. `lifetimeMinutes` is enforced by the provider, so a crashed run still cleans up. |
| `{ provider, persistent: { id \| name } }` | One long-lived machine, woken if it is paused. Its disk keeps package and build caches. Runs queue first-come, first-served; the queue lives on the machine, so every laptop and CI job shares it. |

Work that outlasts a provider's per-command limit (Freestyle allows 5 minutes, Instabox 10) runs as a detached job on the machine: agenthaul starts it, then polls for its output, so a 40-minute build or a dropped connection doesn't kill it.

### Providers

| Provider | Import | Notes |
|---|---|---|
| Freestyle | `freestyle({ apiKey?, snapshot?, user?, idleTimeoutMinutes? })` from `agenthaul/freestyle` | Needs the `freestyle` package. VMs have KVM and named snapshots, so this is the phone provider. Commands run as `root` unless you set `user`. |
| Instabox | `instabox({ apiKey?, template? })` from `agenthaul/instabox` | No extra package. A named machine (`persistent: { name }`) makes a good shared check machine; agenthaul wakes it when it is suspended. |
| Codespaces | `codespaces({ repo?, branch?, machine?, devcontainerPath?, location?, idleTimeoutMinutes?, retentionPeriodHours?, sshArgs? })` from `agenthaul/codespaces` | No extra package; uses your `gh` CLI login and multiplexed OpenSSH. See below. |
| Modal | `modal({ app?, image?, dockerfileCommands?, cpu?, memoryMiB?, gpu?, idleTimeoutMinutes?, volumes?, tokenId?, tokenSecret? })` from `agenthaul/modal` | Needs the `modal` package. Fast-booting ephemeral sandboxes billed per second; mount persistent Modal Volumes to keep package and build caches warm with zero idle cost. |
| SSH | `ssh({ hosts, hostKeyChecking?, sshArgs? })` from `agenthaul/ssh` | Any Linux host with bash and `setsid`. See below. |

#### Capability matrix

<!-- capability-matrix:start -->
| Provider | OS | KVM | GPU | macOS | Persistent | Snapshots | Regions | Pause |
|---|---|---|---|---|---|---|---|---|
| freestyle | linux | yes | no | no | host / plan | yes | no | auto |
| instabox | linux | no | no | host / plan | yes | no | no | suspend |
| codespaces | linux | no | no | no | yes | no | yes | stop |
| modal | linux | no | yes | no | no | no | no | none |
| ssh | linux | host / plan | host / plan | no | yes | no | no | none |
<!-- capability-matrix:end -->

API keys default to `FREESTYLE_API_KEY`, `INSTABOX_API_KEY`, and `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET` (or `~/.modal.toml` for Modal) in the environment; pass `fromEnv(...)` to read them from `.env.local` too.

Using `t3os` on Instabox? See [Instabox with `t3os`](docs/providers/instabox.mdx#instabox-with-t3os) for the `t3os` preset, when you do not need agenthaul, and what it adds around a persistent box (idle suspend/wake, snapshots, leasing extra machines and cloud phones, PR evidence, and usage caps).

For ephemeral checks on Modal with persistent cache volumes:

```ts
import { modal } from "agenthaul/modal";
import { defineConfig, fromEnv } from "agenthaul";

export default defineConfig({
  check: {
    machine: {
      provider: modal({
        tokenId: fromEnv("MODAL_TOKEN_ID"),
        tokenSecret: fromEnv("MODAL_TOKEN_SECRET"),
        image: "oven/bun:1-debian",
        idleTimeoutMinutes: 5,
        volumes: { "/cache": "agenthaul-cache" },
      }),
      lifetimeMinutes: 30,
    },
    setup: "bun install --frozen-lockfile",
    steps: { typecheck: "bun x turbo run typecheck", test: "bun x turbo run test" },
    env: { BUN_INSTALL_CACHE_DIR: "/cache/bun", TURBO_CACHE_DIR: "/cache/turbo" },
  },
});
```

For plain hosts:

```ts
import { ssh } from "agenthaul/ssh";
const pool = ssh({ hosts: [{ host: "oci-box.example.com", user: "ubuntu" }] });
// One shared host:   check: { machine: { provider: pool, persistent: { name: "ubuntu@oci-box.example.com" } }, ... }
// Any free host:     run:   { machine: { provider: pool } }
```

A persistent spec names one host, and the on-machine queue shares it. An ephemeral spec claims any free host in the pool (an atomic `mkdir` on the host, so laptops and CI never claim the same one) and, at the end, kills the processes it started and frees the host; the host's disk and caches stay. The driver uses your SSH config and agent and reuses one connection per host. It trusts a host key on first contact and refuses a changed one.

For GitHub Codespaces (uses your existing `gh auth login`, no API key needed):

```ts
import { codespaces } from "agenthaul/codespaces";
const cs = codespaces({ repo: "owner/repo", machine: "basicLinux32gb" });
// One persistent codespace (woken automatically when stopped):
//   check: { machine: { provider: cs, persistent: { name: "my-ci-codespace" } }, ... }
// Ephemeral codespace (deleted when done; repo defaults to git origin):
//   run:   { machine: { provider: cs } }
```

GitHub Free accounts include 120 core-hours/month (60 hours on a 2-core `basicLinux32gb` machine) and 15 GB-month of storage. To conserve free-tier quota, `codespaces()` defaults to a 15-minute idle timeout (`idleTimeoutMinutes: 15`) and immediate deletion on stop (`retentionPeriodHours: 0`) for ephemeral codespaces. The devcontainer image must include an SSH server (GitHub's default universal image does; custom containers can enable `ghcr.io/devcontainers/features/sshd:1`).

A provider is an object with nine members (`name`, `maxExecMs`, `create`, `lookup`, `wake`, `exec`, `write`, `read`, `destroy`, plus optional `suspend` for workspaces, `list` for reaping and `images` for named snapshots); see [`src/core/provider.ts`](src/core/provider.ts). [`conformance/suite.ts`](conformance/suite.ts) is the test suite every provider must pass.

### Batch CI Runners (iOS Simulator & Checks)

For Apple Silicon **iOS Simulator** runs, Maestro UI tests, and offloaded build/lint/test checks without an always-on Mac, configure an `ios` section backed by one or more `BatchRunner`s (zero extra packages):

| Runner | Import | Notes |
|---|---|---|
| GitHub Actions | `githubActions({ repo?, token?, workflow?, machine?, apiUrl?, pollIntervalMs? })` from `agenthaul/github-actions` | Uses `GITHUB_TOKEN`, `GH_TOKEN`, or your `gh auth login`. Defaults to `macos-latest` (Apple Silicon); also supports `macos-15` or `ubuntu-latest`. Unlimited free minutes on public repos; on private repos, GitHub Free includes **2,000 Linux min/mo** (10x multiplier for macOS, i.e. **~200 macOS min/mo**). |
| Codemagic | `codemagic({ appId?, apiToken?, workflow?, instanceType?, apiUrl? })` from `agenthaul/codemagic` | Uses `CODEMAGIC_APP_ID` and `CODEMAGIC_API_TOKEN` (or `.env.local` via `fromEnv(...)`). Free tier includes **500 Apple Silicon Mac mini M2 min/mo** (`instanceType: "mac_mini_m2"` default) and also supports `"linux_x2"` for Linux checks. |

Configure a single `runner` or pool multiple named `runners` and switch with `--runner <name>`:

```ts
import { githubActions } from "agenthaul/github-actions";
import { codemagic } from "agenthaul/codemagic";
import { defineConfig, fromEnv, githubBranchSink } from "agenthaul";

export default defineConfig({
  ios: {
    runners: {
      gha: githubActions({ machine: "macos-latest" }),
      codemagic: codemagic({
        appId: fromEnv("CODEMAGIC_APP_ID"),
        apiToken: fromEnv("CODEMAGIC_API_TOKEN"),
        // workflow: "agenthaul-ios",      // default
        // instanceType: "mac_mini_m2",    // default (or "linux_x2" for Linux checks)
      }),
    },
    defaultRunner: "gha",
    device: "iPhone 16",
    setup: "bun install --frozen-lockfile",
    expoGo: { sdk: () => "58" },
    maestro: { dir: ".maestro", appId: "host.exp.Exponent" },
    checks: {
      typecheck: "bun run typecheck",
      lint: "bun run lint",
      test: "bun test",
    },
  },
  sinks: { default: githubBranchSink({ branch: "pr-screenshots" }) },
});
```

Generate and commit starter workflow file(s) once, then trigger simulator or check runs from your local working tree. Clean pushed branches run directly; dirty working trees are snapshotted to a temporary remote branch (filtered so gitignored files and `.env*` secrets never leave your laptop) and deleted once the build finishes:

```sh
bunx agenthaul ios init                                              # writes .github/workflows/agenthaul-ios.yml and/or codemagic.yaml
bunx agenthaul ios run --url exp://u.expo.dev/... --out ios-shots    # boots Apple Silicon iOS Simulator, runs Maestro, downloads screenshots
bunx agenthaul publish --pr 123 ios-shots/final.png::"iOS Simulator"
bunx agenthaul ios check --machine ubuntu-latest typecheck lint test # runs ios.checks on Linux to preserve macOS minutes
bunx agenthaul ios exec --runner codemagic --machine linux_x2 -- bun run build
bunx agenthaul ios exec --artifact 'build/**/*.app' -- xcodebuild -scheme MyApp -sdk iphonesimulator
```

### Tier Limits & Built-in Optimizations

Every provider and batch CI runner has different free/paid caps, timeouts, and billing traps. agenthaul works around them automatically so both free tiers and paid plans go much further—see [Tier limits and optimizations](https://agenthaul.mintlify.site/docs/limits) for the full free vs. paid comparison, runtime constraints, and cross-provider optimizations.

| Target | Free Tier (Summary) | Paid Tiers (Summary) | Key `agenthaul` Workarounds & Optimizations |
|---|---|---|---|
| **Freestyle** *(VM)* | 200 vCPU-h, 400 GiB RAM-h, 60k GiB storage-h, 50 GB egress/mo; fixed 4 vCPU / 8 GiB / 32 GiB; 10 concurrent / 10 snapshots; ephemeral only (hard stop). | Hobby ($50/mo min, 1:1 credit) to Pro ($500/mo min): up to 32 vCPU / 64 GiB / 256 GiB, 40–400 concurrent, persistent VMs & custom sizing. | Detached `Machine.job` bypasses the 5-min `exec` cap; hard `ttlSeconds` + `phone verify` `finally` cleanup; Quick Boot snapshots + local PID lock & automatic old-snapshot deletion; 4-vCPU budget tracking in `agenthaul usage`. |
| **Instabox** *(VM)* | 1 machine (4 vCPU / 8 GiB / 20 GiB disk), 5 snapshots, 100 GiB egress/mo; fixed 30m idle pause; 120m–480m max runtime w/ cooldown. | Pro ($20/mo w/ credits) to Team ($500/mo): 100–500 concurrent, up to 32 vCPU / 64 GiB / 1 TiB disk, configurable/no idle pause, unlimited runtime. | On-machine FIFO `flock` queue shares the single free machine across parallel agents & CI; auto-wake (`/resume` / `/start`); detached jobs bypass the 10-min `exec` cap; idempotent `429`/`5xx` retries; incremental sync + lockfile-cached `setup`. |
| **GitHub Codespaces** *(VM)* | Personal Free: 120 core-h + 15 GB-mo storage (Pro: 180 core-h + 20 GB-mo). Orgs have no free quota. | Pay-as-you-go: $0.09/core-h (2–32 cores) + $0.07/GB-mo storage *(billed even while stopped)*. | Defaults ephemeral runs to `idleTimeoutMinutes: 15` & `retentionPeriodHours: 0` (no idle storage leak); multiplexed OpenSSH (`ControlMaster`); 48-char `displayName` expiry tags for `reap`; detached jobs stay under idle timeout. |
| **Modal** *(VM)* | Starter ($0): $30/mo recurring credits, 250 concurrent sandboxes, 10 GPUs, max 24h lifetime. | Team ($250/mo w/ $100 credits, 10k sandboxes, 50 GPUs) & Enterprise (100k+ sandboxes); per-second active billing, $0 idle cost. | Auto-mounts persistent Modal Volumes for warm caches at $0 idle cost; enforces `timeoutMs`/`idleTimeoutMs`; tag-based `reap`; incremental stream reads survive timeouts; estimated USD tracking in `agenthaul usage`. |
| **SSH** *(VM)* | $0 on self-hosted hardware or always-free cloud VMs (OCI Always Free, GCP `e2-micro`, home server, exe.dev). | Any paid VPS/bare-metal box with full CPU/RAM/disk/KVM control and flat server pricing. | Atomic `mkdir` host-pool claiming + `AGENTHAUL_SANDBOX` `/proc` process cleanup on release; persistent FIFO queue; multiplexed OpenSSH; no artificial exec cap; supports Android `/dev/kvm`. |
| **GitHub Actions** *(CI)* | Public repos: unlimited. Private Free: 2,000 Linux min/mo (~200 macOS min at 10x multiplier), 500 MB storage, 20 concurrent (5 macOS). | Pro/Team: 3,000 Linux min/mo (~300 macOS), 1–2 GB storage; Enterprise: 50,000 min/mo, 50 GB, 50 macOS. Overages ~$0.008/m Linux, ~$0.08/m macOS. | `--machine ubuntu-latest` keeps non-iOS checks off 10x macOS; packs env into one base64 payload (<48 KiB vs 65 KB cap); UUID `run-name` correlation; 45m timeout + 7d artifact retention; dirty-tree temp branch snapshots & Ctrl-C run cancellation. |
| **Codemagic** *(CI)* | 500 free Apple Silicon Mac mini M2 min/mo, 1 concurrent build, 1 solo user, 120m build cap. | PAYG: $0.095/m M2, $0.114/m M4, $0.045/m Linux X2 (+$49/mo per concurrency). Fixed Annual: unlimited minutes + 3 concurrency from $3,990/yr. | Pools with GitHub Actions (`ios.runners`) for ~700 free private Apple Silicon min/mo; `--machine linux_x2` cuts paid check costs >50%; 60m default cap + immediate API cancel on interrupt; dirty-tree temp branches & safe signed-URL downloads. |

*Every provider also inherits content-manifest incremental sync, pre-upload secret scanning, lockfile-hashed `setup` caching, cross-provider `agenthaul reap`, local free-tier tracking (`agenthaul usage`), and optional Cloudflare Workers + R2 Turborepo remote caching. Vendor limits change frequently—see [Tier limits and optimizations](https://agenthaul.mintlify.site/docs/limits) for the full breakdown and tips on combining tiers.*

### Turborepo Remote Cache (Cloudflare Workers + R2)

Share Turborepo task hits across your laptop, remote `agenthaul check`/`run` machines (including ephemeral sandboxes), and CI runners by deploying the bundled Cloudflare Workers + R2 cache (10 GB-month R2 free tier, 100k Workers requests/day, **$0 egress**) in one command—with zero Worker files vendored into your repo:

```sh
# Option A: zero-Wrangler deploy using a Cloudflare API token (auto-discovers account, or set CLOUDFLARE_ACCOUNT_ID)
CLOUDFLARE_API_TOKEN=... bunx agenthaul cache deploy --name my-turbo-cache --team my-org --write-env

# Option B: deploy via your existing `wrangler login` session (uses a temp wrangler.toml cleaned up automatically)
bunx agenthaul cache deploy --name my-turbo-cache --team my-org --write-env
```

`cache deploy` is idempotent: it ensures the R2 bucket exists, configures the `artifacts/` object lifecycle expiry rule (`--expire-days 14` by default), sets or generates `TURBO_TOKEN` on first deploy (preserving an existing Worker secret on re-deploys when no local token is passed; pass `--write-env` to save a generated token directly to `.env.local` without printing it), deploys the bundled ES module Worker with `CACHE_BUCKET`, `ALLOWED_TEAMS` (comma-separated teams so one Worker can serve multiple repos), and optional `--read-only`, and runs an end-to-end `probeCache` roundtrip check.

Then add a `cache` block to `agenthaul.config.ts`:

```ts
import { defineConfig } from "agenthaul";

export default defineConfig({
  cache: {
    url: "https://my-turbo-cache.<your-subdomain>.workers.dev",
    team: "my-org",
    // `token` defaults to TURBO_TOKEN and `signatureKey` defaults to TURBO_REMOTE_CACHE_SIGNATURE_KEY
    // from your environment or .env.local (or pass explicit `fromEnv("...")` values).
  },
  // ...check / run / phone config
});
```

`agenthaul check` and `agenthaul run` automatically inject `TURBO_API`, `TURBO_TEAM`, `TURBO_TOKEN` (and optional `TURBO_REMOTE_CACHE_SIGNATURE_KEY`, `TURBO_REMOTE_CACHE_TIMEOUT`, `TURBO_REMOTE_CACHE_UPLOAD_TIMEOUT`) into remote commands; explicit `env` or `forwardEnv` entries override them. When `token` is unset and `allowAnonymous` is false (default), agenthaul logs a notice to stderr and skips cache injection so forks and unauthenticated checkouts still succeed.

Verify auth and read/write roundtrip any time:

```sh
bunx agenthaul cache status --probe
```

To share the same cache with local `turbo` runs on your laptop and GitHub Actions CI, export `TURBO_API`, `TURBO_TEAM`, and `TURBO_TOKEN` (as a repository Actions secret in CI).

Need to customize the Worker code yourself? Use `bunx agenthaul cache init [dir]` as an eject hatch to scaffold the full standalone Cloudflare Workers project (`src/index.ts`, `wrangler.toml`, `package.json`, `tsconfig.json`, `README.md`).

## Commands

| Command | What it does |
|---|---|
| `init [--provider name] [--preset preset] [--mode keep\|extend\|overwrite] [--non-interactive] [--no-run] [--json]` | Interactive or non-interactive onboarding from zero to a validated config, gitignored `.env.local` key storage, and first smoke run. |
| `check [--skip-secret-scan] [step...]` | Uploads the tree (tracked and untracked files, nothing gitignored, never `.env*`, keys or local settings, after scanning changed files for hardcoded secrets), runs `setup`, then each step. Prints one line per step and the failing log's tail; exits non-zero when any step fails. |
| `run [--skip-secret-scan] [--artifact glob]... [--out dir] -- <cmd>` | Scans changed files for secrets, runs any command in the uploaded tree, and copies matching files back, even when the command fails. |
| `controller init [dir]` | Create a standalone [Cloudflare workspace controller](assets/cloudflare-workspace/README.md) for existing Instabox VMs. |
| `controller <status\|up\|hold\|cancel> <name>` | Inspect a registered VM, request a start, block automatic wakes, or cancel a timer. |
| `controller schedule <name> <ISO-time>` | Schedule one wake for an idle-paused on-demand VM. |
| `controller report <name> <busy\|idle\|unknown>` | Send a Linux VM heartbeat with a machine-specific credential. |
| `workspace <status\|up\|suspend\|watch>` | Inspect, resume or explicitly suspend a persistent workspace. `watch` requires a configured idle probe. |
| `probe <check\|run\|phone> [--require <cap>]...` | Reports what the machine actually offers: KVM, GPU, CPUs, memory, free disk, sudo, tools. With `--require <cap>` (e.g. `kvm`, `gpu`, `sudo`, `systemd`, `docker`, `bun`), exits `0` when all requirements are met and `1` when any requirement is missing. |
| `phone up [--no-prepare] [--arg k=v]` / `down <id>` | Boots a phone (Quick Boot snapshot, cold boot fallback, then optional `phone.prepare`) and prints its id; deletes it. |
| `phone verify [flow] [--pr n] [--sink name] [--title text] [--prefix path] [--fail-on text]... [--out dir] [--no-prepare] [--keep-on-failure] [--reuse-phone] [--phone id] [--reuse-scope scope] [--keep-phone] [--arg k=v]...` | Atomic verification flow: `phone up` (or opt-in reuse of a healthy running phone with state reset) → Maestro → `logcat --fail-on` → `publish` (when `--pr` or `--sink` is set and screenshots exist) → guaranteed cleanup (disposable by default; `--keep-on-failure` keeps the VM for debugging on failure). |
| `phone pool [list\|clear] [--scope scope] [--all] [--json]` | Inspect or destroy opt-in reusable phones in this project's bounded pool. |
| `phone open <id> <url>` | Opens an `exp://` or deep link in Expo Go (`--browser` for the default handler). |
| `phone ui <id>` / `tap <id> <label> [n]` | Lists labels with tap points; taps the nth exact match, waiting for it and dismissing "isn't responding" dialogs. Password fields read `[password]`. |
| `phone type <id> <text>` / `type-env <id> <VAR>` | Types text; `type-env` types a variable listed in `phone.typeEnvAllowlist` from the environment or `.env.local` without printing it. |
| `phone shot <id> <file>` | Saves a screenshot here. |
| `phone maestro <id> [flow] [dir]` | Runs Maestro flows on the phone and copies screenshots and reports back. |
| `phone logcat <id> [--fail-on text]` | Prints the React Native log; exits 1 when a `--fail-on` text appears. |
| `phone image [--full]` | Builds the phone image (Android SDK, AVD, Expo Go, Maestro, Quick Boot snapshot). |
| `ios init [--runner name] [--force]` | Writes starter CI workflow file(s) (e.g. `.github/workflows/agenthaul-ios.yml`, `codemagic.yaml`) for the configured batch runner(s). |
| `ios run [--runner name] [--ref branch] [--device name] [--machine label] [--url url] [--flow path] [--out dir]` | Boots an Apple Silicon iOS Simulator on a batch CI runner, runs Expo Go/app + Maestro flows, and downloads screenshots and JUnit reports. |
| `ios check [--runner name] [--ref branch] [--machine label] [--out dir] [step...]` | Runs configured `ios.checks` (build, lint, test) on a batch CI runner (e.g. `--machine ubuntu-latest` or `linux_x2` for Linux checks) and downloads logs. |
| `ios exec [--runner name] [--ref branch] [--machine label] [--artifact glob]... [--out dir] -- <cmd>` | Runs any command on a batch CI runner and downloads matching artifacts. |
| `publish [--pr n] [--sink name] <file[::caption]>...` | Uploads files and, with `--pr`, comments them on the PR as a table. In GitHub Actions it also writes the job summary. |
| `cache deploy [--name worker] [--bucket r2] [--team slug[,slug2]] [--expire-days n] [--token tok] [--read-only] [--account-id id] [--write-env] [--no-probe] [--json]` | Idempotently provisions the R2 bucket + `artifacts/` lifecycle rule, sets/generates `TURBO_TOKEN`, deploys the bundled Cloudflare Worker (via direct Cloudflare REST API with `CLOUDFLARE_API_TOKEN`, or Wrangler fallback), and probes end-to-end. |
| `cache status [--probe] [--json]` | Checks the configured remote cache (`GET /v8/artifacts/status`); `--probe` also runs a `PUT -> HEAD -> GET -> DELETE` roundtrip without printing secrets. |
| `cache init [dir] [--name worker] [--bucket r2] [--team slug] [--force]` | Eject hatch: scaffolds a customizable standalone Cloudflare Workers + R2 Turborepo Remote Cache project (works before `agenthaul.config.ts` exists). |
| `reap [--dry-run\|--list] [--all] [--json]` | Lists or deletes agenthaul-labelled ephemeral machines that outlived their lifetime (`--all` deletes unexpired ones too; never touches persistent or unlabelled machines). |
| `usage [--month YYYY-MM] [--all] [--provider name] [--ledger path] [--json]` | Summarizes monthly machine-minutes, phone-hours, and estimated compute units per provider from `~/.agenthaul/agenthaul.db` against default or configured free-tier budgets, warning when approaching limits. |
| `tool <name> [--json <json>]` | Runs a custom tool defined under `tools` in `agenthaul.config.*` with Zod validation. |
| `mcp` | Start the stdio MCP server for the selected config. |
| `mcp --global` | Discover one trusted project from the client workspace. |
| `mcp serve [--dashboard] [--sync-url url] [--sync-host id]` | Share a trusted checkout over authenticated loopback HTTP (optionally syncing redacted history, usage, budgets, and phone slots to a Cloudflare control plane). |
| `mcp trust` / `mcp untrust` | Grant or revoke global and HTTP access for the current checkout. |
| `mcp init [--path file] [--command cmd] [--force]` | Writes or merges an `agenthaul` server entry into `.mcp.json` (pass `--path -` to print the JSON snippet; works even before `agenthaul.config.ts` exists). |
| `dashboard <init\|sync\|status\|hosts\|usage\|hook>` | Scaffold, sync to, or query the optional [Cloudflare Worker + Durable Object control plane](docs/control-plane.mdx) across multiple hosts. |

Progress goes to stderr and results to stdout, so `vm=$(agenthaul phone up)` works.

### Usage Ledger & Free-Tier Budgets

Every `acquire()` / `destroy()` / `close()` lifecycle — including cross-process `phone up` → `phone down` sessions and crashed VMs cleaned up by `agenthaul reap` — writes a lightweight session record (provider, purpose, start/end timestamps, duration, and estimated resource units; never secrets, env values, commands, or custom labels) to `~/.agenthaul/agenthaul.db` (override with `AGENTHAUL_USAGE_LEDGER` or `usage.ledgerPath`).

Run `bunx agenthaul usage` (even outside a repo, or with `--month YYYY-MM`, `--provider <name>`, `--all`, `--json`) to check monthly consumption against built-in free-tier defaults (Freestyle 200 vCPU-h, GitHub Codespaces 120 core-h, Modal $30/mo credits) or custom budgets in `agenthaul.config.ts`:

```ts
export default defineConfig({
  usage: {
    enforce: "hard",
    maxConcurrent: 8,
    warnAt: 0.8,
    budgets: {
      freestyle: { limit: 200, unit: "vcpuHours", vcpus: 4 },
      modal: { limit: 30, unit: "usd", usdPerHour: 0.063 },
      instabox: { limit: 600, unit: "machineMinutes" },
    },
  },
});
```

By default, the CLI and MCP reject work that would exceed a monthly budget and allow eight concurrent `check` and `run` calls combined. Set `usage.enforce` to `"warn"` to allow over-budget work. The concurrency cap still applies. See [Usage and budgets](docs/usage.mdx#how-admission-works) for estimates and shared ledger behavior.

## MCP Server & Custom Tools

For a single [global registration](docs/mcp.mdx#one-registration-across-repositories), use `agenthaul mcp --global`. Review each checkout before running `agenthaul mcp trust` there and reconnecting your client. Global mode loads one trusted checkout using MCP roots or the client's working directory. Revoke with `agenthaul mcp untrust` and reconnect.

For [shared jobs and phones](docs/mcp.mdx#shared-http-server), set `AGENTHAUL_MCP_TOKEN` and run `agenthaul mcp serve` in a trusted checkout. Connect with Streamable HTTP at `http://127.0.0.1:3100/mcp`. For the optional [local dashboard](http://127.0.0.1:3100/), install `@agenthaul/dashboard` alongside `agenthaul`, start with `agenthaul mcp serve --dashboard` and enter the same bearer token. Set the `X-Agenthaul-Workspace` request header to select a linked worktree. Use `agenthaul mcp serve --global` to require a trusted workspace on every request, or `agenthaul mcp install --global` to start it at login.

For multiple machines (laptop, remote VMs, CI), deploy the optional [Cloudflare Control Plane](docs/control-plane.mdx) (`agenthaul dashboard init`)—a Cloudflare Worker + SQLite Durable Object (with optional R2 log offloading)—and connect each host daemon via `--sync-url` and `--sync-host` with per-host credentials for a unified HTTPS dashboard, shared usage ledger, global budget/phone-slot coordination, and scheduled wake/reap alarms, with automatic offline fallback to local enforcement.

All modes expose the bundled skill and Markdown example as resources. To register plain stdio for one project:

```sh
bunx agenthaul mcp init                   # writes/merges .mcp.json (or pass --path - to print)
bunx agenthaul mcp                        # starts newline-delimited JSON-RPC 2.0 stdio server
```

To avoid schema bloat, `agenthaul mcp` only registers tools backed by your `agenthaul.config.*`. Requests run concurrently (with per-phone serialization for shared phone IDs) and stream MCP `notifications/progress` updates + keepalives when `_meta.progressToken` is supplied:

- `agenthaul_check` (when `check` is configured)
- `agenthaul_workspace` (when `workspace` is configured, see [workspace controls](docs/configuration.mdx#workspace))
- `agenthaul_run` (when `run` or `check` is configured)
- `agenthaul_phone_verify`, `agenthaul_phone_session`, `agenthaul_phone_act`, `agenthaul_phone_maestro` (when `phone` is configured)
- `agenthaul_publish` (when `sinks`, `phone`, or `ios` is configured)
- `agenthaul_reap` (when any machine is configured), `agenthaul_probe` (for check, run or phone machines)
- `agenthaul_usage` (when any machine or `usage` is configured)
- `agenthaul_cache_status` (when `cache` is configured)
- `agenthaul_tool_<name>` for every custom tool defined under `tools`

### Phone `prepare`, batched `phone.act`, and `tools`

**Migrating existing sign-ins** — Add the exact, case-sensitive names your phone needs to `phone.typeEnvAllowlist`, for example `typeEnvAllowlist: ["TEST_LOGIN_PIN"]`. An omitted or empty list denies all names. CLI `phone type-env` and `typeEnv` steps in `phone.prepare`, MCP `agenthaul_phone_act` and `agenthaul_phone_verify` fail at the denied step before reading or sending its value. Earlier steps may have run. Listing a variable in `forwardEnv` grants no phone typing permission.

Configure repo-specific phone setup (opening an app URL, dismissing onboarding, signing in with `typeEnv`) via `phone.prepare`, and expose repo-specific helpers via `tools` (available in both `agenthaul tool <name>` and `agenthaul mcp`):

```ts
import { z } from "zod";
import { defineConfig, defineTool } from "agenthaul";

export default defineConfig({
  phone: {
    // ...machine, image, expoGo
    prepare: async (phone, { args, env }) => {
      const url = args?.url ?? env("APP_URL");
      if (!url) return;
      const res = await phone.act([
        { action: "open", url },
        { action: "wait", ms: 2_000 },
        { action: "ui" },
      ]);
      if (!res.ok) throw new Error(res.error ?? "prepare failed");
    },
  },
  tools: {
    greet: defineTool({
      description: "Example custom tool exposed via CLI and MCP",
      input: z.object({ name: z.string().min(1) }),
      run: ({ name }) => ({ greeting: `hello ${name}` }),
    }),
  },
});
```

Run custom tools from the CLI with `bunx agenthaul tool greet --json '{"name":"world"}'`, or run an atomic phone verification in one command with `bunx agenthaul phone verify .maestro/smoke.yaml --arg url=exp://... --fail-on "Error" --pr 123`.

## Sinks

For a custom screenshot report, give the [agent skill](skills/agenthaul/SKILL.md) a Markdown example or use its [bundled reference](skills/agenthaul/references/pr-comment.md). Upload once, then post finished Markdown with `agenthaul publish --pr 123 --markdown-file review.md` or `agenthaul_publish({ pr: 123, markdown: body })`. See [custom PR comments](docs/sinks.mdx#custom-pr-comments).

| Sink | Notes |
|---|---|
| `githubPrArtifactSink({ name?, type? })` | Commit-linked Markdown/HTML galleries in the GitHub PR Artifacts tab with native image (≤10 MiB) and video (≤100 MiB) attachments, no orphan branch. Preview feature; keep branch or S3 sinks as fallback. |
| `githubBranchSink({ branch })` | A branch with no shared history, so images never bloat `main`. On a private repository only people with access see them. |
| `s3Sink({ endpoint, bucket, accessKeyId, secretAccessKey, publicUrl? })` | Cloudflare R2, AWS S3, Backblaze B2, Tigris, Supabase Storage, MinIO. agenthaul never makes objects public; set `publicUrl` to a domain you control. |
| `localSink({ dir })` | A folder. The default when no sink is configured. |

## Phones need KVM

The Android emulator needs hardware virtualization inside the machine. Most sandbox services run Firecracker microVMs or containers without it. Freestyle VMs have it, and so does any Linux host with `/dev/kvm` reachable over SSH. `agenthaul probe phone` tells you. `phone image` builds images only on Freestyle for now; on an SSH host, set up the Android SDK and AVD once (`assets/phone-image.sh` does it) and leave `image` out of the config.

## Develop

```sh
bun install
bun run typecheck && bun test test/      # unit tests
bash conformance/hosts.sh up             # four local sshd containers (Docker)
bun run test:conformance                 # provider suite + end-to-end jobs over SSH
bash conformance/hosts.sh down

# The provider suite on the real clouds (short-lived Freestyle/Modal sandboxes; Instabox named machine; optional Codespaces via CODESPACES_REPO or CODESPACES_NAME):
AGENTHAUL_LIVE=1 FREESTYLE_API_KEY=... INSTABOX_API_KEY=... INSTABOX_MACHINE=my-box MODAL_TOKEN_ID=... MODAL_TOKEN_SECRET=... bun run test:conformance live.test.ts
```

## License

MIT
