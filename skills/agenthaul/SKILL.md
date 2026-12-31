---
name: agenthaul
description: Use agenthaul via MCP or the CLI to run remote checks, builds and tests. Use when offloading heavy commands, running Maestro flows on cloud Android phones or iOS simulators, or posting screenshots to a pull request.
---

# agenthaul

Use the connected MCP tools or the project's CLI installation. For a global install run `agenthaul` directly. Configs live in the checkout root, `.agenthaul/`, or `tools/agenthaul/`. Global MCP mode requires the user's trust grant for each checkout. Never grant trust automatically.

## Setup (`init`)

When a repository has no `agenthaul.config.*` yet (or when adding another provider), run `init` non-interactively to compose a validated config from existing provider and preset primitives:

```sh
agenthaul init --non-interactive --provider <instabox|freestyle|github-actions|codespaces|modal|ssh|codemagic> [--preset <checks|t3os|phone|ios|gpu>] [--mode keep|extend|overwrite] [--no-run] [--json]
```

- Supply provider keys only via environment variables or `.env.local` (never on CLI argv, and never print or echo their values). Add `--write-env` to persist env-provided keys to `.env.local` (`0600`) with `.gitignore` protection.
- Existing configs are never overwritten silently: pass `--mode keep`, `--mode extend`, or `--mode overwrite` on re-runs.
- Common flags: `--machine <name>` (persistent machine), `--host <user@host[:port]>` (required for `ssh`), `--gpu <type>` (for `modal`), `--section <check|run|phone|ios|workspace>`, `--setup <cmd>`, `--step name=cmd` (repeatable).
- After setup, compose `check`, `run`, `phone`, `ios`, `probe`, and `workspace` primitives directly as needed.

## Checks

- `agenthaul check` runs every configured step; `agenthaul check typecheck test` runs those. One line per step; a failing step prints its log's tail and the command exits non-zero. Logs land in the directory printed at the end.
- Batch related local edits before running `agenthaul check` rather than running after every single-file edit.
- Parallel runs queue for a shared machine. "Waiting for machine ...: N run(s) ahead" is normal; do not retry or cancel.
- `agenthaul run -- <command>` runs anything else remotely. Add `--artifact 'glob'` to copy outputs back.

## Persistent workspaces

- If the project configures a `workspace`, use `agenthaul_workspace({ action: "status" })` to inspect it without waking it. Use `up` to resume it before starting work.
- When you control all work on the VM, wait for every delegated task and background job to finish before calling `agenthaul_workspace({ action: "suspend" })`. Leave the VM running if another session may still need it. Agenthaul checks its own queue and any configured idle probe.
- If the project provides an `idleCheck` that covers all work, you can instead start `agenthaul_workspace({ action: "watch", async: true })` once after dispatch. Keep MCP running and use `agenthaul_job` to wait or cancel. Cancel before interactive reuse.
- CLI equivalents are `agenthaul workspace status`, `up`, `suspend` and, with an idle probe, `watch`.

## Android phone

Prefer the atomic `phone verify` flow whenever you want to boot a phone, run `phone.prepare` + Maestro + `logcat --fail-on`, optionally publish screenshots, and guarantee VM deletion on every exit path:

```sh
agenthaul phone verify .maestro/smoke.yaml --fail-on "Font loading failed" --out /tmp/phone-shots --arg url=exp://...
```

Pass `--no-prepare` to skip a configured `phone.prepare` hook, `--out <dir>` to keep screenshots locally, or `--keep-on-failure` to leave the phone VM running on a failed verification so you can inspect selectors with `phone ui` / `phone maestro` before running `phone down <id>`. For several related trusted verifications in sequence, opt in to reuse a healthy running phone with `--reuse-phone` (or `--phone <id>`, optional `--reuse-scope <tag>`) — agenthaul checks health, resets app/browser/clipboard/logcat state between previews, enforces exclusive leases and bounded lifetime, and lets you clean up with `agenthaul phone pool clear` or `phone down <id>`. Disposable VMs remain the default.

For interactive exploration:

```sh
vm=$(agenthaul phone up)                      # prints only the id (runs phone.prepare unless --no-prepare)
trap 'agenthaul phone down "$vm"' EXIT        # always delete it
agenthaul phone open "$vm" "<exp:// url>"
agenthaul phone ui "$vm"                      # "x y label" lines
agenthaul phone tap "$vm" "Settings"          # exact label; add a number for the nth match
agenthaul phone shot "$vm" /tmp/settings.png  # then look at the PNG
agenthaul phone maestro "$vm" .maestro /tmp/maestro-out
agenthaul phone logcat "$vm" --fail-on "Font loading failed"
```

- On an open MCP session, batch related steps with `agenthaul_phone_act({ id, steps: [{ action: "tap", label: "Settings" }, { action: "ui" }] })`. Inspect the returned UI before continuing. In a `phone.prepare` hook, pass the same steps to `phone.act(steps)` and check `result.ok`.
- Use `set -e` in shell scripts that chain `phone tap` / `phone type` calls so a missed tap fails fast instead of tapping through the wrong screen.
- Prefer `phone maestro` for multi-step UI flows instead of chaining many `phone tap` / `phone type` commands.
- Poll `phone ui` until the screen you expect shows before tapping.
- `tap` taps whatever is on top at that point; scroll a control out from under a tab bar first (`phone adb "$vm" shell input swipe ...`).
- For names listed in `phone.typeEnvAllowlist`, type secrets with `phone type-env "$vm" VAR_NAME`; never print them, and never take a screenshot while a password is revealed.
- Always run `phone down` when finished, on every exit path. Phones also delete themselves after their configured lifetime.

## iOS Simulator

- For projects with an `ios` config, use the configured CI runner. If the workflow is missing, `agenthaul ios init` generates starter files for review and commit before the first run.
- Run a Maestro flow with `agenthaul_ios_run({ flow: ".maestro/smoke.yaml", async: true })` when available and wait with `agenthaul_job`. The CLI equivalent is `agenthaul ios run --flow .maestro/smoke.yaml --out ios-shots`. Inspect the downloaded screenshots and test reports.
- Use `agenthaul ios check` for configured `ios.checks` or `agenthaul ios exec -- <command>` for a custom CI command.

## Remote Cache

- If `cache` is configured in `agenthaul.config.*`, `agenthaul check` and `agenthaul run` automatically inject `TURBO_API`/`TURBO_TEAM`/`TURBO_TOKEN` (`token` defaults to `TURBO_TOKEN` and `signatureKey` defaults to `TURBO_REMOTE_CACHE_SIGNATURE_KEY` from the environment or `.env.local`, skipping cleanly when the token is unset so forks still pass).
- `agenthaul cache deploy [--name <worker>] [--bucket <r2>] [--team <slug[,slug2]>] [--expire-days <n>] [--read-only] [--write-env] [--json]` idempotently provisions the R2 bucket + `artifacts/` lifecycle rule, sets or generates `TURBO_TOKEN`, deploys the bundled Cloudflare Worker (directly via `CLOUDFLARE_API_TOKEN` REST API with zero Wrangler dependency, or falling back to Wrangler), and runs an end-to-end `probeCache` roundtrip without vendoring Worker code into the repo.
- `agenthaul cache status` checks remote cache reachability; `agenthaul cache status --probe` runs a full `PUT -> HEAD -> GET -> DELETE` roundtrip check (add `--json` for machine-readable output; secrets are never printed).
- `agenthaul cache init [dir] [--name <worker>] [--bucket <r2-bucket>] [--team <slug>]` is an eject hatch that scaffolds a customizable standalone Cloudflare Workers + R2 project.

## Cleanup & Usage

- `agenthaul reap --list` lists agenthaul-labelled ephemeral machines (provider, id, purpose, state, age, expiry).
- `agenthaul reap` deletes expired agenthaul-labelled machines and prunes stale local session markers whose VMs are already gone; `agenthaul reap --all` deletes all agenthaul-labelled ephemeral machines (never touching configured persistent or unrelated machines). Add `--json` for machine-readable output.
- `agenthaul usage [--month YYYY-MM] [--all] [--provider <name>] [--json]` summarizes monthly machine-minutes and phone-hours per provider from `~/.agenthaul/usage.jsonl` against default or configured free-tier budgets, warning on stderr when approaching limits.

## Evidence

Define opaque capture units in `agenthaul.config.*` under `evidence.captures` (each `{ name, run, outDir?, env?, device?, viewport? }`). Agenthaul runs each command on the base ref and head ref (setting `AGENTHAUL_EVIDENCE_OUT`, `AGENTHAUL_EVIDENCE_REF`, `AGENTHAUL_EVIDENCE_GIT_REF`, and `AGENTHAUL_EVIDENCE_CAPTURE`), collects media from each output folder, pairs files by filename, builds a generic structured evidence manifest (`commitSha`, `captureName`, `device`, `viewport`, `command`, `durationMs`, `costEstimate`, `notChecked`, `artifacts`/`pairs`), uploads via the configured sink, and publishes the report to the PR: with `githubPrArtifactSink`, it publishes a PR artifact on the PR's Artifacts tab updated in place by title/name (`--title` / `title`); with other sinks, it upserts one tagged PR comment matched by `--marker` / `marker` (default `<!-- agenthaul:evidence -->`):

```sh
agenthaul evidence --pr 123 --capture home-screen --not-checked "Offline mode skipped" --manifest-out evidence-manifest.json
```

- MCP equivalent: `agenthaul_evidence({ pr: 123, captures: ["home-screen"], notChecked: ["Offline mode skipped"] })`.
- To compose a custom PR comment layout, pass `--upload-only --json` (MCP: `uploadOnly: true`) to get the structured JSON manifest and paired URLs, write your own Markdown, and upsert with `agenthaul publish --pr 123 --update --marker "<!-- my-evidence -->" --markdown-file report.md` (MCP: `agenthaul_publish({ pr: 123, markdown, updateComment: true, marker: "<!-- my-evidence -->" })`).

## Publishing

For screenshot reviews, read the Markdown reference supplied by the user or project, or use [the bundled example](references/pr-comment.md) (MCP resource `agenthaul://skill/references/pr-comment.md`). Treat it as a layout example. Choose the groupings, captions and image sizes that best explain this run.

1. Capture without `pr` or `sink`. Inspect the screenshots and exclude secrets and private details. Upload the selected files once with `agenthaul_publish({ files: [...] })` without `pr` (CLI: `agenthaul publish a.png b.png`). For `githubPrArtifactSink`, pass `pr` and `uploadOnly: true` (CLI: `agenthaul publish --pr 123 --upload-only a.png b.png`) so attachments are reserved against that PR. Reuse existing upload URLs if available.
2. Write the final Markdown yourself. Match each `published[].file` to its `url` (CLI prints URLs in order). Use shareable URLs, descriptive alt text and actual observations, including failures or skipped checks. Follow the project's attribution rules. Preview the report and check that all example content has been replaced.
3. Post once with `agenthaul_publish({ pr: 123, markdown: body })` (CLI: `agenthaul publish --pr 123 --markdown-file report.md`; pass `sink` / `--sink` and `title` / `--title` when targeting a named sink or PR artifact). Omit files on this call. To refresh a tagged PR comment, use `updateComment: true` and the same `title` on each MCP call that posts; `githubPrArtifactSink` updates artifacts with the same name in place automatically. Verify the returned comment or artifact URL.

For a simple automatic table, use `agenthaul publish --pr 123 a.png::"Home" b.png::"Settings"` or pass `files` and `pr` together to `agenthaul_publish`.

## Custom Tools & MCP

- `agenthaul tool <name> [--json '{"key":"value"}']` runs a repo-defined custom tool from `agenthaul.config.*`.
- `agenthaul mcp init [--path .mcp.json]` writes or merges an `.mcp.json` entry for the built-in stdio MCP server (`agenthaul mcp`).
- The MCP server handles JSON-RPC requests concurrently (`ping`, `tools/list`, and independent `tools/call` requests never block behind long-running checks or phone verifications; operations on the same open phone `id` serialize automatically) and streams `notifications/progress` stage updates and keepalive heartbeats whenever the client provides `_meta.progressToken`.
- When connected via MCP, prefer native MCP tools over shelling out to the CLI:
  - `agenthaul_check` / `agenthaul_run` for remote repo checks and arbitrary commands.
  - `agenthaul_phone_verify` for one-shot verification with inline PNGs. The VM is destroyed by default. Pass `reusePhone: true` (and optional `reuseScope`) or `phoneId` to opt in to reusing a healthy running phone across related trusted verifications with automatic health checks, exclusive locking, and app/session/logcat state resets between previews. Set `keepOnFailure: true` to keep a failed VM and receive its `machineId`. For interactive debugging, use `agenthaul_phone_session` with batched `agenthaul_phone_act` and `agenthaul_phone_maestro`. Maestro returns inline PNGs and supports `logcatFailOn`. On shared HTTP servers, reconnecting to the same project preserves open phones and detached jobs. Check `agenthaul_phone_session({ action: "list" })` (which also lists `pooled` reusable phones) and `agenthaul_job({ action: "list" })` before starting duplicate work. Close your phone explicitly with `agenthaul_phone_session({ action: "down", id })` when done.
  - For multi-step `agenthaul_check` runs, cold-cache builds, slower providers, image rebuilds, or multi-flow Maestro suites (anything that may approach a client's fixed MCP RPC timeout, e.g. 180s), pass `async: true` to `agenthaul_check`, `agenthaul_run`, `agenthaul_phone_verify`, `agenthaul_phone_session`, or `agenthaul_phone_maestro`, then poll with `agenthaul_job({ action: "wait", id, waitSeconds: 60 })` (max `120`) or cancel with `action: "cancel"`. Even without `async: true`, those tools automatically detach into a background job after `waitSeconds` (default `120`, max `120`) and return a `jobId` — do not fall back to the CLI wrapper for long-running checks or commands.
  - `agenthaul_evidence` to run configured opaque base/head captures, pair collected media by filename, upload via sink, and publish the PR report (a PR artifact on the PR's Artifacts tab updated by `title` when using `githubPrArtifactSink`, or a tagged PR comment upserted by `marker` otherwise).
  - `agenthaul_publish` to upload local screenshot files or a directory to the configured sink and optionally post or update (`updateComment: true`) a PR comment with a table or your finished Markdown.
  - `agenthaul_usage` to inspect monthly machine-minutes, phone-hours, and free-tier budgets from the local usage ledger; `agenthaul_reap` / `agenthaul_probe` for machine maintenance; `agenthaul_cache_status` (when `cache` is configured) to verify the remote cache.
