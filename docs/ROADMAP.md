# Roadmap and landscape

Every idea from the design discussions, where it stands, and which products elsewhere it competes with or plugs into. Background ecosystem notes and project links are in [research/landscape-2026-12.md](research/landscape-2026-12.md).

## Where agenthaul fits

agenthaul keeps the agent on the developer's machine and moves the **work** to cloud machines. Neighbouring tools move the **agent** instead (vmbridge, Sandcastle, Cursor cloud agents, Depot Managed Agents, Devin), or accelerate **CI for pushed commits** (Depot, Blacksmith, Namespace, WarpBuild). Underneath, it talks to each machine provider directly (Freestyle's own SDK, Instabox's REST API, GitHub Codespaces via `gh` + OpenSSH, Modal's SDK, SSH) through one small `Provider` interface, rather than through a sandbox abstraction layer: the few things agenthaul needs (bash, long detached jobs, files, named snapshots, hard lifetimes) are easier to get right per provider than to work around in a generic layer.

The research found seven gaps nobody fills. agenthaul v0.1 already covers three and is set up for the rest:

| Gap | Status |
| --- | --- |
| An SSH provider in any sandbox abstraction layer, so Oracle, GCP, home servers and exe.dev are reachable | **Shipped** (`agenthaul/ssh`, passes agenthaul's provider suite) |
| Local working tree → remote checks, with a fair queue for parallel agents on one free machine | **Shipped** (`check`, `run`, on-machine FIFO queue) |
| Open-source, agent-ready cloud Android phone on any KVM host (Quick Boot, Expo Go, Maestro, tap by label, hard lifetime) | **Shipped** (`phone`) |
| PR evidence (screenshots, recordings) from local agents, not just from one vendor's VMs | Screenshots **shipped** (`publish`); recordings next |
| Remote adb, so mobile-mcp, Maestro Studio and Android Studio can drive a cloud phone | Next |
| A probe-backed provider capability matrix (KVM, snapshots, free tier) | `probe` **shipped**; the published matrix is later |
| Routing by capability ("needs KVM", "needs persistence") with fallback | Later |

## Closest competitors

| Product | Overlap | Their edge | agenthaul's edge |
| --- | --- | --- | --- |
| **Expo Simulators** (EAS) | `phone`, for Expo apps | iOS too, live preview, recordings, polished agent skill | Free-tier VMs or your own host, any provider, Maestro and logcat in one pipeline, no Expo plan |
| **Depot Managed Agents and Sandboxes** | `run`, `check` | One compute pool for CI, sandboxes and agents; MCP | Open source, free tiers and your own machines, works with the agent you already run locally |
| Appetize AI, Genymotion SaaS, Limrun, Mobilebox | `phone` | Hosted, no setup, some real devices | Open source, self-hostable, no per-minute bill |
| Cursor cloud agents, Devin | PR evidence | Built into their agents | Works for any local agent (Claude Code, Codex CLI, OpenCode) |
| Maestro Cloud | Hosted Maestro flows | Managed device fleet | Same flow files on your own phone |

## Ideas

Status: **v0.1** shipped, **next** (v0.2), **later**, **no** (non-goal). "Plugs into" lists products agenthaul would call, feed or be called by.

### Running work remotely

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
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
| --- | --- | --- |
| Emulator on any KVM machine, Quick Boot with cold-boot fallback, Expo Go kept on the app's SDK | v0.1 | Expo Simulators, Genymotion, budtmo/docker-android |
| `ui` / `tap` by label / `type` / `type-env` / `shot`, password fields masked | v0.1 | mobile-mcp's accessibility-tree tools |
| Maestro flows with env forwarding and artifacts | v0.1 | Maestro CLI and MCP, Maestro Cloud |
| `logcat --fail-on` (font errors, crashes) | v0.1 | mobile-mcp `mobile_list_crashes` as a model for richer crash tools |
| Image builds with a staleness label, automatic rebuild and fast cache-only refresh | v0.1 (Freestyle) | Freestyle snapshots |
| `phone verify`: atomic up (with optional `phone.prepare`) → `act` / Maestro → `logcat --fail-on` → `publish` → `down`, cleaning up on every path | v0.2 | Expo's `eas simulator:start` skill flow |
| Screen recordings (adb screenrecord → GIF/MP4) in PRs | next | Expo Simulators, Cursor artifacts, Devin |
| Remote adb bridge: attach mobile-mcp, Maestro Studio or Android Studio to the cloud phone | next | mobile-mcp `--listen`, Appium MCP |
| Warm phone from a memory snapshot of a booted emulator (skip boot) | next | Freestyle memory snapshots |
| Phone images on other KVM hosts (SSH, Instabox snapshots) and a docker-android image option | later | budtmo/docker-android, redroid |
| Expo Simulators as an optional phone backend | later | EAS Simulators REST API |
| Real devices | no | BrowserStack, Sauce Labs, AWS Device Farm, Mobile Next Cloud (escalation path) |
| iOS Simulator via batch CI runners (`ios init`/`run`/`check`/`exec` on GitHub Actions & Codemagic) | v0.2 | Expo Simulators, Limrun, Codemagic, GitHub Actions |
| Interactive iOS phone: macOS provider + simulator primitives (boot, install `.app`, deep link, `ui`/`tap`, `simctl io screenshot`, Maestro, publish) at parity with Android `phone verify` | later | Mobilebox, Bitrise RDE, Namespace, Scaleway/owned Mac mini + Tart |

### Artifacts, sinks and reporters

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| GitHub orphan-branch sink, S3-compatible sink (R2, S3, B2, Tigris, Supabase, MinIO), local sink | v0.1 | Cloudflare R2, Backblaze B2 |
| PR comment table, GitHub job summary, terminal URLs | v0.1 | Cursor's "post artifacts to GitHub" |
| Visual diff against baselines from main, posting only changed screens | next | reg-suit design; odiff or pixelmatch; Argos as an optional upload target |
| Release-asset sink (videos, APKs), Vercel Blob sink | next | GitHub Releases, Vercel Blob |
| Pruning a PR's artifacts some days after merge or close | next | — |
| Web screenshots at any width with headless Chromium on the machine | later | Browserbase, Steel, Browserless as optional backends |
| Lighthouse and accessibility audits (axe on web, missing Android labels) | later | Lighthouse CI (its temporary storage is public by default) |
| Bundle-size reports as a diff against main | later | — |
| Slack reporter | later | — |

### Agent surface

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Agent skill shipped in the package (`skills/agenthaul/SKILL.md`) | v0.1 | skills.sh (`npx skills add`, 20 agents) |
| Built-in zero-dependency MCP stdio server (`agenthaul mcp`, `agenthaul mcp init`), batched `phone.act`, inline PNGs, custom `config.tools`, auto session cleanup (bearer-token HTTP mode later) | v0.2 | mobile-mcp tool names, Depot's `depot-mcp`, BrowserStack MCP |
| Publish the skill on skills.sh | next | skills.sh |

### Operations

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Reaper: list and delete agenthaul-labelled machines that outlived their lifetime | v0.2 | Provider labels (Freestyle metadata, Instabox metadata, Modal tags, SSH claims) |
| Usage ledger: phone-hours and machine minutes against each provider's free tier (`~/.agenthaul/usage.jsonl`, `agenthaul usage`) | v0.2 | Expo's visible free allowance, Depot's per-second pool |
| Public capability matrix kept fresh by nightly live probes | later | Every comparison site disagrees; this is a differentiator |

### Providers

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Freestyle through its own SDK, Instabox through its REST API (agenthaul's own `Provider` interface) | v0.2 | `freestyle` npm package, Instabox OpenAPI |
| Modal Sandboxes through its TypeScript SDK (with persistent Modal Volumes for warm caches) | v0.2 | `modal` npm package |
| SSH driver for static hosts | v0.1 | DevPod and Coder (`coder ssh`) as other SSH-shaped targets |
| GitHub Codespaces provider (`gh codespace` + multiplexed OpenSSH) | v0.2 | GitHub Codespaces free tier (limits in [Tier limits and optimizations](https://agenthaul.mintlify.app/docs/limits)) |
| SSH lifecycle plugins: exe.dev, GCP and OCI start/stop | later | Cloud VM start/stop |
| Providers for Sprites (Fly.io), Sandbox0, CreateOS, Cloudflare Sandboxes (bridge Worker), each through its own SDK or API | later | ComputeSDK's adapters as reference |
| Depot Sandboxes and Namespace providers | later | Depot Sandbox SDK |
| A hosted routing service | no | SandboxPlease, ComputeSDK router |

## Providers: why agenthaul has its own interface

agenthaul talks to each machine provider through a small interface of its own (`src/core/provider.ts`) with one file per provider, rather than through a generic sandbox abstraction layer:

- Each provider has different assumptions (workspace directories, POSIX `sh` vs `bash`, exec timeout caps, file transfer APIs) that are cleaner to handle directly than to work around behind a generic wrapper.
- Vendor-specific capabilities — Freestyle snapshots and chunked file uploads, Instabox name lookups, Modal Volumes, Codespaces SSH multiplexing — sit right beside the core operations.
- Long jobs are one mechanism for every provider (a detached process polled with short commands), instead of relying on provider-specific background-process APIs.
- Fewer third-party dependencies in core.

The cost: every new provider is a file agenthaul maintains, so additional clouds (E2B, Daytona, etc.) are added only as someone writes and tests them against `conformance/suite.ts`.

## iOS machines

Interactive iOS phone is **later** (see phone table above). Batch iOS via GitHub Actions and Codemagic runners shipped in v0.2. Provider research for interactive macOS machines (licensing, free/trial options, paid candidates ranked by `Provider` fit, proposed shape) lives on the [Roadmap page](https://agenthaul.mintlify.app/docs/roadmap#ios-capable-machines-researched-2026-12-16).

## Risks seen in the market

- Cloud vendors shut down or change free tiers without notice. Keep providers and sinks pluggable and local-first.
- Expo Simulators targets the same Expo teams with a hosted phone. agenthaul's answer is cost, ownership and the combined check, phone and evidence pipeline.
