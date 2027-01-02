---
name: agenthaul
description: Use agenthaul via MCP or the CLI to offload heavy remote checks, builds, and commands, run cloud Android phones (Maestro) and iOS simulators, and publish screenshots or artifacts to pull requests.
---

# agenthaul

Agenthaul exposes composable CLI commands and MCP tools backed by `agenthaul.config.*` (in the checkout root, `.agenthaul/`, or `tools/agenthaul/`). Global MCP mode requires a user trust grant (`agenthaul mcp trust`); never grant trust automatically. When connected via MCP, use the MCP tools rather than shelling out to the CLI.

## Setup (`init`)
- `agenthaul init --non-interactive --provider <instabox|freestyle|github-actions|codespaces|modal|ssh|codemagic> [--host <user@host>] [--preset <checks|t3os|phone|ios|gpu>] [--mode keep|extend|overwrite] [--no-run] [--json]` (`--provider ssh` requires `--host <user@host>` or `AGENTHAUL_INIT_SSH_HOST`)
- Pass provider keys only via environment variables or `.env.local` (never on CLI argv; never echo values). Use `--write-env` to save them to `.env.local` (`0600`) with `.gitignore` protection.

## Checks
- `agenthaul check [--json] [step...]` / `agenthaul_check`: runs named steps, or `check.defaultSteps` when set (otherwise all configured steps). Human output is default; `--json` and `agenthaul_check` return structured `{ ok, logsDir, steps }` with per-step status, duration (`ms`), `log` path, and failing `tail`. Parallel runs queue cleanly on shared machines.
- `agenthaul run -- <command>` (with optional `[--artifact <glob>]... [--out <dir>]`) / `agenthaul_run`: uploads the tree, runs any command remotely, and copies matching artifacts back.
- Shared `env` (static map or `(ctx) => map`) and `forwardEnv` on `agenthaul.config.*` (plus per-job `check`/`run` `env` & `forwardEnv`) inject configuration and secrets for any cache or tool (Nx, sccache, Bazel, custom).

## Remote Cache
- Turborepo convenience: configuring `cache` injects `TURBO_API`/`TURBO_TEAM`/`TURBO_TOKEN` into `check` and `run` (skipping cleanly when the token is unset). Inspect or provision with `agenthaul cache status [--probe] [--json]` (`agenthaul_cache_status`), `agenthaul cache deploy`, or `agenthaul cache init`.

## Persistent workspaces
- `agenthaul workspace <status|up|suspend|watch>` / `agenthaul_workspace`: `status` inspects without waking; `up` resumes; `suspend` checks agenthaul's queue and any configured `idleCheck` — wait for delegated and background work to finish first and leave the workspace running when another session may need it; `watch` requires an `idleCheck` that covers all work and suspends after sustained idle.

## Android phone
- Lifecycle: `phone up [--snapshot <name[@ver]>] [--no-prepare] [--arg k=v]` / `agenthaul_phone_session({ action: "up"|"list"|"down" })`, `phone down <id>`, `phone image [--full]`, `phone pool list|clear`, `phone snapshot create|list|restore|delete` (`agenthaul_phone_snapshot`). Always destroy sessions when done.
- Device actions (CLI or batched via `agenthaul_phone_act` / `phone.act(steps)`):
  - `phone install <id> <file.apk>` (`install` step): upload and install a local APK (CLI accepts any local path; MCP `agenthaul_phone_act` restricts paths to allowed files inside the workspace).
  - `phone open <id> <url|package[/activity]> [--app <pkg>] [--browser]` (`open` step): launch a package/activity or open a URL/deep link.
  - `phone ui <id>`, `phone tap <id> <label> [n]`, `phone type <id> <text>`, `phone type-env <id> <VAR>` (allowlisted via `phone.typeEnvAllowlist`; never print or screenshot revealed secrets), `phone shot <id> <file.png>`.
  - `phone adb <id> <args...>` (`adb` step returns stdout in `outputs`): run arbitrary `adb` or on-device test commands (e.g. `adb shell am instrument ...`).
  - `phone logcat <id> [--filter <spec>] [--fail-on <text>]...`: read/check Android logs (`--filter ""` for all logs, or `phone.logcatFilter`; defaults to `ReactNativeJS:V`).
  - Stack conveniences: `phone expo-go <id>` (install matching Expo Go; requires a configured `phone.expoGo.sdk`, otherwise no-op), `phone maestro <id> [flow|dir] [out]` (`agenthaul_phone_maestro`), `phone verify` (`agenthaul_phone_verify`, single-call boot/reuse -> prepare -> act/Maestro -> logcat -> publish -> cleanup), `phone shard` (`agenthaul_phone_shard`, parallel sharding across phones).

### Worked examples
Native APK verification from primitives:
```sh
set -e
vm=$(agenthaul phone up --no-prepare)
trap 'agenthaul phone down "$vm"' EXIT
agenthaul phone install "$vm" app/build/outputs/apk/debug/app-debug.apk
agenthaul phone open "$vm" com.example.app/.MainActivity
agenthaul phone shot "$vm" /tmp/home.png
agenthaul phone logcat "$vm" --filter "MyApp:D *:E" --fail-on "FATAL EXCEPTION"
```

One-shot verification convenience (`phone verify`):
```sh
agenthaul phone verify .maestro/smoke.yaml --fail-on "Font loading failed" --out /tmp/shots --arg url=exp://...
```
Optional flags: `--keep-on-failure` (leave VM up to inspect), `--reuse-phone` / `--phone <id>` (opt-in pooled reuse with state reset; disposable VMs are default).

## iOS Simulator
- `agenthaul ios run [--device <name>] [--url <url>] [--command <cmd>] [--flow <path>] [--out <dir>]` / `agenthaul_ios_run`: boots a simulator on a CI runner, installs configured `.app` (`buildCommand`/`appPath`/`appUrl`) or `expoGo`, optionally opens a URL, runs an arbitrary simulator command (`AGENTHAUL_IOS_UDID` set) and/or Maestro flows, and downloads artifacts.
- `agenthaul ios check [step...]`, `agenthaul ios exec [--artifact <glob>]... -- <command>`, `agenthaul ios init` (starter CI workflows).

## Evidence

Define opaque capture units in `agenthaul.config.*` under `evidence.captures` (each `{ name, run, outDir?, env?, device?, viewport? }`). Agenthaul runs each command on the base ref and head ref (setting `AGENTHAUL_EVIDENCE_OUT`, `AGENTHAUL_EVIDENCE_REF`, `AGENTHAUL_EVIDENCE_GIT_REF`, and `AGENTHAUL_EVIDENCE_CAPTURE`), collects media from each output folder, pairs files by filename, builds a generic structured evidence manifest (`commitSha`, `captureName`, `device`, `viewport`, `command`, `durationMs`, `costEstimate`, `notChecked`, `artifacts`/`pairs`), uploads via the configured sink, and publishes the report to the PR: with `githubPrArtifactSink`, it publishes a PR artifact on the PR's Artifacts tab updated in place by title/name (`--title` / `title`); with other sinks, it upserts one tagged PR comment matched by `--marker` / `marker` (default `<!-- agenthaul:evidence -->`):

```sh
agenthaul evidence --pr 123 --capture home-screen --not-checked "Offline mode skipped" --manifest-out evidence-manifest.json
```

- MCP equivalent: `agenthaul_evidence({ pr: 123, captures: ["home-screen"], notChecked: ["Offline mode skipped"] })`.
- To compose a custom PR comment layout, pass `--upload-only --json` (MCP: `uploadOnly: true`) to get the structured JSON manifest and paired URLs, write your own Markdown, and upsert with `agenthaul publish --pr 123 --update --marker "<!-- my-evidence -->" --markdown-file report.md` (MCP: `agenthaul_publish({ pr: 123, markdown, updateComment: true, marker: "<!-- my-evidence -->" })`).

## Publishing
- `agenthaul publish [--sink <name>] [--pr <n>] [--title <text>] [--prefix <path>] [--upload-only] [--markdown-file <path>] [file[::caption]...]` / `agenthaul_publish`: upload files to a sink, post/update (`updateComment: true`) custom Markdown, or generate a table.
- Custom PR report (layout example in [references/pr-comment.md](references/pr-comment.md) / MCP resource `agenthaul://skill/references/pr-comment.md`):
  1. Inspect each screenshot and exclude any that show secrets or private details. Ensure a shareable sink is configured (or pass `--sink <name>`; without a configured sink, `localSink` writes local filesystem paths that PR readers cannot open), then upload selected files without posting (`agenthaul publish a.png b.png`, or add `--pr 123 --upload-only` for PR-scoped sinks such as `githubPrArtifactSink`).
  2. Verify the returned entries are shareable URLs, then compose Markdown with those URLs and post once, keeping the same `--sink <name>` / `sink` if step 1 used a named sink (`agenthaul publish [--sink <name>] --pr 123 --markdown-file report.md`, or `agenthaul_publish({ pr: 123, markdown, sink })`).

## Cleanup & Usage
- `agenthaul probe <check|run|phone> [--require <cap>]` (`agenthaul_probe`), `agenthaul reap [--list|--all] [--json]` (`agenthaul_reap`), `agenthaul usage [--month YYYY-MM] [--json]` (`agenthaul_usage`).

## Custom Tools & MCP
- `agenthaul tool <name> [--json '{}']`, `agenthaul mcp init`.
- `agenthaul_evidence` runs configured opaque base/head captures, pairs collected media by filename, uploads via sink, and publishes a PR artifact (on the PR's Artifacts tab, updated by `title`, when using `githubPrArtifactSink`) or upserts one tagged PR comment (matched by `marker`, otherwise).
- Long-running MCP tools (`agenthaul_check`, `agenthaul_run`, `agenthaul_phone_verify`, `agenthaul_phone_session`, `agenthaul_phone_snapshot`, `agenthaul_phone_maestro`, `agenthaul_phone_shard`, `agenthaul_ios_run`, `agenthaul_workspace`; not `agenthaul_phone_act`) accept `async: true` and auto-detach after `waitSeconds` (max `120`), returning a `jobId` for `agenthaul_job({ action: "wait"|"cancel"|"list", id })`.
