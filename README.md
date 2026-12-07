# agenthaul

Haul heavy dev work off your laptop. agenthaul uploads your working tree to a cloud machine, runs your checks there, boots a cloud Android phone for UI checks, and posts screenshots to your pull request. It's built for coding agents running in parallel, and works the same for people and CI.

```sh
bunx agenthaul check typecheck test        # your repo's checks, on a remote machine
bunx agenthaul run -- ./gradlew assembleDebug --artifact 'app/build/outputs/**/*.apk'
vm=$(bunx agenthaul phone up)              # a cloud Android phone, in about 40 seconds
bunx agenthaul phone open "$vm" exp://u.expo.dev/...
bunx agenthaul phone shot "$vm" home.png
bunx agenthaul publish --pr 123 home.png::"Home, dark mode"
bunx agenthaul phone down "$vm"
```

Machines come from [provider-layer](https://github.com/jorotodorovv/agenthaul) (one TypeScript API over E2B, Daytona, Vercel Sandbox, Modal, Instabox, Freestyle and others), plus a built-in SSH driver for any Linux host you can `ssh` into: Oracle Cloud, a Google Cloud VM, a home server, exe.dev.

## Why

- **Your laptop stays usable.** Five agents running `turbo test` at once will melt a laptop. On a remote machine they queue fairly and reuse a warm cache.
- **Agents get a real phone.** `phone ui` lists on-screen labels with tap points, `phone tap` taps by label, and `phone shot` saves a PNG the agent can look at. Maestro flows run on the same phone.
- **Results land where reviewers look.** `publish` uploads screenshots to a GitHub branch or any S3-compatible bucket and comments them on the PR as a table.

## Install

```sh
bun add -d agenthaul agenthaul-providers
```

It needs Node 22+ or Bun. A TypeScript config file needs Bun (or Node 23.6+); `agenthaul.config.mjs` works everywhere.

## Configure

`agenthaul.config.ts` at the repository root:

```ts
import { instabox } from "agenthaul-providers/instabox";
import { freestyle } from "agenthaul-providers/freestyle";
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

`fromEnv` reads the environment, then `.env.local` in this checkout, then the main checkout's `.env.local`, so linked git worktrees work without copying secrets. Keys stay on your machine: only the variables you list in `forwardEnv` reach the remote one.

[`examples/expo-monorepo.config.ts`](examples/expo-monorepo.config.ts) is a complete real-world config: a bun and Turbo monorepo with an Expo app, Maestro flows and an image that follows `main`.

### Machines

| Spec | Behaviour |
|---|---|
| `{ provider, from?, lifetimeMinutes? }` | A fresh machine per run, deleted at the end. `lifetimeMinutes` is enforced by the provider, so a crashed run still cleans up. |
| `{ provider, persistent: { id \| name \| key } }` | One long-lived machine. Its disk keeps package and build caches. Runs queue first-come, first-served; the queue lives on the machine, so every laptop and CI job shares it. |

Any provider-layer provider works. For plain hosts:

```ts
import { ssh } from "agenthaul";
const pool = ssh({ hosts: [{ host: "oci-box.example.com", user: "ubuntu" }] });
// check: { machine: { provider: pool, persistent: { key: "checks" } }, ... }
```

The SSH driver passes provider-layer's conformance suite. It uses your SSH config and agent, trusts a host key on first contact and refuses a changed one, and needs `/workspace` on the host (it creates it with passwordless `sudo` when it can).

## Commands

| Command | What it does |
|---|---|
| `check [step...]` | Uploads the tree (tracked and untracked files, nothing gitignored, never `.env*`, keys or local settings), runs `setup`, then each step. Prints one line per step and the failing log's tail; exits non-zero when any step fails. |
| `run [--artifact glob]... [--out dir] -- <cmd>` | Runs any command in the uploaded tree and copies matching files back, even when the command fails. |
| `probe <check\|run\|phone>` | Reports what the machine actually offers: KVM, CPUs, memory, free disk, sudo, tools. |
| `phone up` / `down <id>` | Boots a phone (Quick Boot snapshot, cold boot fallback) and prints its id; deletes it. |
| `phone open <id> <url>` | Opens an `exp://` or deep link in Expo Go (`--browser` for the default handler). |
| `phone ui <id>` / `tap <id> <label> [n]` | Lists labels with tap points; taps the nth exact match, waiting for it and dismissing "isn't responding" dialogs. Password fields read `[password]`. |
| `phone type <id> <text>` / `type-env <id> <VAR>` | Types text; `type-env` types a secret from `.env.local` without printing it. |
| `phone shot <id> <file>` | Saves a screenshot here. |
| `phone maestro <id> [flow] [dir]` | Runs Maestro flows on the phone and copies screenshots and reports back. |
| `phone logcat <id> [--fail-on text]` | Prints the React Native log; exits 1 when a `--fail-on` text appears. |
| `phone image [--full]` | Builds the phone image (Android SDK, AVD, Expo Go, Maestro, Quick Boot snapshot). |
| `publish [--pr n] [--sink name] <file[::caption]>...` | Uploads files and, with `--pr`, comments them on the PR as a table. In GitHub Actions it also writes the job summary. |

Progress goes to stderr and results to stdout, so `vm=$(agenthaul phone up)` works.

## Sinks

| Sink | Notes |
|---|---|
| `githubBranchSink({ branch })` | A branch with no shared history, so images never bloat `main`. On a private repository only people with access see them. |
| `s3Sink({ endpoint, bucket, accessKeyId, secretAccessKey, publicUrl? })` | Cloudflare R2, AWS S3, Backblaze B2, Tigris, Supabase Storage, MinIO. agenthaul never makes objects public; set `publicUrl` to a domain you control. |
| `localSink({ dir })` | A folder. The default when no sink is configured. |

## Phones need KVM

The Android emulator needs hardware virtualization inside the machine. Most sandbox providers run Firecracker microVMs or containers without it. Freestyle VMs have it, and so does any Linux host with `/dev/kvm` reachable over SSH. `agenthaul probe phone` tells you.

## Develop

```sh
bun install
bun run typecheck && bun test test/      # unit tests
bash conformance/hosts.sh up             # four local sshd containers (Docker)
bun run test:conformance                 # provider-layer conformance + end-to-end jobs over SSH
bash conformance/hosts.sh down
```

## License

MIT
