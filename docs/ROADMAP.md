# Roadmap and landscape

Every idea from the design discussions, where it stands, and which products elsewhere it competes with or plugs into. Background ecosystem notes and project links are in [research/landscape-2026-12.md](research/landscape-2026-12.md).

## Where agenthaul fits

agenthaul keeps the agent on the developer's machine and moves the **work** to cloud machines. Neighbouring tools move the **agent** instead (vmbridge, Sandcastle, Cursor cloud agents, Depot Managed Agents, Devin), or accelerate **CI for pushed commits** (Depot, Blacksmith, Namespace, WarpBuild). Underneath, it talks to each machine provider directly (Freestyle's own SDK, Instabox's REST API, GitHub Codespaces via `gh` + OpenSSH, Modal's SDK, SSH) through one small `Provider` interface, rather than through a sandbox abstraction layer: the few things agenthaul needs (bash, long detached jobs, files, named snapshots, hard lifetimes) are easier to get right per provider than to work around in a generic layer.

The research found seven gaps nobody fills. agenthaul now covers five of them (plus PR screenshot evidence) and tracks the remaining gaps as open issues:

| Gap | Status |
| --- | --- |
| An SSH provider in any sandbox abstraction layer, so Oracle, GCP, home servers and exe.dev are reachable | **Shipped** (`agenthaul/ssh`, passes agenthaul's provider suite) |
| Local working tree → remote checks, with a fair queue for parallel agents on one free machine | **Shipped** (`check`, `run`, on-machine FIFO queue and durable SQLite lease queue) |
| Open-source, agent-ready cloud Android phone on any KVM host (Quick Boot, Expo Go, Maestro, tap by label, hard lifetime) | **Shipped** (`phone`, including named snapshots, parallel flow sharding, and property-tested lifecycle) |
| PR evidence (screenshots, recordings) from local agents, not just from one vendor's VMs | Screenshots **shipped** (`publish`); recordings and paired evidence primitives **next** ([#1](https://github.com/jorotodorovv/agenthaul/issues/1), [#7](https://github.com/jorotodorovv/agenthaul/issues/7)) |
| Remote adb, so mobile-mcp, Maestro Studio and Android Studio can drive a cloud phone | **Next** ([#2](https://github.com/jorotodorovv/agenthaul/issues/2)) |
| A probe-backed provider capability matrix (KVM, snapshots, free tier) | **Shipped** (`probe --require`, static/conformance-backed capability matrix); nightly live-probed matrix **later** |
| Routing by capability ("needs KVM", "needs persistence") with fallback | **Shipped** (`src/core/routing.ts`: capability filtering and ordered provider fallback on quota, unavailability, or queue depth) |

## Closest competitors

| Product | Overlap | Their edge | agenthaul's edge |
| --- | --- | --- | --- |
| **Expo Simulators** (EAS) | `phone`, for Expo apps | iOS too, live preview, recordings, polished agent skill | Free-tier VMs or your own host, any provider, Maestro and logcat in one pipeline, no Expo plan |
| **Depot Managed Agents and Sandboxes** | `run`, `check` | One compute pool for CI, sandboxes and agents; MCP | Open source, free tiers and your own machines, works with the agent you already run locally |
| Appetize AI, Genymotion SaaS, Limrun, Mobilebox | `phone` | Hosted, no setup, some real devices | Open source, self-hostable, no per-minute bill |
| Cursor cloud agents, Devin | PR evidence | Built into their agents | Works for any local agent (Claude Code, Codex CLI, OpenCode) |
| Maestro Cloud | Hosted Maestro flows | Managed device fleet | Same flow files on your own phone |

## Ideas

Status: **v0.1** / **v0.2** / **v0.4** shipped, **next** (linked to a live open GitHub issue), **later**, **no** (non-goal). "Plugs into" lists products agenthaul would call, feed or be called by.

### Running work remotely

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| `run -- <cmd>`: any command in the uploaded tree, artifacts copied back | v0.1 | nektos/act (`run -- act`), Playwright (`run -- npx playwright test`) |
| `check`: setup plus named steps, one line per step, failing tail, warm caches | v0.1 | Turborepo, Nx |
| Persistent machine with a fair on-machine queue shared by laptops and CI | v0.1 | vmbridge capacity rules (turns per vCPU, memory, disk) as a model for scale-out |
| Durable SQLite job store, FIFO lease queue, and crash-resume for multi-leg runs | v0.4 | Local SQLite (`~/.agenthaul/agenthaul.db`) |
| Persistent workspace lifecycle (`workspace`) with explicit and idle-based suspension | v0.4 | Provider pause/suspend APIs |
| [Cloudflare workspace controller](../assets/cloudflare-workspace/README.md) for existing Instabox VMs | Implemented | Workers, Durable Objects, scheduled wake, activity leases and manual holds |
| [PR event subscriptions and recovery of interrupted agent tasks](research/resilient-workspaces.md) | later | GitHub webhooks and agent-specific recovery |
| Guided zero-to-first-run setup (`agenthaul init`) | v0.4 | Provider presets, `.env.local`, capability validation |
| Git-aware upload that never sends `.env*`, keys or local settings | v0.1 | Sandcastle's "secrets only via env" stance |
| Provider-enforced hard lifetimes (with default ephemeral caps), so crashed runs still clean up | v0.1 (`v0.4` defaults) | Expo's 115-minute session cap |
| `probe`: KVM, CPUs, memory, disk, sudo, tools, measured on the machine, plus `--require` gating | v0.1 (`v0.4` `--require`) | Cirrus CI's `kvm: true` task flag |
| Shared Turbo remote cache integration (`cache` config, `cache init` / `cache deploy` Cloudflare Workers + R2 template, `cache status --probe`) | v0.2 | Cloudflare Workers + R2, ducktors/turborepo-remote-cache, Vercel Remote Cache |
| Secret scan before every upload and publish (`sync.secretScan` + optional `gitleaks`) | v0.2 (`v0.4` publish scan) | gitleaks, osv-scanner |
| Capability routing and ordered provider fallback (`routeSpecs`, `acquireWithFallback` on quota, unavailability, or `maxQueueDepth`) | v0.4 | ComputeSDK multi-provider |
| Generic primitive decoupling: non-Expo/non-Maestro phone primitives, generic env/secret injection, structured JSON `check` output, and primitives-first skill framing | next ([#8](https://github.com/jorotodorovv/agenthaul/issues/8)) | Any build/cache tool or mobile test stack |
| Whole-run result cache keyed by git tree hash and steps | later | Nx Cloud, Turbo |
| Per-agent isolated workspaces on one machine instead of a queue | later | Dagger container-use, Sandcastle branch strategies |
| Distributing one check's tasks across machines | later | Nx Agents (DTE), Bazel remote execution (BuildBuddy, EngFlow) |
| Offloaded Android APK and Gradle builds | later (`run` already does it by hand) | EAS Build, Codemagic, Bitrise |
| Metro dev server on the machine behind a preview URL, instead of `--tunnel` from the laptop | later | Freestyle TLS rules, Instabox published ports |
| Scheduled jobs (nightly Maestro sweep on main, capability probes) | later | GitHub Actions schedules |
| Durable workflow composition examples (composing agenthaul primitives inside external durable steps) | later ([#83](https://github.com/jorotodorovv/agenthaul/issues/83)) | Inngest and similar durable execution engines |
| GitHub Action wrapper, so CI uses the same jobs, sinks and reporters | later | WarpBuild and RunsOn nested-virtualization runners, reactivecircus/android-emulator-runner |
| Running coding agents themselves on cloud VMs | no | vmbridge, Sandcastle, Cursor, Depot do this |

### The phone

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Emulator on any KVM machine, adaptive Quick Boot with cold-boot fallback, Expo Go kept on the app's SDK | v0.1 (`v0.4` adaptive Quick Boot) | Expo Simulators, Genymotion, budtmo/docker-android |
| `ui` / `tap` by label / `type` / `type-env` / `shot`, password fields masked | v0.1 | mobile-mcp's accessibility-tree tools |
| Maestro flows with env forwarding and artifacts | v0.1 | Maestro CLI and MCP, Maestro Cloud |
| `logcat --fail-on` (font errors, crashes) | v0.1 | mobile-mcp `mobile_list_crashes` as a model for richer crash tools |
| Image builds with a staleness label, incremental refresh, staged validation, quarantine and bounded auto-recovery | v0.1 (`v0.4` hardening, Freestyle) | Freestyle snapshots |
| `phone verify`: atomic up (with optional `phone.prepare`) → `act` / Maestro → `logcat --fail-on` → `publish` → `down`, cleaning up on every path, with opt-in pooled reuse | v0.2 (`v0.4` pool) | Expo's `eas simulator:start` skill flow |
| Named, versioned emulator snapshot library (`phone snapshot create`/`list`/`delete`, `--snapshot <name[@version]>`, retention, health quarantine) | v0.4 | Provider snapshot storage + SQLite ledger |
| Parallel flow sharding (`phone shard`: one cloud phone per Maestro flow, bounded concurrency, per-leg timeout; opt-in crash-resume via `phoneShard` API `runId`) | v0.4 | Maestro Cloud sharding |
| Property-based leak tests for the phone lifecycle (`fast-check` event sequences asserting zero leaks, zero double-destroys, mutual exclusion) | v0.4 | `fast-check` |
| Phone subsystem modularization (`src/phone/` domain boundary, platform seam, isolated stores; Phase 4 workspace package extraction deferred until triggered) | v0.4 (Phases 1–3); later (Phase 4, [#56](https://github.com/jorotodorovv/agenthaul/issues/56)) | Internal package architecture |
| Screen recordings (adb screenrecord → GIF/MP4) in PRs | next ([#1](https://github.com/jorotodorovv/agenthaul/issues/1)) | Expo Simulators, Cursor artifacts, Devin |
| Remote adb bridge: attach mobile-mcp, Maestro Studio or Android Studio to the cloud phone | next ([#2](https://github.com/jorotodorovv/agenthaul/issues/2)) | mobile-mcp `--listen`, Appium MCP |
| Device matrix runs: fan one flow across API levels, screen sizes and locales | next ([#66](https://github.com/jorotodorovv/agenthaul/issues/66)) | Maestro Cloud, Firebase Test Lab |
| Warm phone from a VM memory snapshot of a booted emulator (skip QEMU boot) | later | Freestyle memory snapshots |
| Phone images on other KVM hosts (SSH, Instabox snapshots, boat.dev) and a docker-android image option | later ([#84](https://github.com/jorotodorovv/agenthaul/issues/84)) | budtmo/docker-android, redroid |
| Expo Simulators as an optional phone backend | later | EAS Simulators REST API |
| Real devices | no | BrowserStack, Sauce Labs, AWS Device Farm, Mobile Next Cloud (escalation path) |
| iOS Simulator via batch CI runners (`ios init`/`run`/`check`/`exec` on GitHub Actions & Codemagic) | v0.2 | Expo Simulators, Limrun, Codemagic, GitHub Actions |
| Interactive iOS phone: macOS provider + simulator primitives (boot, install `.app`, deep link, `ui`/`tap`, `simctl io screenshot`, Maestro, publish) at parity with Android `phone verify` | later | Mobilebox, Bitrise RDE, Namespace, Scaleway/owned Mac mini + Tart |

### Artifacts, sinks and reporters

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| GitHub orphan-branch sink, S3-compatible sink (R2, S3, B2, Tigris, Supabase, MinIO), local sink | v0.1 | Cloudflare R2, Backblaze B2 |
| GitHub PR Artifacts tab sink (`githubPrArtifactSink`) | v0.4 | GitHub Pull Request Artifacts |
| PR comment table, GitHub job summary, terminal URLs | v0.1 | Cursor's "post artifacts to GitHub" |
| Evidence primitives: paired capture across consumer-supplied targets, comment upsert by marker, and callable visual diff | next ([#7](https://github.com/jorotodorovv/agenthaul/issues/7)) | reg-suit design; odiff or pixelmatch; Argos as an optional upload target |
| Release-asset sink (videos, APKs) and pruning a PR's artifacts some days after merge or close | next ([#4](https://github.com/jorotodorovv/agenthaul/issues/4)) | GitHub Releases |
| Vercel Blob sink | later | Vercel Blob |
| Web screenshots at any width with headless Chromium on the machine | later | Browserbase, Steel, Browserless as optional backends |
| Lighthouse and accessibility audits (axe on web, missing Android labels) | later | Lighthouse CI (its temporary storage is public by default) |
| Bundle-size reports as a diff against main | later | — |
| Slack reporter | later | — |

### Agent surface

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Agent skill shipped in the package (`skills/agenthaul/SKILL.md`) | v0.1 | skills.sh (`npx skills add`, 20 agents) |
| Built-in MCP stdio server (`agenthaul mcp`, `agenthaul mcp init`), batched `phone.act`, inline PNGs, custom `config.tools`, auto session cleanup | v0.2 | mobile-mcp tool names, Depot's `depot-mcp`, BrowserStack MCP |
| Worktree-aware HTTP MCP daemon with auto-start, shared tracking, and live dashboard (`@agenthaul/dashboard`) | v0.4 | Multi-worktree local agent setups |
| Publish the skill on skills.sh (`npx skills add jorotodorovv/agenthaul`) | v0.4 | skills.sh |
| MCP checkout identity inspection and assertion before uploading workspaces | next ([#86](https://github.com/jorotodorovv/agenthaul/issues/86)) | Multi-repo / multi-worktree MCP clients |
| Live progress card via MCP Apps (`ui://` resource for phone runs, leases, and evidence) | next ([#97](https://github.com/jorotodorovv/agenthaul/issues/97)) | MCP Apps hosts |

### Operations

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Reaper: list and delete agenthaul-labelled machines that outlived their lifetime (manual and automatic all-provider reaping) | v0.2 (`v0.4` auto-reap) | Provider labels (Freestyle metadata, Instabox metadata, Modal tags, SSH claims) |
| Usage ledger: phone-hours and machine minutes against each provider's free tier (`~/.agenthaul/agenthaul.db`, `agenthaul usage`, atomic budget reservations, active session metering) | v0.2 (`v0.4` SQLite & reservations) | Expo's visible free allowance, Depot's per-second pool |
| Provider capability metadata, pre-boot config validation, `probe --require`, and static/conformance-backed capability matrix | v0.4 | `src/capabilities.ts`, `conformance/suite.ts` |
| Public capability matrix kept fresh by nightly live probes | later | Every comparison site disagrees; this is a differentiator |

### Providers

| Idea | Status | Plugs into / compared with |
| --- | --- | --- |
| Freestyle through its own SDK, Instabox through its REST API (agenthaul's own `Provider` interface) | v0.2 | `freestyle` npm package, Instabox OpenAPI |
| Modal Sandboxes through its TypeScript SDK (with persistent Modal Volumes for warm caches and `gpu` option) | v0.2 | `modal` npm package |
| SSH driver for static hosts | v0.1 | DevPod and Coder (`coder ssh`) as other SSH-shaped targets |
| GitHub Codespaces provider (`gh codespace` + multiplexed OpenSSH) | v0.2 | GitHub Codespaces free tier (limits in [Tier limits and optimizations](https://agenthaul.mintlify.app/docs/limits)) |
| boat.dev provider: EU KVM VMs with `/dev/kvm`, snapshots, and SSH | next ([#84](https://github.com/jorotodorovv/agenthaul/issues/84)) | boat.dev API / SSH |
| Free-tier provider adapters and recipes (Oracle Always Free, Upstash Box, Unikraft, Leap0) | later ([#13](https://github.com/jorotodorovv/agenthaul/issues/13)) | Ordered fallback specs |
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
