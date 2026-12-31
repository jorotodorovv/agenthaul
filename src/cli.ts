#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { validateConfig, loadConfig, makeCtx, runCustomTool, type AgenthaulConfig, type Ctx } from "./config.js";
import { normalizeCacheUrl, probeCache, resolveCacheConfig, resolveCacheEnv, scaffoldCloudflareCache } from "./core/cache.js";
import { deployCloudflareCache, writeTokenToEnvLocal } from "./core/cache-deploy.js";
import { localEnv } from "./core/env.js";
import { errorMessage, parseJson } from "./core/json.js";
import { acquire, DEFAULT_PROBE_LIFETIME_MINUTES, destroyEphemeral, isPersistent } from "./core/machine.js";
import { normalizeMachineSpecs } from "./core/routing.js";
import { workspace, workspaceActions } from "./presets/workspace.js";
import { checkProbeRequirements, probe } from "./core/probe.js";
import { formatReapTable, reapSpecs, specsFromConfig } from "./core/reaper.js";
import { assertNoSecretsInText } from "./core/secrets.js";
import { isExcludedSecretPath, type SyncOptions } from "./core/sync.js";
import {
  formatUsageReport, listReapableSessions, projectUsagePolicy, summarizeUsage,
  withUsageLedger, withUsagePolicy, type UsageConfig,
} from "./core/usage.js";
import { log } from "./core/log.js";
import { discoverKnownProviders, isReapDiscoveryEnabled } from "./providers/discover.js";
import { initMcpConfig } from "./mcp/init.js";
import { setTrust } from "./mcp/workspace.js";
import { runCheck } from "./presets/check.js";
import { runRemote } from "./presets/run.js";
import { iosCheck, iosExec, iosInit, iosRun } from "./presets/ios.js";
import {
  clearPooledPhones, createNamedSnapshot, deleteNamedSnapshot, ensureImage, formatSnapshotSize,
  listNamedSnapshots, listPooledPhones, phoneAt, phoneShard, phoneUp, phoneVerify, projectIsolationKey,
  removePooledPhone, restoreNamedSnapshot,
} from "./phone/index.js";
import { localSink } from "./sinks/index.js";
import { jobSummary, markdownTable, parseArtifactArg, publishPrReport, upload } from "./reporters/index.js";
import { runEvidence } from "./evidence/index.js";
import { runInit } from "./init/index.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";

const HELP = `agenthaul - haul heavy dev work off your laptop

Usage: agenthaul [--config <file>] <command> [args]
       agenthaul --help | -h | --version | -v

  init [--provider <name>] [--preset <preset>] [--mode <keep|extend|overwrite>] [--non-interactive] [--no-run] [--json]
                                   interactive (or flag-driven) setup from zero to first successful run
  doctor [--json]                  run diagnostic checks (config, credentials, reachability, capabilities, ledger, MCP)
  check [--skip-secret-scan] [step...]
                                   run the configured checks on the check machine
  run [--skip-secret-scan] [--artifact <glob>]... [--out <dir>] [--timeout <min>] -- <command...>
                                   run any command in your working tree on a remote machine
  workspace <status|up|suspend|watch>  manage a persistent workspace (watch requires idleCheck)
  probe <check|run|phone> [--require <cap>]...
                                   print what the job's machine offers (KVM, GPU, CPUs, memory, tools); exits 1 if a --require check fails
  reap [--dry-run|--list] [--all] [--json]
                                   list or delete agenthaul-labelled machines past their lifetime
  usage [--month YYYY-MM] [--all] [--provider <name>] [--ledger <path>] [--json]
                                   summarize monthly machine-minutes and phone-hours against free-tier budgets

  phone up [--snapshot <name[@version]>] [--no-prepare] [--arg key=value]...
                                   boot a cloud phone (running phone.prepare unless --no-prepare); prints its id
  phone verify [flow] [--snapshot <name[@version]>] [--pr <n>] [--sink <name>] [--title <text>] [--prefix <path>] [--fail-on <text>]... [--out <dir>] [--no-prepare] [--keep-on-failure] [--reuse-phone] [--phone <id>] [--reuse-scope <scope>] [--keep-phone] [--arg key=value]...
                                   atomic flow: boot (or opt-in reuse), prepare, Maestro, logcat, publish, and cleanup
  phone shard [flow|dir] [--flows <a,b,...>] [--concurrency <n>] [--snapshot <name[@version]>] [--leg-timeout <sec>] [--pr <n>] [--sink <name>] [--title <text>] [--prefix <path>] [--fail-on <text>]... [--out <dir>] [--no-prepare] [--arg key=value]... [--json]
                                   shard Maestro flows across parallel cloud phones (one flow per phone) with a merged report
  phone pool [list] [--scope <scope>] [--json]
  phone pool clear [--scope <scope>] [--all] [--json]
                                   inspect or destroy opt-in reusable phones for this project
  phone snapshot create <id> <name> [--app <pkg>] [--description <text>] [--retention <n>] [--no-validate] [--json]
                                   capture a named, versioned snapshot from a running phone
  phone snapshot list [name] [--no-quarantined] [--json]
                                   list named snapshots with metadata, sizes and health status
  phone snapshot restore <name[@version]> [--prepare] [--arg key=value]...
                                   restore a named snapshot onto a fresh phone; prints its id
  phone snapshot delete <name[@version]> [--json]
                                   delete one snapshot version or all versions of a name
  phone open <id> <url>            open an exp:// or https:// URL in Expo Go (--browser: default handler)
  phone ui <id>                    on-screen labels with tap points ("x y label")
  phone tap <id> <label> [n] [--retries <n>] [--retry-delay-ms <ms>]
                                   tap the nth element with that exact label
  phone type <id> <text>           type into the focused field
  phone type-env <id> <VAR>        type a variable listed in phone.typeEnvAllowlist
  phone shot <id> <file.png>       save a screenshot here
  phone maestro <id> [flow|dir] [artifacts-dir]
                                   run Maestro flows and copy screenshots and reports back
  phone logcat <id> [--fail-on <text>]...
                                   print the React Native log; exit 1 when a --fail-on text shows up
  phone adb <id> <args...>         run adb on the phone
  phone expo-go <id>               install the Expo Go that matches the app's Expo SDK
  phone down <id>                  delete the phone
  phone image [--full]             (re)build the phone image (Freestyle snapshot)

  ios run [--runner <name>] [--ref <branch>] [--machine <label>] [--workflow <id>] [--skip-secret-scan] [--device <name>] [--url <url>] [--flow <path>] [--out <dir>] [--timeout <min>]
                                   boot an iOS Simulator on a CI runner, run Maestro/URL, download screenshots
  ios check [--runner <name>] [--ref <branch>] [--machine <label>] [--workflow <id>] [--skip-secret-scan] [--out <dir>] [--timeout <min>] [step...]
                                   run configured ios.checks (build, lint, test) on a CI runner
  ios exec [--runner <name>] [--ref <branch>] [--machine <label>] [--workflow <id>] [--skip-secret-scan] [--artifact <glob>]... [--out <dir>] [--timeout <min>] -- <command...>
                                   run any command on a CI runner and copy matching artifacts back
  ios init [--runner <name>] [--force]
                                   write starter CI workflow template(s) for configured iOS runner(s)

  publish [--skip-secret-scan] [--sink <name>] [--pr <n>] [--title <text>] [--prefix <path>] [--update] [--marker <text>] [--upload-only] <file[::caption]>...
                                   upload files to a sink; with --pr, post a PR comment or PR artifact (unless --upload-only)
  publish [--skip-secret-scan] --pr <n> [--sink <name>] [--title <text>] [--update] [--marker <text>] --markdown-file <path>
                                   post a finished Markdown (or HTML) report using already uploaded URLs
  evidence [--skip-secret-scan] [--pr <n>] [--capture <name>]... [--base <ref>] [--head <ref>] [--sink <name>] [--title <text>] [--marker <text>] [--prefix <path>] [--device <name>] [--viewport <WxH>] [--not-checked <note>]... [--manifest-out <path>] [--upload-only] [--json]
                                   run configured captures on base and head refs, pair by filename, build a structured manifest, upload via sink, and upsert one PR comment

  cache deploy [--name <worker>] [--bucket <r2-bucket>] [--team <slug[,slug2]>] [--expire-days <n>] [--token <token>] [--read-only] [--account-id <id>] [--write-env] [--no-probe] [--json]
                                   provision R2 bucket + lifecycle rule and deploy the bundled Cloudflare Worker
  cache status [--probe] [--json]  verify configured remote cache status (--probe runs a read/write roundtrip)
  cache init [dir] [--name <worker>] [--bucket <r2-bucket>] [--team <slug>] [--force]
                                   eject/scaffold a customizable Cloudflare Workers + R2 cache project

  tool <name> [--json <json>]      run a custom tool defined in agenthaul.config.*
  mcp [--max-phones <n>]           start the built-in stdio MCP server backed by agenthaul.config.*
  mcp install | status | uninstall  manage the user service
  mcp serve|install [--dashboard] [--port <n>] [--global | --project <name=path>...] [--max-phones <n>] [--max-runs <n>] [--retention-days <n>] [--budgets <file>] [--budget-mode hard|warn]
                                   share trusted project workers over authenticated loopback HTTP
  mcp --global                     discover one trusted checkout using MCP roots or cwd
  mcp trust | mcp untrust          allow or revoke global and HTTP access for this checkout
  mcp init [--path <file>] [--command <cmd>] [--force]
                                   write or print a .mcp.json entry for the agenthaul MCP server

Config: agenthaul.config.* in the Git root, .agenthaul/ or tools/agenthaul/ (or --config <file>).`;

interface Parsed {
  positional: string[];
  flags: Map<string, string[]>;
  rest: string[];
}

interface FlagSpec {
  values?: string[];
  booleans?: string[];
  config?: false;
}

const phoneFlow = ["snapshot", "arg", "pr", "sink", "title", "prefix", "fail-on", "out"];
const iosJob = ["runner", "ref", "machine", "workflow", "out", "timeout"];
const cacheNames = ["name", "bucket", "team"];
const daemon = {
  values: ["port", "project", "max-phones", "max-runs", "budgets", "budget-mode", "retention-days"],
  booleans: ["dashboard", "global"],
  config: false,
} satisfies FlagSpec;

const commandFlags: Record<string, FlagSpec> = {
  init: {
    values: [
      "provider", "preset", "section", "mode", "format", "env-file", "machine", "template", "repo",
      "machine-type", "image", "gpu", "host", "user", "port", "identity-file", "snapshot", "setup", "step",
    ],
    booleans: ["non-interactive", "yes", "force", "write-env", "no-write-env", "run", "no-run", "no-gitignore", "json"],
  },
  check: { booleans: ["skip-secret-scan"] },
  doctor: { booleans: ["json"] },
  run: { values: ["artifact", "out", "timeout"], booleans: ["skip-secret-scan"] },
  probe: { values: ["require"] },
  usage: { values: ["ledger", "month", "provider"], booleans: ["all", "json"] },
  reap: { booleans: ["dry-run", "list", "all", "json"] },
  publish: { values: ["pr", "sink", "title", "prefix", "markdown-file", "marker"], booleans: ["upload-only", "skip-secret-scan", "update"] },
  evidence: {
    values: ["pr", "capture", "base", "head", "sink", "title", "marker", "prefix", "device", "viewport", "not-checked", "manifest-out"],
    booleans: ["upload-only", "json", "skip-secret-scan"],
  },
  tool: { values: ["json"] },

  "phone up": { values: ["snapshot", "arg"], booleans: ["no-prepare"] },
  "phone verify": {
    values: [...phoneFlow, "phone", "reuse-scope"],
    booleans: ["no-prepare", "keep-on-failure", "reuse-phone", "keep-phone"],
  },
  "phone shard": { values: [...phoneFlow, "flows", "concurrency", "leg-timeout"], booleans: ["no-prepare", "json"] },
  "phone pool list": { values: ["scope"], booleans: ["json"] },
  "phone pool clear": { values: ["scope"], booleans: ["all", "json"] },
  "phone snapshot create": { values: ["app", "description", "retention"], booleans: ["no-validate", "json"] },
  "phone snapshot list": { booleans: ["no-quarantined", "json"] },
  "phone snapshot restore": { values: ["arg"], booleans: ["prepare"] },
  "phone snapshot delete": { booleans: ["json"] },
  "phone image": { booleans: ["full"] },
  "phone open": { booleans: ["browser"] },
  "phone tap": { values: ["retries", "retry-delay-ms"] },
  "phone logcat": { values: ["fail-on"] },

  "ios run": { values: [...iosJob, "device", "url", "flow"], booleans: ["skip-secret-scan"] },
  "ios check": { values: iosJob, booleans: ["skip-secret-scan"] },
  "ios exec": { values: [...iosJob, "artifact"], booleans: ["skip-secret-scan"] },
  "ios init": { values: ["runner"], booleans: ["force"] },
  "cache deploy": {
    values: [...cacheNames, "expire-days", "token", "account-id"],
    booleans: ["read-only", "write-env", "no-probe", "json"],
  },
  "cache init": { values: cacheNames, booleans: ["force"] },
  "cache status": { booleans: ["probe", "json"] },

  mcp: { values: ["max-phones"], booleans: ["global"] },
  "mcp init": { values: ["path", "command"], booleans: ["force"] },
  "mcp serve": { ...daemon, booleans: [...daemon.booleans, "service"] },
  "mcp install": daemon,
  "mcp status": { config: false },
  "mcp uninstall": { config: false },
  "mcp trust": { config: false },
  "mcp untrust": { config: false },
};

// Commands without an entry (including all workspace actions) accept only global flags.
function commandName([command = "", sub, action]: string[]): string {
  if (command === "phone" && (sub === "pool" || sub === "snapshot")) return `phone ${sub} ${action ?? "list"}`;
  if (sub && ["workspace", "phone", "ios", "cache", "mcp"].includes(command)) return `${command} ${sub}`;
  return command;
}

const valueFlags = new Set(["config", ...Object.values(commandFlags).flatMap(spec => spec.values ?? [])]);
const isFlag = (arg: string) => arg.startsWith("-") && arg !== "-" && !/^-\d+(?:\.\d+)?$/.test(arg);

/** Collect interleaved flags and positionals, then validate against the resolved subcommand. */
export function parseArgs(argv: readonly string[]): Parsed {
  const positional: string[] = [];
  const options: { flag: string; value: string | undefined }[] = [];
  let rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--") {
      rest = argv.slice(i + 1);
      break;
    }
    if (!isFlag(arg)) {
      positional.push(arg);
      // adb arguments and typed text are opaque, including literal "--" and agenthaul flags.
      if (positional.length === 3 && positional[0] === "phone" && (positional[1] === "adb" || positional[1] === "type")) {
        rest = argv.slice(i + 1);
        break;
      }
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = arg === "-h" ? "--help" : arg === "-v" ? "--version" : eq < 0 ? arg : arg.slice(0, eq);
    let value = eq < 0 ? undefined : arg.slice(eq + 1);
    // Only tool takes JSON input. Everywhere else --json toggles output formatting.
    const takesValue = flag === "--json" ? positional[0] === "tool" : valueFlags.has(flag.slice(2));
    const next = argv[i + 1];
    if (value === undefined && takesValue && next !== undefined && !isFlag(next)) value = argv[++i];
    options.push({ flag, value });
  }

  const command = commandName(positional);
  const spec = commandFlags[command] ?? {};
  const flags = new Map<string, string[]>();
  const target = command ? `agenthaul ${command}` : "agenthaul";
  for (const { flag, value } of options) {
    const name = flag.slice(2);
    const boolean = name === "help" || name === "version" || spec.booleans?.includes(name);
    const allowed = boolean || (name === "config" && spec.config !== false) || spec.values?.includes(name);
    if (!flag.startsWith("--") || !allowed) throw new Error(`Unknown flag ${flag} for ${target}. Run \`agenthaul help\`.`);
    if (boolean && value !== undefined && value !== "true" && value !== "false") {
      throw new Error(`Invalid ${flag} for ${target}. Expected true or false. Run \`agenthaul help\`.`);
    }
    if (!boolean && value === undefined) throw new Error(`${flag} needs a value for ${target}. Run \`agenthaul help\`.`);
    flags.set(name, [...(flags.get(name) ?? []), value ?? "true"]);
  }
  return { positional, flags, rest };
}

const one = (p: Parsed, name: string) => p.flags.get(name)?.at(-1);

const PackageJsonSchema = z.object({ version: z.string() });
const PositiveIntSchema = z.coerce.number().int().positive();

export function parsePositiveInt(raw: string, what: string): number {
  const result = PositiveIntSchema.safeParse(raw);
  if (!result.success) throw new Error(`Invalid ${what}: "${raw}" (expected a positive integer).`);
  return result.data;
}

export function parseKeyValueArgs(raw: readonly string[] | undefined): Record<string, string> | undefined {
  if (!raw?.length) return undefined;
  const out: Record<string, string> = {};
  for (const entry of raw) {
    const eq = entry.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid --arg "${entry}" (expected key=value).`);
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined || value === "") throw new Error(`Missing ${what}. Run \`agenthaul help\`.`);
  return value;
}

function effectiveSync(config: AgenthaulConfig, args: Parsed): SyncOptions | undefined {
  if (one(args, "skip-secret-scan") === "true") {
    return { ...config.sync, secretScan: false };
  }
  return config.sync;
}

function effectivePublishSync(config: AgenthaulConfig, args: Parsed): SyncOptions | undefined {
  const base =
    config.publish?.secretScan !== undefined
      ? { ...config.sync, secretScan: config.publish.secretScan }
      : config.sync;
  if (one(args, "skip-secret-scan") === "true") {
    return { ...base, secretScan: false };
  }
  return base;
}

/**
 * Translate SIGINT/SIGTERM into an AbortSignal so interrupted CLI commands (`check`, `run`,
 * `phone verify`) cleanly cancel remote jobs and release machine leases/VMs before exiting.
 */
async function withCliSignal<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let interrupted = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (interrupted) {
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
    interrupted = true;
    log(`Received ${sig}; cancelling remote work and cleaning up...`);
    controller.abort(new Error(`Interrupted by ${sig}`));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await fn(controller.signal);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function phone(config: AgenthaulConfig, ctx: Ctx, args: Parsed): Promise<number> {
  const phoneConfig = need(config.phone, "phone config (phone: {...} in agenthaul.config.ts)");
  const [sub, id, ...more] = args.positional;
  if (sub === "up") {
    const skipPrepare = one(args, "no-prepare") === "true";
    const snapshot = one(args, "snapshot");
    const prepArgs = parseKeyValueArgs(args.flags.get("arg"));
    const p = await phoneUp(phoneConfig, ctx, {
      ...(skipPrepare ? { skipPrepare: true } : {}),
      ...(snapshot !== undefined ? { snapshot } : {}),
      ...(prepArgs !== undefined ? { args: prepArgs } : {}),
    });
    await p.machine.close();
    process.stdout.write(`${p.machine.id}\n`);
    return 0;
  }
  if (sub === "verify") {
    const flow = id;
    const snapshot = one(args, "snapshot");
    const prRaw = one(args, "pr");
    const pr = prRaw !== undefined ? parsePositiveInt(prRaw, "--pr") : undefined;
    const sink = one(args, "sink");
    const title = one(args, "title");
    const prefix = one(args, "prefix");
    const failOn = args.flags.get("fail-on");
    const out = one(args, "out");
    const skipPrepare = one(args, "no-prepare") === "true";
    const keepOnFailure = one(args, "keep-on-failure") === "true";
    const reusePhone = one(args, "reuse-phone") === "true";
    const phoneId = one(args, "phone");
    const reuseScope = one(args, "reuse-scope");
    const keepPhone = one(args, "keep-phone") === "true";
    const prepArgs = parseKeyValueArgs(args.flags.get("arg"));
    const r = await withCliSignal((signal) =>
      phoneVerify(config, ctx, {
        ...(flow !== undefined ? { flow } : {}),
        ...(snapshot !== undefined ? { snapshot } : {}),
        ...(pr !== undefined ? { pr } : {}),
        ...(sink !== undefined ? { sink } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
        ...(failOn !== undefined ? { failOn } : {}),
        ...(out !== undefined ? { out } : {}),
        ...(skipPrepare ? { skipPrepare: true } : {}),
        ...(keepOnFailure ? { keepOnFailure: true } : {}),
        ...(reusePhone ? { reusePhone: true } : {}),
        ...(phoneId !== undefined ? { phoneId } : {}),
        ...(reuseScope !== undefined ? { reuseScope } : {}),
        ...(keepPhone ? { keepPhone: true } : {}),
        ...(prepArgs !== undefined ? { args: prepArgs } : {}),
        signal,
      }),
    );
    if (r.published?.length) {
      for (const pub of r.published) process.stdout.write(`${pub.url}\n`);
    } else {
      for (const s of r.shots) process.stdout.write(`${s.path}\n`);
    }
    if (!r.ok && r.error) log(r.error);
    return r.ok ? 0 : 1;
  }
  if (sub === "shard") {
    const flow = id;
    const rawFlows = args.flags.get("flows");
    const flows = rawFlows?.flatMap((entry) => entry.split(",").map((s) => s.trim()).filter(Boolean));
    if (rawFlows !== undefined && flows?.length === 0) {
      throw new Error("Invalid --flows: no flow names given.");
    }
    const concurrencyRaw = one(args, "concurrency");
    const concurrency = concurrencyRaw !== undefined ? parsePositiveInt(concurrencyRaw, "--concurrency") : undefined;
    const snapshot = one(args, "snapshot");
    const legTimeoutRaw = one(args, "leg-timeout");
    const legTimeoutMs = legTimeoutRaw !== undefined ? parsePositiveInt(legTimeoutRaw, "--leg-timeout") * 1000 : undefined;
    const prRaw = one(args, "pr");
    const pr = prRaw !== undefined ? parsePositiveInt(prRaw, "--pr") : undefined;
    const sink = one(args, "sink");
    const title = one(args, "title");
    const prefix = one(args, "prefix");
    const failOn = args.flags.get("fail-on");
    const out = one(args, "out");
    const skipPrepare = one(args, "no-prepare") === "true";
    const prepArgs = parseKeyValueArgs(args.flags.get("arg"));
    const asJson = one(args, "json") === "true";
    const r = await withCliSignal((signal) =>
      phoneShard(config, ctx, {
        ...(flow !== undefined ? { flow } : {}),
        ...(flows !== undefined ? { flows } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(snapshot !== undefined ? { snapshot } : {}),
        ...(legTimeoutMs !== undefined ? { legTimeoutMs } : {}),
        ...(pr !== undefined ? { pr } : {}),
        ...(sink !== undefined ? { sink } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
        ...(failOn !== undefined ? { failOn } : {}),
        ...(out !== undefined ? { out } : {}),
        ...(skipPrepare ? { skipPrepare: true } : {}),
        ...(prepArgs !== undefined ? { args: prepArgs } : {}),
        signal,
      }),
    );
    if (asJson) {
      const jsonPayload = {
        ...r,
        legs: r.legs.map(({ shots, ...leg }) => ({
          ...leg,
          shots: shots.map(({ path, caption }) => ({ path, caption })),
        })),
      };
      process.stdout.write(`${JSON.stringify(jsonPayload, null, 2)}\n`);
    } else {
      process.stdout.write(r.reportMarkdown);
    }
    return r.ok ? 0 : 1;
  }
  if (sub === "pool") {
    const action = id ?? "list";
    const scope = one(args, "scope");
    const asJson = one(args, "json") === "true";
    if (action === "list") {
      const items = listPooledPhones({
        projectKey: projectIsolationKey(ctx.root),
        provider: phoneConfig.machine.provider.name,
        ...(scope !== undefined ? { scope } : {}),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ phones: items }, null, 2)}\n`);
      } else if (!items.length) {
        log("No reusable phones in this project's pool.");
      } else {
        for (const item of items) {
          process.stdout.write(
            `${item.machineId}\t${item.status}\tscope=${item.scope}\treuses=${item.reuseCount}/${item.maxReuses}\texpires=${item.expiresAt}\n`,
          );
        }
      }
      return 0;
    }
    if (action === "clear") {
      const res = await clearPooledPhones(phoneConfig, ctx, {
        ...(scope !== undefined ? { scope } : {}),
        force: one(args, "all") === "true",
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        for (const destroyedId of res.destroyed) process.stdout.write(`${destroyedId}\n`);
        log(
          res.destroyed.length
            ? `Destroyed ${res.destroyed.length} pooled phone(s).`
            : "No idle pooled phones to destroy.",
        );
        if (res.skippedBusy.length) {
          log(`Skipped ${res.skippedBusy.length} in-use phone(s) (pass --all to force).`);
        }
        for (const err of res.errors) log(`Pool cleanup error: ${err}`);
      }
      return res.errors.length ? 1 : 0;
    }
    throw new Error(`Unknown phone pool action: ${action}. Use \`list\` or \`clear\`.`);
  }
  if (sub === "snapshot") {
    const action = id ?? "list";
    const asJson = one(args, "json") === "true";
    if (action === "create") {
      const targetPhoneId = need(more[0], "phone id (usage: phone snapshot create <phone-id> <name>)");
      const snapName = need(more[1], "snapshot name (usage: phone snapshot create <phone-id> <name>)");
      const appPackage = one(args, "app");
      const description = one(args, "description");
      const retentionRaw = one(args, "retention");
      const retention = retentionRaw !== undefined ? parsePositiveInt(retentionRaw, "--retention") : undefined;
      const validate = one(args, "no-validate") === "true" ? false : undefined;
      const result = await withCliSignal((signal) =>
        createNamedSnapshot(phoneConfig, ctx, targetPhoneId, snapName, {
          ...(appPackage !== undefined ? { appPackage } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(retention !== undefined ? { retention } : {}),
          ...(validate !== undefined ? { validate } : {}),
          signal,
        }),
      );
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`${result.snapshot.name}@${result.snapshot.version}\n`);
      }
      return 0;
    }
    if (action === "list") {
      const snapName = more[0];
      const includeQuarantined = one(args, "no-quarantined") !== "true";
      const snapshots = listNamedSnapshots(phoneConfig, ctx, {
        ...(snapName !== undefined ? { name: snapName } : {}),
        includeQuarantined,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ snapshots }, null, 2)}\n`);
      } else if (!snapshots.length) {
        log(snapName ? `No snapshots found for "${snapName}".` : "No named snapshots found for this project.");
      } else {
        for (const s of snapshots) {
          const parts = [
            `${s.name}@${s.version}`,
            s.healthStatus,
            `size=${formatSnapshotSize(s.sizeBytes)}`,
            ...(s.apiLevel ? [`api=${s.apiLevel}`] : []),
            `device=${s.deviceProfile ?? s.avd}`,
            ...(s.locale ? [`locale=${s.locale}`] : []),
            ...(s.appPackage ? [`app=${s.appPackage}`] : []),
            `created=${s.createdAt}`,
          ];
          process.stdout.write(`${parts.join("\t")}\n`);
        }
      }
      return 0;
    }
    if (action === "restore") {
      const ref = need(more[0], "snapshot name (usage: phone snapshot restore <name[@version]>)");
      const runPrepare = one(args, "prepare") === "true";
      const prepArgs = parseKeyValueArgs(args.flags.get("arg"));
      const { phone: restored } = await withCliSignal((signal) =>
        restoreNamedSnapshot(phoneConfig, ctx, ref, {
          skipPrepare: !runPrepare,
          ...(prepArgs !== undefined ? { args: prepArgs } : {}),
          signal,
        }),
      );
      await restored.machine.close();
      process.stdout.write(`${restored.machine.id}\n`);
      return 0;
    }
    if (action === "delete") {
      const ref = need(more[0], "snapshot name (usage: phone snapshot delete <name[@version]>)");
      const result = await deleteNamedSnapshot(phoneConfig, ctx, ref);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        for (const d of result.deleted) process.stdout.write(`${d.name}@${d.version}\n`);
        if (!result.deleted.length && !result.errors.length) {
          log(`No matching snapshots found for "${ref}".`);
        }
        for (const err of result.errors) {
          log(`Failed to delete ${err.snapshot.name}@${err.snapshot.version}: ${err.error}`);
        }
      }
      return result.errors.length ? 1 : 0;
    }
    throw new Error(`Unknown phone snapshot action: ${action}. Use \`create\`, \`list\`, \`restore\` or \`delete\`.`);
  }
  if (sub === "image") {
    await ensureImage(phoneConfig, ctx, { full: one(args, "full") === "true" });
    return 0;
  }
  const p = await phoneAt(phoneConfig, ctx, need(id, "phone id"));
  try {
    switch (sub) {
      case "down":
        await p.machine.destroy();
        removePooledPhone(p.machine.id);
        return 0;
      case "open":
        await p.open(need(more[0], "url"), one(args, "browser") === "true" ? "" : undefined);
        return 0;
      case "ui":
        process.stdout.write(`${await p.ui()}\n`);
        return 0;
      case "tap": {
        const nth = more[1] !== undefined ? parsePositiveInt(more[1], "tap match index") : 1;
        const retriesRaw = one(args, "retries");
        const delayRaw = one(args, "retry-delay-ms");
        await p.tap(need(more[0], "label"), nth, {
          ...(retriesRaw !== undefined ? { retries: parsePositiveInt(retriesRaw, "--retries") } : {}),
          ...(delayRaw !== undefined ? { delayMs: parsePositiveInt(delayRaw, "--retry-delay-ms") } : {}),
        });
        return 0;
      }
      case "type":
        await p.type(need(args.rest[0], "text"));
        return 0;
      case "type-env":
        await p.typeEnv(need(more[0], "variable name"));
        return 0;
      case "shot":
        process.stdout.write(`${await p.shot(need(more[0], "file"))}\n`);
        return 0;
      case "maestro": {
        const r = await p.maestro(more[0], more[1]);
        for (const f of r.files) log(f);
        return r.code ?? 1;
      }
      case "logcat": {
        const r = await p.readLogs(args.flags.get("fail-on") ?? []);
        process.stdout.write(r.text);
        if (r.hits.length) {
          log(`Found ${r.hits.length} line(s) matching --fail-on.`);
          return 1;
        }
        return 0;
      }
      case "adb": {
        const r = await p.adbRun(args.rest);
        process.stdout.write(r.stdout);
        process.stderr.write(r.stderr);
        return r.code ?? 1;
      }
      case "expo-go":
        await p.installConfiguredApp();
        return 0;
      default:
        throw new Error(`Unknown phone command: ${sub ?? "(none)"}. Run \`agenthaul help\`.`);
    }
  } finally {
    await p.machine.close();
  }
}

async function ios(config: AgenthaulConfig, ctx: Ctx, args: Parsed): Promise<number> {
  const iosConfig = need(config.ios, "ios config (ios: {...} in agenthaul.config.ts)");
  const [sub, ...restPositional] = args.positional;
  const runner = one(args, "runner");
  const ref = one(args, "ref");
  const machine = one(args, "machine");
  const workflow = one(args, "workflow");
  const out = one(args, "out");
  const timeoutRaw = one(args, "timeout");
  const timeoutMinutes = timeoutRaw !== undefined ? parsePositiveInt(timeoutRaw, "--timeout") : undefined;
  const sync = effectiveSync(config, args);

  switch (sub) {
    case "run": {
      const device = one(args, "device");
      const url = one(args, "url");
      const flow = one(args, "flow");
      const r = await iosRun(iosConfig, ctx, {
        ...(runner !== undefined ? { runner } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(device !== undefined ? { device } : {}),
        ...(machine !== undefined ? { machine } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(flow !== undefined ? { flow } : {}),
        ...(out !== undefined ? { out } : {}),
        ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
        ...(sync !== undefined ? { sync } : {}),
      });
      for (const s of r.screenshots) process.stdout.write(`${s}\n`);
      return r.ok ? 0 : 1;
    }
    case "check": {
      const r = await iosCheck(iosConfig, ctx, restPositional, {
        ...(runner !== undefined ? { runner } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(machine !== undefined ? { machine } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        ...(out !== undefined ? { out } : {}),
        ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
        ...(sync !== undefined ? { sync } : {}),
      });
      return r.ok ? 0 : 1;
    }
    case "exec": {
      const artifacts = args.flags.get("artifact");
      const r = await iosExec(iosConfig, ctx, {
        command: need(args.rest.length ? args.rest.join(" ") : undefined, "command after --"),
        ...(artifacts !== undefined ? { artifacts } : {}),
        ...(runner !== undefined ? { runner } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(machine !== undefined ? { machine } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        ...(out !== undefined ? { out } : {}),
        ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
        ...(sync !== undefined ? { sync } : {}),
      });
      for (const f of r.files) process.stdout.write(`${f}\n`);
      return r.ok ? 0 : 1;
    }
    case "init": {
      const r = iosInit(iosConfig, ctx, {
        ...(runner !== undefined ? { runner } : {}),
        force: one(args, "force") === "true",
      });
      for (const p of r.written) process.stdout.write(`${p}\n`);
      if (r.skipped.length) log(`Skipped existing file(s) (pass --force to overwrite): ${r.skipped.join(", ")}`);
      return 0;
    }
    default:
      throw new Error(`Unknown ios command: ${sub ?? "(none)"}. Run \`agenthaul help\`.`);
  }
}

async function cacheStatus(config: AgenthaulConfig, ctx: Ctx, args: Parsed): Promise<number> {
  const cacheConfig = resolveCacheConfig(need(config.cache, "cache config (cache: {...} in agenthaul.config.ts)"), ctx.env);
  const doProbe = one(args, "probe") === "true";
  const asJson = one(args, "json") === "true";
  const url = normalizeCacheUrl(cacheConfig.url);
  const team = cacheConfig.team?.trim() || "default";
  const signed = Boolean(cacheConfig.signatureKey?.trim());
  const allowAnonymous = Boolean(cacheConfig.allowAnonymous);
  const envEnabled = Object.keys(resolveCacheEnv(cacheConfig, { silent: true })).length > 0;

  log(`${doProbe ? "Probing" : "Checking"} remote cache ${url} (team ${team})...`);
  if (!cacheConfig.token?.trim() && !allowAnonymous) {
    log("Note: token is unset and allowAnonymous is false; `agenthaul check` and `run` will skip remote cache injection.");
  }

  const result = await probeCache(cacheConfig, { roundtrip: doProbe });
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ...result, signed, allowAnonymous, envEnabled }, null, 2)}\n`);
  } else {
    const lines = [
      `url        ${result.url}`,
      `team       ${result.team}`,
      `auth       ${result.authenticated ? "token" : allowAnonymous ? "anonymous" : "none (skipped in check/run)"}`,
      `signed     ${signed ? "yes" : "no"}`,
      `status     ${result.ok ? (result.status ?? "ok") : "FAILED"}${result.httpStatus !== undefined ? ` (HTTP ${result.httpStatus})` : ""} ${result.latencyMs}ms`,
    ];
    if (result.roundtrip) {
      const rt = result.roundtrip;
      const parts = [
        rt.putMs !== undefined ? `put ${rt.putMs}ms` : undefined,
        rt.headMs !== undefined ? `head ${rt.headMs}ms` : undefined,
        rt.getMs !== undefined ? `get ${rt.getMs}ms` : undefined,
        rt.deleted !== undefined ? `delete ${rt.deleted ? "ok" : "skipped"}` : undefined,
      ].filter((p): p is string => p !== undefined);
      lines.push(`roundtrip  ${rt.ok ? "ok" : "FAILED"}${parts.length ? ` (${parts.join(", ")})` : ""}`);
    }
    if (result.error) lines.push(`error      ${result.error}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return result.ok ? 0 : 1;
}

async function cacheDeploy(args: Parsed): Promise<number> {
  const loaded = await loadOptionalConfig(one(args, "config"));
  const envRoot = loaded?.root ?? process.cwd();
  const readEnv = (name: string) => localEnv(name, envRoot);

  const workerName = one(args, "name");
  const bucketName = one(args, "bucket");
  const teamFlags = args.flags.get("team");
  const configCache = loaded?.config.cache;
  const teams = teamFlags?.length ? teamFlags : configCache?.team ? [configCache.team] : undefined;
  const expireDaysRaw = one(args, "expire-days");
  const expireDays = expireDaysRaw !== undefined ? parsePositiveInt(expireDaysRaw, "--expire-days") : undefined;
  const tokenFlag = one(args, "token");
  const configToken = configCache && Object.hasOwn(configCache, "token") ? configCache.token : undefined;
  const token = tokenFlag ?? configToken ?? readEnv("TURBO_TOKEN");
  const readOnly = one(args, "read-only") === "true";
  const accountId = one(args, "account-id") ?? readEnv("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = readEnv("CLOUDFLARE_API_TOKEN");
  const doProbe = one(args, "no-probe") !== "true";
  const writeEnv = one(args, "write-env") === "true";
  const asJson = one(args, "json") === "true";

  const result = await deployCloudflareCache({
    ...(workerName !== undefined ? { workerName } : {}),
    ...(bucketName !== undefined ? { bucketName } : {}),
    ...(teams !== undefined ? { teams } : {}),
    ...(expireDays !== undefined ? { expireDays } : {}),
    ...(token !== undefined ? { token } : {}),
    readOnly,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(apiToken !== undefined ? { apiToken } : {}),
    ...(configCache?.url !== undefined ? { url: configCache.url } : {}),
    probe: doProbe,
  });

  let tokenFile: string | undefined;
  if (result.generatedToken && writeEnv) {
    tokenFile = writeTokenToEnvLocal(envRoot, result.generatedToken);
    log(`Saved generated TURBO_TOKEN to ${tokenFile}.`);
  } else if (result.generatedToken) {
    log("Generated a new TURBO_TOKEN secret for first-time deploy; save it to .env.local and CI secrets (use --write-env to write .env.local without printing).");
  }

  if (asJson) {
    const { generatedToken, ...rest } = result;
    const payload = {
      ...rest,
      ...(tokenFile !== undefined ? { tokenFile } : generatedToken !== undefined ? { generatedToken } : {}),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const tokenLine =
      result.tokenAction === "generated"
        ? tokenFile
          ? `generated (written to ${tokenFile})`
          : `generated (shown once — save to .env.local & CI secrets): ${result.generatedToken}`
        : result.tokenAction;
    const lines = [
      `url        ${result.url}`,
      `method     ${result.method}`,
      `worker     ${result.workerName}`,
      `bucket     ${result.bucketName} (${result.bucketCreated ? "created" : "existing"}, expire artifacts/ after ${result.expireDays}d)`,
      `teams      ${result.teams.length > 0 ? result.teams.join(", ") : "any"}`,
      `read-only  ${result.readOnly ? "yes" : "no"}`,
      `token      ${tokenLine}`,
    ];
    if (result.probe) {
      const p = result.probe;
      const rt = p.roundtrip;
      const rtParts = rt
        ? [
            rt.putMs !== undefined ? `put ${rt.putMs}ms` : undefined,
            rt.headMs !== undefined ? `head ${rt.headMs}ms` : undefined,
            rt.getMs !== undefined ? `get ${rt.getMs}ms` : undefined,
            rt.deleted !== undefined ? `delete ${rt.deleted ? "ok" : "skipped"}` : undefined,
          ].filter((x): x is string => x !== undefined)
        : [];
      lines.push(
        `probe      ${p.ok ? "ok" : "FAILED"} (status ${p.status ?? (p.ok ? "ok" : "error")}${rtParts.length ? `, ${rtParts.join(", ")}` : ""})`,
      );
    } else if (result.healthOk !== undefined) {
      lines.push(
        `health     ${result.healthOk ? "ok" : "FAILED"} (existing token preserved; set TURBO_TOKEN locally to verify auth)`,
      );
    }
    if (result.error) lines.push(`error      ${result.error}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return result.ok ? 0 : 1;
}

async function loadOptionalConfig(explicit?: string): Promise<{ config: AgenthaulConfig; root: string } | undefined> {
  if (explicit) return loadConfig(explicit);
  try {
    return await loadConfig();
  } catch (error) {
    const msg = errorMessage(error);
    if (/No agenthaul config found|not inside a git repository/.test(msg)) return undefined;
    throw error;
  }
}

function resolveConfiguredLedger(config: AgenthaulConfig | undefined, root: string | undefined): string | undefined {
  if (process.env.AGENTHAUL_RUN_SCOPE) return process.env.AGENTHAUL_USAGE_LEDGER;
  return root ? projectUsagePolicy(config?.usage, root).ledgerPath : undefined;
}

function isAutoReapEnabled(): boolean {
  const raw = process.env.AGENTHAUL_AUTO_REAP?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "none";
}

async function autoReapIfNeeded(config: AgenthaulConfig, root: string, ledgerPath?: string): Promise<void> {
  if (!isAutoReapEnabled()) return;
  const reapable = listReapableSessions(ledgerPath);
  if (reapable.length === 0) return;

  const neededProviders = new Set(reapable.map((session) => session.provider));
  const allSpecs = specsFromConfig(config);
  const matchingSpecs = allSpecs.filter((spec) => neededProviders.has(spec.provider.name));
  const protect = [
    ...allSpecs.filter(isPersistent),
    ...(config.workspace ? [config.workspace.machine] : []),
  ];
  const matchedNames = new Set(matchingSpecs.map((spec) => spec.provider.name));
  const hasMissingProvider = [...neededProviders].some((name) => !matchedNames.has(name));
  const extraProviders = hasMissingProvider && isReapDiscoveryEnabled()
    ? (await discoverKnownProviders({
        existingNames: matchedNames,
        env: (name) => localEnv(name, root),
        ...(ledgerPath !== undefined ? { ledgerPath } : {}),
      })).filter((provider) => neededProviders.has(provider.name))
    : [];
  if (matchingSpecs.length === 0 && extraProviders.length === 0) return;

  try {
    const result = await reapSpecs(matchingSpecs, {
      dryRun: false,
      all: false,
      ...(protect.length ? { protect } : {}),
      ...(extraProviders.length ? { extraProviders } : {}),
      ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    });
    const poolOpts = ledgerPath !== undefined ? { ledgerPath } : {};
    for (const m of result.deleted) removePooledPhone(m.id, poolOpts);
    for (const s of result.prunedSessions) removePooledPhone(s.machineId, poolOpts);
    if (result.deleted.length > 0) log(`Auto-reaped ${result.deleted.length} expired/failed machine(s).`);
    for (const err of result.errors) log(`Auto-reap warning (${err.provider}${err.id ? ` ${err.id}` : ""}): ${err.message}`);
  } catch (error) {
    log(`Auto-reap warning: ${errorMessage(error)}`);
  }
}

async function runReapCommand(args: Parsed): Promise<number> {
  const loaded = await loadOptionalConfig(one(args, "config"));
  const config = loaded?.config;
  const root = loaded?.root;
  const configuredLedger = resolveConfiguredLedger(config, root);
  const dryRun = one(args, "dry-run") === "true" || one(args, "list") === "true";
  const all = one(args, "all") === "true";
  const asJson = one(args, "json") === "true";

  return withUsageLedger(configuredLedger, async () => {
    const specs = config ? specsFromConfig(config) : [];
    const protect = [
      ...specs.filter(isPersistent),
      ...(config?.workspace ? [config.workspace.machine] : []),
    ];
    const extraProviders = isReapDiscoveryEnabled()
      ? await discoverKnownProviders({
          existingNames: new Set(specs.map((spec) => spec.provider.name)),
          env: (name) => localEnv(name, root ?? process.cwd()),
          ...(configuredLedger !== undefined ? { ledgerPath: configuredLedger } : {}),
        })
      : [];
    const result = await reapSpecs(specs, {
      dryRun,
      all,
      ...(protect.length ? { protect } : {}),
      ...(extraProviders.length ? { extraProviders } : {}),
      ...(configuredLedger !== undefined ? { ledgerPath: configuredLedger } : {}),
    });
    if (!dryRun) {
      const poolOpts = configuredLedger !== undefined ? { ledgerPath: configuredLedger } : {};
      for (const m of result.deleted) removePooledPhone(m.id, poolOpts);
      for (const s of result.prunedSessions) removePooledPhone(s.machineId, poolOpts);
    }
    for (const name of result.unsupported) log(`Skipping ${name}: provider does not support listing machines.`);
    for (const err of result.errors) log(`Reaper error (${err.provider}${err.id ? ` ${err.id}` : ""}): ${err.message}`);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (dryRun) {
      if (result.machines.length) process.stdout.write(`${formatReapTable(result.machines)}\n`);
      const eligible = result.machines.filter((m) => m.eligible).length;
      const expired = result.machines.filter((m) => m.expired).length;
      log(
        result.machines.length
          ? `Found ${result.machines.length} agenthaul machine(s) (${expired} expired, ${eligible} eligible to reap).`
          : "No agenthaul machines found.",
      );
      if (result.staleSessions.length) {
        log(`Found ${result.staleSessions.length} stale local session marker(s) (run \`agenthaul reap\` to prune).`);
      }
    } else {
      if (result.deleted.length) process.stdout.write(`${formatReapTable(result.deleted, { deleted: true })}\n`);
      log(
        result.deleted.length
          ? `Reaped ${result.deleted.length} machine(s).`
          : all
            ? "No agenthaul machines to reap."
            : "No expired agenthaul machines to reap.",
      );
      if (result.prunedSessions.length) {
        log(`Pruned ${result.prunedSessions.length} stale local session marker(s).`);
      }
    }
    return result.errors.length ? 1 : 0;
  });
}

async function runUsageCommand(args: Parsed): Promise<number> {
  const loaded = await loadOptionalConfig(one(args, "config"));
  const rawLedger = one(args, "ledger");
  const configLedger = loaded?.config.usage?.ledgerPath;
  const resolveConfigured = (value: string, base: string) =>
    value === "~" || value.startsWith("~/") ? value : resolve(base, value);
  const ledgerPath = rawLedger
    ? resolveConfigured(rawLedger, process.cwd())
    : configLedger && loaded
      ? resolveConfigured(configLedger, loaded.root)
      : undefined;
  const usageConfig: UsageConfig | undefined = loaded?.config.usage;
  const month = one(args, "month");
  const provider = one(args, "provider");
  const all = one(args, "all") === "true";
  const asJson = one(args, "json") === "true";

  const summary = summarizeUsage({
    ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    ...(month !== undefined ? { month } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(all ? { all: true } : {}),
    ...(usageConfig !== undefined ? { config: usageConfig } : {}),
  });

  if (summary.skippedLines > 0) {
    log(`Note: skipped ${summary.skippedLines} malformed line(s) in ${summary.ledgerPath}.`);
  }
  for (const warning of summary.warnings) {
    log(`Warning: ${warning}`);
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatUsageReport(summary)}\n`);
  }
  return 0;
}

async function runDoctorCommand(args: Parsed): Promise<number> {
  const configPath = one(args, "config");
  const asJson = one(args, "json") === "true";
  const report = await runDoctor({
    ...(configPath !== undefined ? { configPath } : {}),
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatDoctorReport(report)}\n`);
  }
  return report.ok ? 0 : 1;
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  const [command, ...positional] = args.positional;
  if (command === "version" || one(args, "version") === "true") {
    const pkg = parseJson(readFileSync(new URL("../package.json", import.meta.url), "utf8"), PackageJsonSchema, "package.json");
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (!command || command === "help" || one(args, "help") === "true") {
    process.stdout.write(`${HELP}\n`);
    return command || one(args, "help") === "true" ? 0 : 2;
  }
  if (command === "cache") {
    const [cacheSub, ...cacheRest] = positional;
    if (cacheSub === "deploy") {
      return cacheDeploy(args);
    }
    if (cacheSub === "init") {
      const targetDir = resolve(process.cwd(), cacheRest[0] ?? "turbo-cache");
      const workerName = one(args, "name");
      const bucketName = one(args, "bucket");
      const team = one(args, "team");
      const r = scaffoldCloudflareCache(targetDir, {
        ...(workerName !== undefined ? { workerName } : {}),
        ...(bucketName !== undefined ? { bucketName } : {}),
        ...(team !== undefined ? { team } : {}),
        force: one(args, "force") === "true",
      });
      for (const file of r.written) process.stdout.write(`${join(r.dir, file)}\n`);
      if (r.skipped.length) log(`Skipped existing file(s) (pass --force to overwrite): ${r.skipped.join(", ")}`);
      log(`Scaffolded Cloudflare Workers + R2 Turborepo Remote Cache in ${r.dir}. See ${join(r.dir, "README.md")} for deploy steps.`);
      return 0;
    }
    if (cacheSub !== "status") {
      throw new Error(`Unknown cache command: ${cacheSub ?? "(none)"}. Run \`agenthaul help\`.`);
    }
  }
  if (command === "mcp" && ["serve","install","status","uninstall"].includes(positional[0] ?? "")) {
    const { service, settings } = await import("./mcp/service.js");
    const action = positional[0] ?? "";
    if (positional.length !== 1) throw new Error("Unexpected service arguments.");
    if (action === "status" || action === "uninstall") {
      service(action);
      return 0;
    }
    const { serve, validateToken, daemonLedger } = await import("./mcp/http.js");
    if (action === "serve" && one(args, "service") === "true") {
      if (args.flags.size !== 1) throw new Error("Run agenthaul mcp serve --service without other flags.");
      await serve(JSON.parse(readFileSync(settings, "utf8")));
      return 0;
    }
    const port = one(args, "port") === "0" ? 0 : parsePositiveInt(one(args, "port") ?? "3100", "--port");
    if (port > 65535) throw new Error("Invalid --port. Expected 0 through 65535.");
    const file = one(args, "budgets");
    const maxRuns = one(args, "max-runs");
    const source = file === undefined ? "daemon options" : `--budgets file ${file}`;
    const policy = validateConfig({
      usage: {
        ...(file !== undefined && { budgets: parseJson(readFileSync(file, "utf8"), z.unknown(), source) }),
        ...(maxRuns !== undefined && { maxConcurrent: parsePositiveInt(maxRuns, "--max-runs") }),
        enforce: one(args, "budget-mode") ?? "hard",
      },
    }, source).usage;
    const options = {
      dashboard: one(args, "dashboard") === "true",
      port, global: one(args, "global") === "true", policy: policy ?? {},
      retentionDays: parsePositiveInt(one(args,"retention-days") ?? "30","--retention-days"),
      token: process.env.AGENTHAUL_MCP_TOKEN ?? "",
      projects: args.flags.get("project") ?? [],
      maxPhones: parsePositiveInt(one(args, "max-phones") ?? "1", "--max-phones"),
    };
    validateToken(options.token);
    if (action === "install") {
      daemonLedger();
      if (options.dashboard) await (await import("./mcp/dashboard.js")).loadDashboard();
      service(action, options);
    } else await serve(options);
    return 0;
  }
  if (command === "mcp" && one(args, "global") === "true") {
    if (args.flags.has("config") || args.flags.has("max-phones")) throw new Error("Use agenthaul mcp --global without --config or --max-phones.");
    const { serveWorkspace } = await import("./mcp/gateway.js");
    await serveWorkspace();
    return 0;
  }
  if (command === "mcp" && (positional[0] === "trust" || positional[0] === "untrust")) {
    if (positional.length !== 1) throw new Error("Run mcp trust or mcp untrust inside the target checkout.");
    setTrust(positional[0] === "trust");
    return 0;
  }
  if (command === "mcp" && positional[0] === "init") {
    const path = one(args, "path");
    const cmd = one(args, "command");
    const configFlag = one(args, "config");
    const r = initMcpConfig({
      ...(path !== undefined ? { path } : {}),
      ...(cmd !== undefined ? { command: cmd } : {}),
      ...(configFlag !== undefined ? { config: configFlag } : {}),
      force: one(args, "force") === "true",
    });
    if (path === "-") {
      process.stdout.write(r.snippet);
      return 0;
    }
    if (r.written && r.path) {
      process.stdout.write(`${r.path}\n`);
      log(`Configured agenthaul MCP server in ${r.path}.`);
    } else if (r.skipped && r.path) {
      log(`Skipped ${r.path} (agenthaul entry already exists; pass --force to overwrite).`);
      process.stdout.write(r.snippet);
    }
    return 0;
  }
  if (command === "usage") {
    return runUsageCommand(args);
  }
  if (command === "doctor") {
    return runDoctorCommand(args);
  }
  if (command === "reap") {
    return runReapCommand(args);
  }
  if (command === "init") {
    const providerOpt = one(args, "provider");
    const presetOpt = one(args, "preset");
    const sectionOpt = one(args, "section");
    const modeOpt = one(args, "mode");
    const formatOpt = one(args, "format");
    const configOpt = one(args, "config");
    const envFileOpt = one(args, "env-file");
    const machineOpt = one(args, "machine");
    const templateOpt = one(args, "template");
    const repoOpt = one(args, "repo");
    const machineTypeOpt = one(args, "machine-type");
    const imageOpt = one(args, "image");
    const gpuOpt = one(args, "gpu");
    const hostOpt = one(args, "host");
    const userOpt = one(args, "user");
    const portRaw = one(args, "port");
    const portOpt = portRaw !== undefined ? parsePositiveInt(portRaw, "--port") : undefined;
    if (portOpt !== undefined && portOpt > 65535) {
      throw new Error(`Invalid --port: "${portRaw}" (expected 1..65535).`);
    }
    const identityFileOpt = one(args, "identity-file");
    const snapshotOpt = one(args, "snapshot");
    const setupOpt = one(args, "setup");
    const stepsOpt = parseKeyValueArgs(args.flags.get("step"));
    const nonInteractive = one(args, "non-interactive") === "true";
    const yes = one(args, "yes") === "true";
    const force = one(args, "force") === "true";
    const writeEnv = one(args, "write-env") === "true" && one(args, "no-write-env") !== "true";
    const runFlag = one(args, "no-run") === "true" ? false : one(args, "run") === "true" ? true : undefined;
    const noGitignore = one(args, "no-gitignore") === "true";
    const asJson = one(args, "json") === "true";

    const result = await withCliSignal((signal) =>
      runInit({
        ...(providerOpt !== undefined ? { provider: providerOpt } : {}),
        ...(presetOpt !== undefined ? { preset: presetOpt } : {}),
        ...(sectionOpt !== undefined ? { section: sectionOpt } : {}),
        ...(modeOpt !== undefined ? { mode: modeOpt } : {}),
        ...(formatOpt !== undefined ? { format: formatOpt } : {}),
        ...(configOpt !== undefined ? { configPath: configOpt } : {}),
        ...(envFileOpt !== undefined ? { envFile: envFileOpt } : {}),
        ...(machineOpt !== undefined ? { machine: machineOpt } : {}),
        ...(templateOpt !== undefined ? { template: templateOpt } : {}),
        ...(repoOpt !== undefined ? { repo: repoOpt } : {}),
        ...(machineTypeOpt !== undefined ? { machineType: machineTypeOpt } : {}),
        ...(imageOpt !== undefined ? { image: imageOpt } : {}),
        ...(gpuOpt !== undefined ? { gpu: gpuOpt } : {}),
        ...(hostOpt !== undefined ? { host: hostOpt } : {}),
        ...(userOpt !== undefined ? { user: userOpt } : {}),
        ...(portOpt !== undefined ? { port: portOpt } : {}),
        ...(identityFileOpt !== undefined ? { identityFile: identityFileOpt } : {}),
        ...(snapshotOpt !== undefined ? { snapshot: snapshotOpt } : {}),
        ...(setupOpt !== undefined ? { setup: setupOpt } : {}),
        ...(stepsOpt !== undefined ? { steps: stepsOpt } : {}),
        nonInteractive,
        yes,
        force,
        writeEnv,
        ...(runFlag !== undefined ? { run: runFlag } : {}),
        noGitignore,
        signal,
      }),
    );

    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${result.configPath}\n`);
      for (const wf of result.workflowFiles) process.stdout.write(`${wf}\n`);
      log(`Config ${result.status}: ${result.configPath}`);
      if (result.firstRun.status === "ok") log(`First run: ${result.firstRun.summary}`);
      else if (result.firstRun.status === "failed") log(`First run failed: ${result.firstRun.error ?? result.firstRun.summary}`);
      else log(result.firstRun.summary);
      if (result.nextCommands.length > 0) {
        log("Next steps:");
        for (const cmd of result.nextCommands) log(`  ${cmd}`);
      }
    }
    return result.firstRun.status === "failed" ? 1 : 0;
  }
  const expectedHash = command === "mcp" ? process.env.AGENTHAUL_TRUSTED_CONFIG_HASH : undefined;
  const { config, root } = await loadConfig(
    one(args, "config"),
    process.cwd(),
    expectedHash !== undefined ? { expectedHash } : undefined,
  );
  const ctx = makeCtx(root);
  const sub: Parsed = { ...args, positional };
  const configuredLedger = resolveConfiguredLedger(config, root);

  return withUsagePolicy({
    ...(!process.env.AGENTHAUL_RUN_SCOPE && config.usage),
    ...(configuredLedger ? { ledgerPath: configuredLedger } : {}),
  }, async () => {
  switch (command) {
    case "cache":
      return cacheStatus(config, ctx, sub);
    case "check": {
      await autoReapIfNeeded(config, root, configuredLedger);
      const sync = effectiveSync(config, sub);
      const r = await withCliSignal((signal) =>
        runCheck(need(config.check, "check config"), ctx, positional, {
          ...(sync !== undefined ? { sync } : {}),
          ...(config.cache !== undefined ? { cache: config.cache } : {}),
          signal,
        }),
      );
      return r.ok ? 0 : 1;
    }
    case "run": {
      await autoReapIfNeeded(config, root, configuredLedger);
      const spec = config.run?.machine ?? need(config.check, "run or check config").machine;
      const env: Record<string, string> = {};
      for (const name of config.run?.forwardEnv ?? []) {
        const v = ctx.env(name);
        if (v !== undefined) env[name] = v;
      }
      const timeoutRaw = one(args, "timeout");
      const out = one(args, "out");
      const artifacts = args.flags.get("artifact");
      const sync = effectiveSync(config, sub);
      return withCliSignal((signal) =>
        runRemote(spec, ctx, {
          command: need(args.rest.length ? args.rest.join(" ") : undefined, "command after --"),
          ...(artifacts !== undefined ? { artifacts } : {}),
          ...(out !== undefined ? { out } : {}),
          timeoutMinutes: timeoutRaw !== undefined ? parsePositiveInt(timeoutRaw, "--timeout") : (config.run?.timeoutMinutes ?? 30),
          env,
          ...(sync !== undefined ? { sync } : {}),
          ...(config.cache !== undefined ? { cache: config.cache } : {}),
          signal,
        }),
      );
    }
    case "workspace": {
      const action = workspaceActions.find(value => value === positional[0]);
      if (!action || positional.length !== 1) throw new Error(`Usage: agenthaul workspace <${workspaceActions.join("|")}>`);
      const spec = need(config.workspace, "workspace config");
      const info = await withCliSignal(signal => workspace(spec, action, signal, log));
      process.stdout.write(JSON.stringify(info) + "\n");
      return 0;
    }
    case "probe": {
      const job = need(positional[0], "job (check, run or phone)");
      const baseSpec = need(
        job === "phone" ? config.phone?.machine : job === "run" ? (config.run?.machine ?? config.check?.machine) : config.check?.machine,
        `${job} machine in the config`,
      );
      const probeSpec = normalizeMachineSpecs(baseSpec).map((s) =>
        isPersistent(s) ? s : { ...s, lifetimeMinutes: s.lifetimeMinutes ?? DEFAULT_PROBE_LIFETIME_MINUTES },
      );
      const requirements = args.flags.get("require") ?? [];
      const machine = await acquire(probeSpec, "probe");
      let exitCode = 0;
      let destroyError: Error | undefined;
      try {
        const caps = await probe(machine);
        const check = requirements.length > 0 ? checkProbeRequirements(caps, requirements) : undefined;
        process.stdout.write(
          `${JSON.stringify(
            {
              provider: machine.provider.name,
              id: machine.id,
              ...caps,
              ...(check ? { requirements: check } : {}),
            },
            null,
            2,
          )}\n`,
        );
        if (check && !check.ok) {
          for (const m of check.missing) {
            process.stderr.write(`probe: missing required capability "${m.requirement}": ${m.reason}\n`);
          }
          exitCode = 1;
        }
      } finally {
        if (machine.owned) {
          const cleanup = await destroyEphemeral(machine, "probe");
          if (!cleanup.ok) {
            destroyError = cleanup.error instanceof Error ? cleanup.error : new Error(String(cleanup.error));
          }
        } else {
          await machine.close();
        }
      }
      if (destroyError) throw destroyError;
      return exitCode;
    }
    case "phone": {
      const phoneSub = positional[0];
      const shouldAutoReap =
        phoneSub === "up" ||
        (phoneSub === "verify" && !one(sub, "phone")) ||
        phoneSub === "shard" ||
        phoneSub === "image" ||
        (phoneSub === "snapshot" && positional[1] === "restore");
      if (shouldAutoReap) await autoReapIfNeeded(config, root, configuredLedger);
      return phone(config, ctx, sub);
    }
    case "ios":
      return ios(config, ctx, sub);
    case "mcp": {
      if (positional.length > 0) {
        throw new Error(`Unknown mcp command: ${positional[0]}. Run \`agenthaul help\`.`);
      }
      const { createMcpServer } = await import("./mcp/server.js");
      const limit = one(args, "max-phones");
      const server = createMcpServer(config, ctx, limit === undefined ? {} : { maxPhones: parsePositiveInt(limit, "--max-phones") });
      await server.start();
      return 0;
    }
    case "tool": {
      const name = need(positional[0], "tool name");
      const tool = config.tools?.[name];
      if (!tool) {
        const names = Object.keys(config.tools ?? {});
        throw new Error(
          names.length
            ? `Unknown tool "${name}" (configured: ${names.join(", ")}).`
            : `Unknown tool "${name}" (no custom tools configured in agenthaul.config.*).`,
        );
      }
      const rawJson = one(args, "json");
      let rawInput: unknown = {};
      if (rawJson !== undefined) {
        try {
          rawInput = JSON.parse(rawJson);
        } catch (error) {
          throw new Error(`Invalid --json input: ${errorMessage(error)}`, { cause: error });
        }
      }
      const result = await runCustomTool(tool, rawInput, ctx, name);
      if (typeof result === "string") {
        process.stdout.write(result.endsWith("\n") ? result : `${result}\n`);
      } else if (result !== undefined) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      }
      return 0;
    }
    case "publish": {
      const pr = one(args, "pr");
      const prNumber = pr !== undefined ? parsePositiveInt(pr, "--pr") : undefined;
      const markdownFile = one(args, "markdown-file");
      const explicitTitle = one(args, "title");
      const update = one(args, "update") === "true";
      const marker = one(args, "marker");
      if (marker !== undefined && !marker.trim()) {
        throw new Error("--marker must not be empty.");
      }
      const sinkName = one(args, "sink") ?? "default";
      const sync = effectivePublishSync(config, sub);
      const sink = config.sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(root, "agenthaul-published") }) : undefined);
      if (markdownFile !== undefined) {
        if (prNumber === undefined || positional.length) throw new Error("--markdown-file requires --pr and no files to upload.");
        if (!sink) throw new Error(`No sink named ${sinkName} in the config.`);
        const resolvedMd = resolve(markdownFile);
        let realMd: string | undefined;
        try {
          realMd = realpathSync(resolvedMd);
        } catch {
          // Let readFileSync report missing/unreadable files normally.
        }
        if (isExcludedSecretPath(resolvedMd, sync?.allow) || (realMd !== undefined && isExcludedSecretPath(realMd, sync?.allow))) {
          throw new Error(`Refusing to publish excluded secret file: ${markdownFile}`);
        }
        const body = readFileSync(markdownFile, "utf8");
        if (!body.trim()) throw new Error("The Markdown comment is empty.");
        assertNoSecretsInText(markdownFile, body, sync);
        const type = /\.html?$/i.test(markdownFile) ? "embedded_html" : "generic";
        const result = await publishPrReport(sink, {
          pr: prNumber,
          body,
          ...(explicitTitle !== undefined ? { title: explicitTitle } : {}),
          ...(update ? { update: true } : {}),
          ...(marker !== undefined ? { marker } : {}),
          type,
        });
        log(result.kind === "artifact" ? `Published PR artifact: ${result.url}` : `Commented: ${result.url}`);
        return 0;
      }
      if (!sink) throw new Error(`No sink named ${sinkName} in the config.`);
      const items = need(positional.length ? positional : undefined, "files to publish").map(parseArtifactArg);
      const prefix = one(args, "prefix") ?? (prNumber !== undefined ? `pr-${prNumber}` : "uploads");
      const published = await upload(
        sink,
        items,
        prefix,
        prNumber !== undefined ? { pr: prNumber } : undefined,
        sync !== undefined ? { sync } : undefined,
      );
      for (const p of published) process.stdout.write(`${p.url}\n`);
      if (one(args, "upload-only") === "true") return 0;
      const table = markdownTable(published, explicitTitle ?? "Screenshots");
      if (prNumber !== undefined) {
        const result = await publishPrReport(sink, {
          pr: prNumber,
          body: table,
          ...(explicitTitle !== undefined ? { title: explicitTitle } : {}),
          ...(update ? { update: true } : {}),
          ...(marker !== undefined ? { marker } : {}),
        });
        log(result.kind === "artifact" ? `Published PR artifact: ${result.url}` : `Commented: ${result.url}`);
      }
      if (jobSummary(table)) log("Added to the GitHub job summary.");
      return 0;
    }
    case "evidence": {
      const pr = one(args, "pr");
      const prNumber = pr !== undefined ? parsePositiveInt(pr, "--pr") : undefined;
      const captures = args.flags.get("capture") ?? [];
      const baseRef = one(args, "base");
      const headRef = one(args, "head");
      const sink = one(args, "sink");
      const title = one(args, "title");
      const marker = one(args, "marker");
      if (marker !== undefined && !marker.trim()) {
        throw new Error("--marker must not be empty.");
      }
      const prefix = one(args, "prefix");
      const device = one(args, "device");
      const viewport = one(args, "viewport");
      const notChecked = args.flags.get("not-checked") ?? [];
      const manifestOut = one(args, "manifest-out");
      const uploadOnly = one(args, "upload-only") === "true";
      const asJson = one(args, "json") === "true";
      const sync = effectivePublishSync(config, sub);
      const result = await withCliSignal((signal) =>
        runEvidence(config, ctx, {
          ...(captures.length ? { captures } : {}),
          ...(prNumber !== undefined ? { pr: prNumber } : {}),
          ...(baseRef !== undefined ? { baseRef } : {}),
          ...(headRef !== undefined ? { headRef } : {}),
          ...(sink !== undefined ? { sink } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(marker !== undefined ? { marker } : {}),
          ...(prefix !== undefined ? { prefix } : {}),
          ...(device !== undefined ? { device } : {}),
          ...(viewport !== undefined ? { viewport } : {}),
          ...(notChecked.length ? { notChecked } : {}),
          ...(manifestOut !== undefined ? { manifestOut } : {}),
          ...(sync !== undefined ? { sync } : {}),
          ...(uploadOnly ? { uploadOnly: true } : {}),
          signal,
        }),
      );
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.prCommentUrl) {
        process.stdout.write(`${result.prCommentUrl}\n`);
      } else if (result.prArtifactUrl) {
        process.stdout.write(`${result.prArtifactUrl}\n`);
      } else {
        for (const cap of result.captures) {
          for (const pair of cap.pairs) {
            if (pair.baseUrl) process.stdout.write(`${pair.baseUrl}\n`);
            if (pair.headUrl) process.stdout.write(`${pair.headUrl}\n`);
          }
        }
      }
      return 0;
    }
    default:
      throw new Error(`Unknown command: ${command}. Run \`agenthaul help\`.`);
  }
  });
}

// Run when executed directly (bin or `bun src/cli.ts`), not when imported by tests.
const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
if (invoked.endsWith("cli.js") || invoked.endsWith("cli.ts") || invoked.endsWith("agenthaul")) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      log(`agenthaul: ${errorMessage(error)}`);
      process.exit(1);
    },
  );
}

