# agenthaul: ecosystem landscape (December 2026)

Design-time technical survey of neighbouring tools, cloud providers, device automation stacks, and artifact sinks reviewed while scoping agenthaul. Commercial plans and quotas are omitted here because they change frequently; check each project's own documentation for current terms.

> Note: This snapshot was written during initial design. agenthaul talks directly to each cloud provider through its own small `Provider` interface (`src/core/provider.ts`) and also supports batch CI runners for iOS Simulator and remote checks; see [ROADMAP.md](../ROADMAP.md) for current architecture and status.

## 1. Technical takeaways

1. **Sandbox layers focus on hosted APIs, not plain SSH.** Multi-provider sandbox libraries (such as ComputeSDK) target cloud sandbox APIs, Docker, or local microVMs, leaving plain SSH hosts (Oracle Cloud, GCP VMs, home servers, exe.dev) unaddressed.
2. **Local working tree → remote check with fair queueing is distinct from CI.** Hosted CI runner providers accelerate pushed commits, while cloud-agent platforms move the coding agent itself into a remote VM. Uploading a local working tree to a shared machine with an on-machine FIFO queue solves a different problem.
3. **Open-source cloud Android phone on any KVM host.** Hosted mobile device clouds exist commercially, while open-source emulator projects (`budtmo/docker-android`, `redroid`) focus on containers rather than an agent-ready CLI/MCP surface with Quick Boot snapshots, Expo Go, Maestro, label-based tap, and provider-enforced lifetimes.
4. **Sinks and visual testing complement each other.** Visual diff services (Argos, reg-suit, odiff/pixelmatch) can consume screenshots emitted by agenthaul, while a GitHub orphan branch or S3-compatible bucket provides a zero-extra-account default sink.
5. **Agent integration converges on MCP and skills.** Exposing a stdio MCP server alongside a packaged `SKILL.md` (compatible with `skills.sh` / `npx skills add`) lets local agents adopt tools without custom glue.
6. **Remote ADB bridge opportunity.** Existing mobile MCP servers (such as `mobile-mcp`) assume a local `adb` target; bridging remote `adb` to a cloud phone would allow `mobile-mcp`, Maestro Studio, and Android Studio to attach directly.
7. **Self-hosted remote caches are straightforward plumbing.** Open-source Turborepo remote cache servers (such as `ducktors/turborepo-remote-cache` or a minimal Cloudflare Workers + R2 server) let laptops, remote check machines, and CI share build hits without vendor lock-in.
8. **Pluggable providers and sinks protect against vendor churn.** Keeping providers and sinks behind narrow interfaces makes it easy to swap hosts or storage targets as cloud offerings evolve.

## 2. Ecosystem map

Relation key: `competitor` / `complement` / `provider` / `sink` / `consumer` / `inspiration`.

### 2.1 Sandbox and VM abstraction layers

| Project | What it is | Relation | Technical interface notes | Link |
|---|---|---|---|---|
| ComputeSDK | TypeScript/Python sandbox abstraction with BYOK gateway | Adjacent / inspiration | Multi-provider capability routing reference | https://www.computesdk.com |
| SandboxPlease | Unified API/SDK and MCP bridge across sandbox providers | Adjacent | Single-key multi-provider routing model | https://github.com/minitap-ai/sandboxplease-sdks |
| `mattpocock/sandcastle` | TypeScript library for running coding agents inside sandboxes with branch-merge strategies | Complement / inspiration | Runs agents inside sandboxes; agenthaul offloads work for local agents. Useful reference for branch strategies and env-only secrets | https://github.com/mattpocock/sandcastle |
| `vkpdeveloper/vmbridge` | Self-hosted server running coding agents on cloud VMs with idle sleep | Adjacent | Moves the agent to the VM; agenthaul keeps the agent local and moves checks/phones. Useful reference for capacity rules | https://github.com/vkpdeveloper/vmbridge |
| Rivet agentOS | V8 isolate + WASM runtime for agents with virtual filesystem mounts | Complement | No KVM (not suitable for Android emulators); interesting filesystem-mount model for lightweight tool runs | https://rivet.dev |
| microsandbox | Local-first microVM runtime (`libkrun`) with multi-language SDKs | Possible provider | Candidate for local isolated execution | https://github.com/superradcompany/microsandbox |
| Daytona | Cloud sandbox platform for AI workloads | Possible provider | Candidate provider adapter | https://www.daytona.io |
| E2B | Cloud sandbox API for agents | Possible provider | Candidate provider adapter | https://e2b.dev |
| Coder | Self-hosted cloud dev environments | Complement / possible host | Reachable via SSH provider (`coder ssh`) | https://coder.com |
| DevPod | Client-only devcontainer environments over arbitrary providers | Inspiration | Reference for client-driven SSH host provisioning | https://devpod.sh |
| GitHub Codespaces | Cloud dev containers | Provider | Supported via `agenthaul/codespaces` (`gh codespace` + multiplexed OpenSSH) | https://github.com/features/codespaces |
| Freestyle | KVM-capable VMs with snapshots and pause | Provider | Supported via `agenthaul/freestyle`; supports `/dev/kvm` and named snapshots for Android phones | https://www.freestyle.sh |
| Instabox | Persistent cloud machines with idle pause | Provider | Supported via `agenthaul/instabox`; well suited for shared persistent check machines | https://instabox.sh |

### 2.2 Remote CI and build offload

| Project | What it is | Relation | Technical interface notes | Link |
|---|---|---|---|---|
| Depot | Hosted CI runners, Docker builders, Sandboxes, and Managed Agents | Competitor / possible provider | Shares one compute pool across CI and sandboxes; Sandbox SDK could back a future provider | https://depot.dev |
| Namespace | Hosted CI runners, remote Docker builders, and on-demand compute | Possible provider / competitor | Candidate provider adapter | https://namespace.so |
| Blacksmith | GitHub Actions runners with managed caching | Complement | Compatible with standard GitHub Actions workflows | https://blacksmith.sh |
| Ubicloud | Open-source cloud offering GitHub Actions runners and VMs | Complement / possible SSH host | Reachable via standard SSH or GitHub Actions | https://www.ubicloud.com |
| RunsOn | Self-hosted ephemeral GitHub Actions runners on AWS with nested virtualization | Complement | Supports nested virtualization for KVM emulators in CI | https://runs-on.com |
| WarpBuild | Hosted and BYOC GitHub Actions runners with nested virtualization | Complement | Documents nested virtualization labels for x86-64 Linux KVM runners | https://www.warpbuild.com |
| Dagger | Container-native programmable pipelines and `container-use` MCP server | Complement / inspiration | `container-use` provides a reference model for per-agent isolated containers/branches | https://dagger.io |
| `nektos/act` | Local GitHub Actions runner in Docker | Complement / inspiration | Runnable remotely via `agenthaul run -- act` | https://github.com/nektos/act |
| Nx Cloud | Distributed task execution and remote cache | Complement / inspiration | Reference for task-level distribution beyond a single FIFO queue | https://nx.dev |
| Turborepo Remote Cache | Remote build artifact cache protocol | Complement | Supported via agenthaul's `cache` config and Cloudflare Workers + R2 scaffold | https://turborepo.dev/docs/core-concepts/remote-caching |
| `ducktors/turborepo-remote-cache` | Open-source Turborepo remote cache server | Complement | Self-hosted alternative compatible with `TURBO_API` / `TURBO_TEAM` / `TURBO_TOKEN` | https://github.com/ducktors/turborepo-remote-cache |
| BuildBuddy | Bazel remote cache and execution | Complement | Relevant for Bazel-based repositories | https://www.buildbuddy.io |

### 2.3 Mobile device clouds and automation

| Project | What it is | Relation | Technical interface notes | Link |
|---|---|---|---|---|
| Expo Simulators (EAS) | Cloud iOS Simulator and Android Emulator with CLI, REST API, and agent skill | Competitor / possible backend | Hosted alternative for Expo teams; could also be wrapped as an optional phone backend | https://expo.dev |
| Maestro | Declarative mobile and web UI testing CLI, Studio, and MCP | Complement (integrated) | Directly executed by `agenthaul phone maestro`, `phone verify`, and `ios run` | https://github.com/mobile-dev-inc/maestro |
| Maestro Cloud | Hosted Maestro test runner | Competitor | Runs the same Maestro flow files in a managed device fleet | https://maestro.dev |
| `mobile-next/mobile-mcp` | Accessibility-tree MCP server for iOS/Android devices and emulators | Complement / possible consumer | Assumes local `adb`; a remote-adb bridge from agenthaul would let it drive a cloud phone | https://github.com/mobile-next/mobile-mcp |
| `mobile-next/mobilewright` | Playwright-style mobile automation API | Complement / inspiration | Candidate test runner on top of an agenthaul phone | https://github.com/mobile-next/mobilewright |
| Appium (`appium-mcp`) | Cross-platform mobile automation standard and MCP server | Complement | Could attach via a remote-adb bridge | https://github.com/appium/appium-mcp |
| BrowserStack / Sauce Labs / AWS Device Farm | Hosted real-device clouds | Complement | Escalation path when physical device testing is required (outside agenthaul's scope) | https://github.com/browserstack/mcp-server |
| Firebase Test Lab | Google virtual and physical device testing | Complement | Batch test execution on managed devices | https://firebase.google.com/docs/test-lab |
| Genymotion | Cloud Android virtual devices (`gmsaas`) | Competitor | Managed Android emulator alternative | https://www.genymotion.com |
| Appetize | Browser-streamed mobile device sandboxes | Competitor | Managed mobile sandbox alternative | https://appetize.io |
| `budtmo/docker-android` | Android emulator in Docker requiring `/dev/kvm` | Inspiration / possible dependency | Candidate container option for KVM-capable SSH hosts | https://github.com/budtmo/docker-android |
| `ReactiveCircus/android-emulator-runner` | GitHub Action for booting Android emulators in CI | Complement / baseline | CI baseline for Android emulator execution | https://github.com/ReactiveCircus/android-emulator-runner |
| EAS Build / Update | Expo build and preview update services | Complement | `agenthaul phone` opens `exp://` preview URLs produced by EAS Update or local dev servers | https://expo.dev |
| Codemagic | Mobile CI with macOS and Linux runners | Runner | Supported via `agenthaul/codemagic` for iOS Simulator and batch checks | https://codemagic.io |

### 2.4 Visual regression and screenshot hosting

| Project | What it is | Relation | Technical interface notes | Link |
|---|---|---|---|---|
| Argos | Visual testing with PR status checks | Complement / possible sink | Could consume screenshots produced by agenthaul | https://argos-ci.com |
| Chromatic / Percy / Happo | Hosted visual regression platforms | Complement | Higher-level diffing and review UIs on top of captured screenshots | https://www.chromatic.com |
| `reg-suit` | Open-source image diffing against baselines stored in S3/GCS with PR notifications | Inspiration / possible dependency | Architectural reference for baseline-diffing PR screenshots | https://github.com/reg-viz/reg-suit |
| `odiff` / `pixelmatch` | Fast pixel-level image diff libraries | Possible dependency | Candidate libraries for a future visual diff command | https://github.com/dmtrKovalenko/odiff |
| Lighthouse CI | Automated web performance and accessibility audits in CI | Complement | Can be run inside `agenthaul run` with reports returned as artifacts | https://github.com/GoogleChrome/lighthouse-ci |

### 2.5 Browser automation

| Project | What it is | Relation | Technical interface notes | Link |
|---|---|---|---|---|
| Playwright | Cross-browser automation and test runner | Complement | Runnable via `agenthaul run -- npx playwright test` with trace/report artifacts | https://playwright.dev |
| Steel / Browserless / Browserbase | Headless browser APIs and hosted browser sessions | Complement | Optional backends if web screenshot presets are added later | https://github.com/steel-dev/steel-browser |

### 2.6 Agent distribution and tooling

| Project | What it is | Relation | Technical interface notes | Link |
|---|---|---|---|---|
| `skills.sh` (`vercel-labs/skills`) | Open directory and CLI (`npx skills add`) for installing `SKILL.md` agent skills | Distribution channel | agenthaul ships `skills/agenthaul/SKILL.md` in the package | https://skills.sh |
| GitHub MCP Server | Official MCP server for GitHub issues, PRs, and workflow runs | Complement | Covers repository/CI inspection; agenthaul covers pre-push remote execution and phones | https://github.com/github/github-mcp-server |
| Hosted cloud coding agents (Cursor, Codex cloud, Devin, OpenHands) | Coding agents that execute inside their own managed cloud sandboxes | Adjacent | Target hosted-agent workflows; agenthaul targets local agents (Claude Code, Codex CLI, OpenCode) | — |

### 2.7 Artifact storage sinks

| Target | Relation | Technical interface notes | Link |
|---|---|---|---|
| GitHub orphan branch | Sink (shipped) | `githubBranchSink()` — zero extra accounts, isolated branch history so `main` never carries images | https://docs.github.com |
| Cloudflare R2 / AWS S3 / Backblaze B2 / Tigris / MinIO | Sink (shipped) | `s3Sink()` — any S3-compatible object store; objects are never made public automatically | https://developers.cloudflare.com/r2/ |
| Vercel Blob | Possible sink | Candidate dedicated object-store sink | https://vercel.com/docs/vercel-blob |
| Local filesystem | Sink (shipped) | `localSink()` — default when no remote sink is configured | — |

## 3. Ecosystem gaps identified

1. **Plain SSH provider in sandbox abstractions.** Existing sandbox libraries focus on cloud APIs and Docker rather than arbitrary Linux hosts reachable over SSH.
2. **Local working tree → remote check with fair queueing.** CI runners target pushed commits and cloud agents move the agent itself; few tools upload a dirty local working tree and serialize parallel local agents on one shared machine.
3. **Open-source agent-ready cloud Android phone on any KVM host.** Combining Quick Boot snapshots, Expo Go management, Maestro, accessibility-tree tap-by-label, and provider-enforced lifetimes in an open-source CLI/MCP tool.
4. **Remote ADB bridge for existing mobile tooling.** Allowing `mobile-mcp`, Maestro Studio, and Android Studio to attach to a cloud emulator cleanly.
5. **Probe-backed provider capability matrix.** Measuring actual KVM availability, CPUs, memory, disk, and tools directly on the host via `agenthaul probe`.
6. **Cross-agent PR visual evidence.** Uploading screenshots and posting PR tables from any local coding agent, without tying evidence capture to one vendor's hosted IDE.
7. **Capability-based provider routing and fallback.** Selecting machines by required capabilities (such as KVM or persistence) rather than hardcoding one vendor.
