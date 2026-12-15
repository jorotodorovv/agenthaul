# Roadmap and landscape

Every idea from the design discussions, where it stands, and which products elsewhere it competes with or plugs into. Folded in from the December 2026 ecosystem landscape survey; commercial plans and quotas change frequently, so check each project's own documentation for current terms.

## Where agenthaul fits

agenthaul keeps the agent on the developer's machine and moves the **work** to cloud machines. Neighbouring tools move the **agent** instead (vmbridge, Sandcastle, Cursor cloud agents, Depot Managed Agents, Devin), or accelerate **CI for pushed commits** (Depot, Blacksmith, Namespace, WarpBuild). Underneath, it talks to each machine provider directly (Freestyle's own SDK, Instabox's REST API, GitHub Codespaces via `gh` + OpenSSH, Modal's SDK, SSH) through one small `Provider` interface, rather than through a sandbox abstraction layer: the few things agenthaul needs (bash, long detached jobs, files, named snapshots, hard lifetimes) are easier to get right per provider than to work around in a generic layer.

The research found seven gaps nobody fills. agenthaul v0.1 already covers three and is set up for the rest:

| Gap | Status |
|---|---|
| An SSH provider in any sandbox abstraction layer, so Oracle, GCP, home servers and exe.dev are reachable | **Shipped** (`agenthaul/ssh`, passes agenthaul's provider suite) |
| Local working tree → remote checks, with a fair queue for parallel agents on one free machine | **Shipped** (`check`, `run`, on-machine FIFO queue) |
| Open-source, agent-ready cloud Android phone on any KVM host (Quick Boot, Expo Go, Maestro, tap by label, hard lifetime) | **Shipped** (`phone`) |
| PR evidence (screenshots, recordings) from local agents, not just from one vendor's VMs | Screenshots **shipped** (`publish`); recordings next |
| Remote adb, so mobile-mcp, Maestro Studio and Android Studio can drive a cloud phone | Next |
| A probe-backed provider capability matrix (KVM, snapshots, free tier) | `probe` **shipped**; the published matrix is later |
| Routing by capability ("needs KVM", "needs persistence") with fallback | Later |

## Closest competitors

| Product | Overlap | Their edge | agenthaul's edge |
|---|---|---|---|
| **Expo Simulators** (EAS) | `phone`, for Expo apps | iOS too, live preview, recordings, polished agent skill | Free-tier VMs or your own host, any provider, Maestro and logcat in one pipeline, no Expo plan; usage-billed beyond a monthly free allowance |
| **Depot Managed Agents and Sandboxes** | `run`, `check` | One compute pool for CI, sandboxes and agents; MCP | Open source, free tiers and your own machines, works with the agent you already run locally |
| Appetize AI, Genymotion SaaS, Limrun, Mobilebox | `phone` | Hosted, no setup, some real devices | Open source, self-hostable, no per-minute bill |
| Cursor cloud agents, Devin | PR evidence | Built into their agents | Works for any local agent (Claude Code, Codex CLI, OpenCode) |
| Maestro Cloud | Hosted Maestro flows | Managed device fleet | Same flow files on your own phone |

## Ideas

Status: **v0.1** shipped, **next** (v0.2), **later**, **no** (non-goal). "Plugs into" lists products agenthaul would call, feed or be called by.

### Running work remotely

| Idea | Status | Plugs into / compared with |
|---|---|---|
| `run -- <cmd>`: any command in the uploaded tree, artifacts copied back | v0.1 | nektos/act (`run -- act`), Playwright (`run -- npx playwright test`) |
| `check`: setup plus named steps, one line per step, failing tail, warm caches | v0.1 | Turborepo, Nx |
| Persistent machine with a fair on-machine queue shared by laptops and CI | v0.1 | vmbridge capacity rules (turns per vCPU, memory, disk) as a model for scale-out |
| Git-aware upload that never sends `.env*`, keys or local settings | v0.1 | Sandcastle's "secrets only via env" stance |
| Provider-enforced hard lifetimes, so crashed runs still clean up | v0.1 | Expo's 115-minute session cap |
| `probe`: KVM, CPUs, memory, disk, sudo, tools, measured on the machine | v0.1 | Cirrus CI's `kvm: true` task flag |
| Shared Turbo remote cache integration (`cache` config, `cache init` Cloudflare Workers + R2 template, `cache status --probe`) | v0.2 | Cloudflare Workers + R2, ducktors/turborepo-remote-cache, Vercel Remote Cache |
| Secret scan before every upload (`sync.secretScan` + optional `gitleaks`) | v0.2 | gitleaks, osv-scanner |
| Whole-run result cache keyed by git tree hash and steps | later | Nx Cloud, Turbo |
| Per-agent isolated workspaces on one machine instead of a queue | later | Dagger container-use, Sandcastle branch strategies |
| Distributing one check's tasks across machines | later | Nx Agents (DTE), Bazel remote execution (BuildBuddy, EngFlow) |
| Capability routing and provider fallback (e.g. Instabox queue long → Freestyle or E2B) | later | ComputeSDK multi-provider |
| Offloaded Android APK and Gradle builds | later (`run` already does it by hand) | EAS Build, Codemagic, Bitrise |
| Metro dev server on the machine behind a preview URL, instead of `--tunnel` from the laptop | later | Freestyle TLS rules, Instabox published ports |
| Scheduled jobs (nightly Maestro sweep on main, capability probes) | later | GitHub Actions schedules |
| GitHub Action wrapper, so CI uses the same jobs, sinks and reporters | later | WarpBuild and RunsOn nested-virtualization runners, reactivecircus/android-emulator-runner |
| Running coding agents themselves on cloud VMs | no | vmbridge, Sandcastle, Cursor, Depot do this |

### The phone

| Idea | Status | Plugs into / compared with |
|---|---|---|
| Emulator on any KVM machine, Quick Boot with cold-boot fallback, Expo Go kept on the app's SDK (opens `exp://` preview URLs from EAS Update or local dev servers) | v0.1 | Expo Simulators, Genymotion, budtmo/docker-android, EAS Build/Update |
| `ui` / `tap` by label / `type` / `type-env` / `shot`, password fields masked | v0.1 | mobile-mcp's accessibility-tree tools |
| Maestro flows with env forwarding and artifacts | v0.1 | Maestro CLI and MCP, Maestro Cloud |
| [mobilewright](https://github.com/mobile-next/mobilewright) as an alternative Playwright-style test runner on top of a phone | later | mobile-next/mobilewright, Playwright |
| `logcat --fail-on` (font errors, crashes) | v0.1 | mobile-mcp `mobile_list_crashes` as a model for richer crash tools |
| Image builds with a staleness label, automatic rebuild and fast cache-only refresh | v0.1 (Freestyle) | Freestyle snapshots |
| `phone verify`: atomic up (with optional `phone.prepare`) → `act` / Maestro → `logcat --fail-on` → `publish` → `down`, cleaning up on every path | v0.2 | Expo's `eas simulator:start` skill flow |
| Screen recordings (adb screenrecord → GIF/MP4) in PRs | next | Expo Simulators, Cursor artifacts, Devin |
| Remote adb bridge: attach mobile-mcp, Maestro Studio or Android Studio to the cloud phone | next | mobile-mcp `--listen`, Appium MCP |
| Warm phone from a memory snapshot of a booted emulator (skip boot) | next | Freestyle memory snapshots |
| Phone images on other KVM hosts (SSH, Instabox snapshots) and a docker-android image option | later | budtmo/docker-android, redroid |
| Expo Simulators as an optional phone backend | later | EAS Simulators REST API |
| Real devices | no | BrowserStack, Sauce Labs, AWS Device Farm, Firebase Test Lab (batch virtual/physical), Mobile Next Cloud (escalation path) |
| iOS Simulator via batch CI runners (`ios init`/`run`/`check`/`exec` on GitHub Actions & Codemagic, Maestro executed by `ios run`) | shipped (`src/presets/ios.ts`, `src/runners/github-actions.ts`, `agenthaul/codemagic`) | Expo Simulators, Limrun, Codemagic, GitHub Actions |
| Interactive iOS phone: macOS provider + simulator primitives (boot, install `.app`, deep link, `ui`/`tap`, `simctl io screenshot`, Maestro, publish) at parity with Android `phone verify` | later | Mobilebox, Bitrise RDE, Namespace, Scaleway/owned Mac mini + Tart |

### Artifacts, sinks and reporters

| Idea | Status | Plugs into / compared with |
|---|---|---|
| GitHub orphan-branch sink (isolated history, `main` never carries images), S3-compatible sink (R2, S3, B2, Tigris, Supabase, MinIO; objects are never made public automatically), local sink (default when no remote sink is configured) | v0.1 | Cloudflare R2, Backblaze B2 |
| PR comment table, GitHub job summary, terminal URLs | v0.1 | Cursor's "post artifacts to GitHub" |
| Visual diff against baselines from main, posting only changed screens | next | reg-suit design; odiff or pixelmatch; Argos, Chromatic, Percy or Happo as optional upload/review targets |
| Release-asset sink (videos, APKs), Vercel Blob sink | next | GitHub Releases, Vercel Blob |
| Pruning a PR's artifacts some days after merge or close | next | — |
| Web screenshots at any width with headless Chromium on the machine | later | Browserbase, Steel, Browserless as optional backends |
| Lighthouse and accessibility audits (axe on web, missing Android labels) | later | Lighthouse CI (its temporary storage is public by default) |
| Bundle-size reports as a diff against main | later | — |
| Slack reporter | later | — |

### Agent surface

| Idea | Status | Plugs into / compared with |
|---|---|---|
| Agent skill shipped in the package (`skills/agenthaul/SKILL.md`) | v0.1 | skills.sh (`npx skills add`, 20 agents) |
| Built-in zero-dependency MCP stdio server (`agenthaul mcp`, `agenthaul mcp init`), batched `phone.act`, inline PNGs, custom `config.tools`, auto session cleanup (bearer-token HTTP mode later) | v0.2 | mobile-mcp tool names, Depot's `depot-mcp`, BrowserStack MCP |
| Publish the skill on skills.sh | next | skills.sh |
| Position alongside GitHub's MCP server, not against it: it covers repository/CI inspection, agenthaul covers pre-push remote execution and phones | v0.1 (positioning) | GitHub MCP Server |

### Operations

| Idea | Status | Plugs into / compared with |
|---|---|---|
| Reaper: list and delete agenthaul-labelled machines that outlived their lifetime | v0.2 | Provider labels (Freestyle metadata, Instabox metadata, Modal tags, SSH claims) |
| Usage ledger: phone-hours and machine minutes against each provider's free tier (`~/.agenthaul/usage.jsonl`, `agenthaul usage`) | v0.2 | Expo's visible free allowance, Depot's per-second pool |
| Public capability matrix kept fresh by nightly live probes | later | Every comparison site disagrees; this is a differentiator |

### Providers

| Idea | Status | Plugs into / compared with |
|---|---|---|
| Freestyle through its own SDK, Instabox through its REST API (agenthaul's own `Provider` interface) | v0.2 | `freestyle` npm package, Instabox OpenAPI |
| Modal Sandboxes through its TypeScript SDK (with persistent Modal Volumes for warm caches) | v0.2 | `modal` npm package |
| SSH driver for static hosts | v0.1 | DevPod and Coder (`coder ssh`) as other SSH-shaped targets |
| GitHub Codespaces provider (`gh codespace` + multiplexed OpenSSH) | v0.2 | GitHub Codespaces free tier (120 core-hours/mo, 15 GB-month storage) |
| SSH lifecycle plugins: exe.dev, GCP and OCI start/stop | later | Cloud VM start/stop |
| Providers for Sprites (Fly.io), Sandbox0, CreateOS, Cloudflare Sandboxes (bridge Worker), each through its own SDK or API | later | ComputeSDK's adapters as reference |
| Depot Sandboxes and Namespace providers | later | Depot Sandbox SDK |
| [microsandbox](https://github.com/superradcompany/microsandbox) (local-first `libkrun` microVM) as a local isolated-execution provider | later | microsandbox SDKs |
| [Daytona](https://www.daytona.io) and [E2B](https://e2b.dev) cloud sandbox providers, each through its own SDK/API (Daytona also a macOS candidate, see iOS section) | later | Daytona, E2B |
| [Ubicloud](https://www.ubicloud.com) as an SSH-reachable host / GitHub Actions runner source (open-source cloud) | later | Ubicloud VMs and runners |
| [Rivet agentOS](https://rivet.dev) (V8 isolate + WASM, virtual filesystem mounts) for lightweight tool runs — no KVM, so never a phone host | later (evaluate) | Rivet agentOS |
| A hosted routing service | no | SandboxPlease, ComputeSDK router |

## Providers: why agenthaul has its own interface

agenthaul talks to each machine provider through a small interface of its own (`src/core/provider.ts`) with one file per provider, rather than through a generic sandbox abstraction layer:

- Each provider has different assumptions (workspace directories, POSIX `sh` vs `bash`, exec timeout caps, file transfer APIs) that are cleaner to handle directly than to work around behind a generic wrapper.
- Vendor-specific capabilities — Freestyle snapshots and chunked file uploads, Instabox name lookups, Modal Volumes, Codespaces SSH multiplexing — sit right beside the core operations.
- Long jobs are one mechanism for every provider (a detached process polled with short commands), instead of relying on provider-specific background-process APIs.
- Fewer third-party dependencies in core.

The cost: every new provider is a file agenthaul maintains, so additional clouds (E2B, Daytona, etc.) are added only as someone writes and tests them against `conformance/suite.ts`.

## iOS-capable machines (researched 2026-12-16)

The phone leg is Android-only today. iOS needs a macOS machine, and Apple licensing governs the options: macOS only on Apple hardware, at most 2 macOS VMs per host, and leasing macOS to third parties has a 24-hour minimum. There is no cheap-Linux path to iOS simulators (exe.dev, boat.dev, Agent 37, zipbox, shellbox, Hetzner have no macOS) and no free interactive iOS phone — free means CI minutes or trial credit. Everything below is a simulator, not a real device.

Free / trial:

| Option | What you get | Catch |
|---|---|---|
| GitHub macOS runners | Unlimited minutes on public repos; ~193 min/mo private free, then $0.062/min; Xcode + Simulator | CI-only, no SSH machine; tmate-style remote access breaches GitHub Terms |
| Codemagic / Bitrise Hobby / Blacksmith free tiers | 500 / 500 / ~150 macOS min/mo | CI-only pipelines |
| Daytona $200 credit | macOS VM, Xcode + simulator, SDK/SSH | ~$60/day after credit (24h reservation); good for prototyping the provider interface |
| Mobilebox free | 15 iOS simulator minutes + $2 credit, no card | Tiny; enough to spike a wrapper |

Paid, ranked by fit for the `Provider` interface (vendor prices checked 2026-12-16; verify live before implementing):

| Option | Price | Shape |
|---|---|---|
| Mobilebox | iOS simulator $0.03/min, per-second, $10/mo plan floor | REST + hosted MCP, park/clone, same API for Android and iOS. Their Maestro runner is Android-only, so Maestro-on-iOS is agenthaul's value-add. Assert returned platform: `device:"real"` on iOS silently runs a simulator |
| Bitrise RDE | From $20/mo incl. 480 min/OS; macOS overage $0.0288/min | SSH/API/CLI/MCP, persistent disk, bootable simulator with browser preview; purpose-built interactive Mac |
| Namespace | macOS $0.04-0.06/min | SDK/CLI/MCP, SSH, snapshots, suspend/wake, newer silicon, Xcode selectors |
| Scaleway Mac mini + Tart | M4 16GB EUR0.22/h, 24h minimum (EUR5.28/day), Paris | Dedicated Apple silicon, REST + SSH; Tart inside for OCI golden image and clone-per-job (max 2 VMs) |
| Owned Mac mini + Tart/Orchard | ~$599 hardware, ~$17/mo amortized | Cheapest steady-state, best persistence; you own uptime, network and updates |
| Expo Simulators | $0.10/min iOS and Android, paid plan required | No park/clone/persistence; only compelling if already paying for EAS |

CI-only, not phone primitives: GitHub/Blacksmith/Namespace/Bitrise/Codemagic runners and Maestro Cloud ($250/device/mo batch runs). Keep them as `check` backends; do not build interactive access on Actions.

Proposed shape: a generic macOS machine provider first (Bitrise RDE or Namespace) so `check`/`run`/`phone` share one API, simulator primitives mirroring the Android phone (boot, install simulator `.app`, open deep link, `ui`/`tap` by label, `simctl io screenshot`, Maestro with Java 17 + Xcode + simulator runtime prebaked, publish to existing sinks), a Mobilebox wrapper as the cheapest phone-only leg, and a Tart golden-image recipe (Xcode + runtime + JDK 17 + Maestro) that maps identically onto Scaleway, MacStadium, AWS EC2 Mac and an owned mini.

## Risks seen in the market

- Cloud vendors shut down or change free tiers without notice. Keep providers and sinks pluggable and local-first.
- Expo Simulators targets the same Expo teams with a hosted phone. agenthaul's answer is cost, ownership and the combined check, phone and evidence pipeline.

