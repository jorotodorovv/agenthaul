#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgenthaulConfig, Ctx } from "./config.js";
import type { CacheProbeRoundtrip } from "./core/cache.js";
import { isEnvDisabled, localEnv, resolveWithHome } from "./core/env.js";
import { errorMessage } from "./core/json.js";
import { log, packageVersion } from "./core/log.js";
import type { ReapResult } from "./core/reaper.js";
import type { SyncOptions } from "./core/sync.js";

const WORKSPACE_ACTIONS = ["status", "up", "suspend", "watch"] as const;

const HELP = `agenthaul - haul heavy dev work off your laptop

Usage: agenthaul [--config <file>] <command> [args]
       agenthaul --help | -h | --version | -v

  init [--provider <name>] [--preset <preset>] [--mode <keep|extend|overwrite>] [--non-interactive] [--no-run] [--json]
                                   interactive (or flag-driven) setup from zero to first successful run
  doctor [--json]                  run diagnostic checks (config, credentials, reachability, capabilities, ledger, MCP)
  check [--skip-secret-scan] [--json] [step...]
                                   run the configured checks on the check machine (--json for structured output)
  run [--skip-secret-scan] [--artifact <glob>]... [--out <dir>] [--timeout <min>] -- <command...>
                                   run any command in your working tree on a remote machine
  controller init [dir]            scaffold the Cloudflare workspace controller
  controller <status|up|hold|cancel> <name>
  controller schedule <name> <ISO-time>
  controller report <name> <busy|idle|unknown>
  workspace <status|up|suspend|watch>  manage a persistent workspace (watch requires idleCheck)
  probe <check|run|phone> [--require <cap>]...
                                   print what the job's machine offers (KVM, GPU, CPUs, memory, tools); exits 1 if a --require check fails
  reap [--dry-run|--list] [--all] [--json]
                                   list or delete agenthaul-labelled machines past their lifetime
  usage [--month YYYY-MM] [--all] [--provider <name>] [--ledger <path>] [--json]
                                   summarize monthly machine-minutes and phone-hours against free-tier budgets

  phone up [--snapshot <name[@version]>] [--no-prepare] [--arg key=value]...
                                   boot a cloud phone (running phone.prepare unless --no-prepare); prints its id
  phone verify [flow] [--snapshot <name[@version]>] [--pr <n>] [--sink <name>] [--title <text>] [--prefix <path>] [--fail-on <text>]... [--logcat-filter <spec>] [--out <dir>] [--no-prepare] [--keep-on-failure] [--reuse-phone] [--phone <id>] [--reuse-scope <scope>] [--keep-phone] [--arg key=value]...
                                   atomic flow: boot (or opt-in reuse), prepare, Maestro, logcat, publish, and cleanup
  phone shard [flow|dir] [--matrix] [--flows <a,b,...>] [--concurrency <n>] [--snapshot <name[@version]>] [--leg-timeout <sec>] [--pr <n>] [--sink <name>] [--title <text>] [--prefix <path>] [--fail-on <text>]... [--logcat-filter <spec>] [--out <dir>] [--no-prepare] [--arg key=value]... [--json]
                                   shard flows across cloud phones, optionally across phone.matrix profiles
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
  phone install <id> <file.apk>    upload and install an APK onto the phone
  phone open <id> <url|package> [--app <pkg>] [--browser]
                                   open a URL (in --app, Expo Go, or --browser) or launch a package[/activity]
  phone ui <id>                    on-screen labels with tap points ("x y label")
  phone tap <id> <label> [n] [--retries <n>] [--retry-delay-ms <ms>]
                                   tap the nth element with that exact label
  phone type <id> <text>           type into the focused field
  phone type-env <id> <VAR>        type a variable listed in phone.typeEnvAllowlist
  phone shot <id> <file.png>       save a screenshot here
  phone maestro <id> [flow|dir] [artifacts-dir]
                                   run Maestro flows and copy screenshots and reports back
  phone logcat <id> [--filter <spec>] [--fail-on <text>]...
                                   print logcat (default ReactNativeJS:V, --filter "" for all); exit 1 on --fail-on match
  phone adb <id> <args...>         run adb on the phone
  phone expo-go <id>               install the Expo Go that matches the app's Expo SDK
  phone down <id>                  delete the phone
  phone image [--full]             (re)build the phone image (Freestyle snapshot)

  ios run [--runner <name>] [--ref <branch>] [--machine <label>] [--workflow <id>] [--skip-secret-scan] [--device <name>] [--url <url>] [--command <cmd>] [--flow <path>] [--out <dir>] [--timeout <min>]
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
  mcp connect [--fallback-stdio]   bridge stdio to the local HTTP daemon (~/.agenthaul/service.json) with worktree routing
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

const phoneFlow = ["snapshot", "arg", "pr", "sink", "title", "prefix", "fail-on", "logcat-filter", "out"];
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
  check: { booleans: ["skip-secret-scan", "json"] },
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
  "phone shard": { values: [...phoneFlow, "flows", "concurrency", "leg-timeout"], booleans: ["no-prepare", "json", "matrix"] },
  "phone pool list": { values: ["scope"], booleans: ["json"] },
  "phone pool clear": { values: ["scope"], booleans: ["all", "json"] },
  "phone snapshot create": { values: ["app", "description", "retention"], booleans: ["no-validate", "json"] },
  "phone snapshot list": { booleans: ["no-quarantined", "json"] },
  "phone snapshot restore": { values: ["arg"], booleans: ["prepare"] },
  "phone snapshot delete": { booleans: ["json"] },
  "phone image": { booleans: ["full"] },
  "phone open": { values: ["app"], booleans: ["browser"] },
  "phone tap": { values: ["retries", "retry-delay-ms"] },
  "phone logcat": { values: ["fail-on", "filter"] },

  "ios run": { values: [...iosJob, "device", "url", "flow", "command"], booleans: ["skip-secret-scan"] },
  "ios check": { values: iosJob, booleans: ["skip-secret-scan"] },
  "ios exec": { values: [...iosJob, "artifact"], booleans: ["skip-secret-scan"] },
  "ios init": { values: ["runner"], booleans: ["force"] },
  controller: { config: false },
  "cache deploy": {
    values: [...cacheNames, "expire-days", "token", "account-id"],
    booleans: ["read-only", "write-env", "no-probe", "json"],
  },
  "cache init": { values: cacheNames, booleans: ["force"] },
  "cache status": { booleans: ["probe", "json"] },

  mcp: { values: ["max-phones"], booleans: ["global"] },
  "mcp connect": { booleans: ["fallback-stdio"], config: false },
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
const hasFlag = (p: Parsed, name: string): boolean => one(p, name) === "true";
const optFlag = (p: Parsed, name: string): true | undefined => (hasFlag(p, name) ? true : undefined);
const optInt = (p: Parsed, name: string): number | undefined => {
  const raw = one(p, name);
  return raw !== undefined ? parsePositiveInt(raw, `--${name}`) : undefined;
};

type Defined<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> } & {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
};

const writeJson = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

function defined<T extends Record<string, unknown>>(obj: T): Defined<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Defined<T>;
}

export function parsePositiveInt(raw: string, what: string): number {
  const trimmed = raw.trim();
  const n = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid ${what}: "${raw}" (expected a positive integer).`);
  }
  return n;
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
  const phoneMod = await import("./phone/index.js");
  const [sub, id, ...more] = args.positional;
  const phonePublishOpts = () => ({
    snapshot: one(args, "snapshot"),
    pr: optInt(args, "pr"),
    sink: one(args, "sink"),
    title: one(args, "title"),
    prefix: one(args, "prefix"),
    failOn: args.flags.get("fail-on"),
    logcatFilter: one(args, "logcat-filter"),
    out: one(args, "out"),
    skipPrepare: optFlag(args, "no-prepare"),
    args: parseKeyValueArgs(args.flags.get("arg")),
  });
  if (sub === "up") {
    const p = await phoneMod.phoneUp(phoneConfig, ctx, defined({
      skipPrepare: optFlag(args, "no-prepare"),
      snapshot: one(args, "snapshot"),
      args: parseKeyValueArgs(args.flags.get("arg")),
    }));
    await p.machine.close();
    process.stdout.write(`${p.machine.id}\n`);
    return 0;
  }
  if (sub === "verify") {
    const r = await withCliSignal((signal) =>
      phoneMod.phoneVerify(config, ctx, defined({
        flow: id,
        ...phonePublishOpts(),
        keepOnFailure: optFlag(args, "keep-on-failure"),
        reusePhone: optFlag(args, "reuse-phone"),
        phoneId: one(args, "phone"),
        reuseScope: one(args, "reuse-scope"),
        keepPhone: optFlag(args, "keep-phone"),
        signal,
      })),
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
    const rawFlows = args.flags.get("flows");
    const flows = rawFlows?.flatMap((entry) => entry.split(",").map((s) => s.trim()).filter(Boolean));
    if (rawFlows !== undefined && flows?.length === 0) {
      throw new Error("Invalid --flows: no flow names given.");
    }
    const legTimeout = optInt(args, "leg-timeout");
    const r = await withCliSignal((signal) =>
      phoneMod.phoneShard(config, ctx, defined({
        flow: id,
        flows,
        matrix: optFlag(args, "matrix"),
        concurrency: optInt(args, "concurrency"),
        legTimeoutMs: legTimeout !== undefined ? legTimeout * 1000 : undefined,
        ...phonePublishOpts(),
        signal,
      })),
    );
    if (hasFlag(args, "json")) {
      writeJson({
        ...r,
        legs: r.legs.map(({ shots, ...leg }) => ({
          ...leg,
          shots: shots.map(({ path, caption }) => ({ path, caption })),
        })),
      });
    } else {
      process.stdout.write(r.reportMarkdown);
    }
    return r.ok ? 0 : 1;
  }
  if (sub === "pool") {
    const action = id ?? "list";
    const scope = one(args, "scope");
    const asJson = hasFlag(args, "json");
    if (action === "list") {
      const items = phoneMod.listPooledPhones(defined({
        projectKey: phoneMod.projectIsolationKey(ctx.root),
        provider: phoneConfig.machine.provider.name,
        scope,
      }));
      if (asJson) {
        writeJson({ phones: items });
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
      const res = await phoneMod.clearPooledPhones(phoneConfig, ctx, defined({ scope, force: hasFlag(args, "all") }));
      if (asJson) {
        writeJson(res);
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
    const asJson = hasFlag(args, "json");
    if (action === "create") {
      const targetPhoneId = need(more[0], "phone id (usage: phone snapshot create <phone-id> <name>)");
      const snapName = need(more[1], "snapshot name (usage: phone snapshot create <phone-id> <name>)");
      const result = await withCliSignal((signal) =>
        phoneMod.createNamedSnapshot(phoneConfig, ctx, targetPhoneId, snapName, defined({
          appPackage: one(args, "app"),
          description: one(args, "description"),
          retention: optInt(args, "retention"),
          validate: hasFlag(args, "no-validate") ? false : undefined,
          signal,
        })),
      );
      if (asJson) writeJson(result);
      else process.stdout.write(`${result.snapshot.name}@${result.snapshot.version}\n`);
      return 0;
    }
    if (action === "list") {
      const snapName = more[0];
      const snapshots = phoneMod.listNamedSnapshots(phoneConfig, ctx, defined({
        name: snapName,
        includeQuarantined: !hasFlag(args, "no-quarantined"),
      }));
      if (asJson) {
        writeJson({ snapshots });
      } else if (!snapshots.length) {
        log(snapName ? `No snapshots found for "${snapName}".` : "No named snapshots found for this project.");
      } else {
        for (const s of snapshots) {
          const parts = [
            `${s.name}@${s.version}`,
            s.healthStatus,
            `size=${phoneMod.formatSnapshotSize(s.sizeBytes)}`,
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
      const { phone: restored } = await withCliSignal((signal) =>
        phoneMod.restoreNamedSnapshot(phoneConfig, ctx, ref, defined({
          skipPrepare: !hasFlag(args, "prepare"),
          args: parseKeyValueArgs(args.flags.get("arg")),
          signal,
        })),
      );
      await restored.machine.close();
      process.stdout.write(`${restored.machine.id}\n`);
      return 0;
    }
    if (action === "delete") {
      const ref = need(more[0], "snapshot name (usage: phone snapshot delete <name[@version]>)");
      const result = await phoneMod.deleteNamedSnapshot(phoneConfig, ctx, ref);
      if (asJson) {
        writeJson(result);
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
    await phoneMod.ensureImage(phoneConfig, ctx, { full: hasFlag(args, "full") });
    return 0;
  }
  const p = await phoneMod.phoneAt(phoneConfig, ctx, need(id, "phone id"));
  try {
    switch (sub) {
      case "down": {
        await p.machine.destroy();
        phoneMod.removePooledPhone(p.machine.id);
        return 0;
      }
      case "install":
        await p.install(need(more[0], "apk path"));
        return 0;
      case "open":
        await p.open(need(more[0], "url or package"), one(args, "browser") === "true" ? "" : one(args, "app"));
        return 0;
      case "ui":
        process.stdout.write(`${await p.ui()}\n`);
        return 0;
      case "tap": {
        const nth = more[1] !== undefined ? parsePositiveInt(more[1], "tap match index") : 1;
        await p.tap(need(more[0], "label"), nth, defined({
          retries: optInt(args, "retries"),
          delayMs: optInt(args, "retry-delay-ms"),
        }));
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
        const r = await p.readLogs(args.flags.get("fail-on") ?? [], one(args, "filter"));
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
  const { iosCheck, iosExec, iosInit, iosRun } = await import("./presets/ios.js");
  const iosConfig = need(config.ios, "ios config (ios: {...} in agenthaul.config.ts)");
  const [sub, ...restPositional] = args.positional;
  const common = {
    runner: one(args, "runner"),
    ref: one(args, "ref"),
    machine: one(args, "machine"),
    workflow: one(args, "workflow"),
    out: one(args, "out"),
    timeoutMinutes: optInt(args, "timeout"),
    sync: effectiveSync(config, args),
  };

  switch (sub) {
    case "run": {
      const r = await iosRun(iosConfig, ctx, defined({
        ...common,
        device: one(args, "device"),
        url: one(args, "url"),
        command: one(args, "command"),
        flow: one(args, "flow"),
      }));
      for (const s of r.screenshots) process.stdout.write(`${s}\n`);
      return r.ok ? 0 : 1;
    }
    case "check": {
      const r = await iosCheck(iosConfig, ctx, restPositional, defined(common));
      return r.ok ? 0 : 1;
    }
    case "exec": {
      const r = await iosExec(iosConfig, ctx, defined({
        command: need(args.rest.length ? args.rest.join(" ") : undefined, "command after --"),
        artifacts: args.flags.get("artifact"),
        ...common,
      }));
      for (const f of r.files) process.stdout.write(`${f}\n`);
      return r.ok ? 0 : 1;
    }
    case "init": {
      const r = iosInit(iosConfig, ctx, defined({ runner: common.runner, force: hasFlag(args, "force") }));
      for (const p of r.written) process.stdout.write(`${p}\n`);
      if (r.skipped.length) log(`Skipped existing file(s) (pass --force to overwrite): ${r.skipped.join(", ")}`);
      return 0;
    }
    default:
      throw new Error(`Unknown ios command: ${sub ?? "(none)"}. Run \`agenthaul help\`.`);
  }
}

function formatRoundtripParts(rt: CacheProbeRoundtrip): string[] {
  return [
    rt.putMs !== undefined ? `put ${rt.putMs}ms` : undefined,
    rt.headMs !== undefined ? `head ${rt.headMs}ms` : undefined,
    rt.getMs !== undefined ? `get ${rt.getMs}ms` : undefined,
    rt.deleted !== undefined ? `delete ${rt.deleted ? "ok" : "skipped"}` : undefined,
  ].filter((p): p is string => p !== undefined);
}

async function cacheStatus(config: AgenthaulConfig, ctx: Ctx, args: Parsed): Promise<number> {
  const { normalizeCacheUrl, probeCache, resolveCacheConfig, resolveCacheEnv } = await import("./core/cache.js");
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
    writeJson({ ...result, signed, allowAnonymous, envEnabled });
  } else {
    const lines = [
      `url        ${result.url}`,
      `team       ${result.team}`,
      `auth       ${result.authenticated ? "token" : allowAnonymous ? "anonymous" : "none (skipped in check/run)"}`,
      `signed     ${signed ? "yes" : "no"}`,
      `status     ${result.ok ? (result.status ?? "ok") : "FAILED"}${result.httpStatus !== undefined ? ` (HTTP ${result.httpStatus})` : ""} ${result.latencyMs}ms`,
    ];
    if (result.roundtrip) {
      const parts = formatRoundtripParts(result.roundtrip);
      lines.push(`roundtrip  ${result.roundtrip.ok ? "ok" : "FAILED"}${parts.length ? ` (${parts.join(", ")})` : ""}`);
    }
    if (result.error) lines.push(`error      ${result.error}`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return result.ok ? 0 : 1;
}

async function cacheDeploy(args: Parsed): Promise<number> {
  const { deployCloudflareCache, writeTokenToEnvLocal } = await import("./core/cache-deploy.js");
  const loaded = await loadOptionalConfig(one(args, "config"));
  const envRoot = loaded?.root ?? process.cwd();
  const readEnv = (name: string) => localEnv(name, envRoot);

  const teamFlags = args.flags.get("team");
  const configCache = loaded?.config.cache;
  const teams = teamFlags?.length ? teamFlags : configCache?.team ? [configCache.team] : undefined;
  const configToken = configCache && Object.hasOwn(configCache, "token") ? configCache.token : undefined;
  const writeEnv = hasFlag(args, "write-env");
  const asJson = hasFlag(args, "json");

  const result = await deployCloudflareCache(defined({
    workerName: one(args, "name"),
    bucketName: one(args, "bucket"),
    teams,
    expireDays: optInt(args, "expire-days"),
    token: one(args, "token") ?? configToken ?? readEnv("TURBO_TOKEN"),
    readOnly: hasFlag(args, "read-only"),
    accountId: one(args, "account-id") ?? readEnv("CLOUDFLARE_ACCOUNT_ID"),
    apiToken: readEnv("CLOUDFLARE_API_TOKEN"),
    url: configCache?.url,
    probe: !hasFlag(args, "no-probe"),
  }));

  let tokenFile: string | undefined;
  if (result.generatedToken && writeEnv) {
    tokenFile = writeTokenToEnvLocal(envRoot, result.generatedToken);
    log(`Saved generated TURBO_TOKEN to ${tokenFile}.`);
  } else if (result.generatedToken) {
    log("Generated a new TURBO_TOKEN secret for first-time deploy; save it to .env.local and CI secrets (use --write-env to write .env.local without printing).");
  }

  if (asJson) {
    const { generatedToken, ...rest } = result;
    writeJson({
      ...rest,
      ...(tokenFile !== undefined ? { tokenFile } : generatedToken !== undefined ? { generatedToken } : {}),
    });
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
      const rtParts = p.roundtrip ? formatRoundtripParts(p.roundtrip) : [];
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
  const { loadConfig } = await import("./config.js");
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
  const ledgerPath = config?.usage?.ledgerPath;
  return root && ledgerPath ? resolveWithHome(ledgerPath, root) : undefined;
}

async function pruneReapPool(result: ReapResult, ledgerPath?: string): Promise<void> {
  if (!result.deleted.length && !result.prunedSessions.length) return;
  const { removePooledPhone } = await import("./phone/index.js");
  const poolOpts = ledgerPath !== undefined ? { ledgerPath } : {};
  for (const m of result.deleted) removePooledPhone(m.id, poolOpts);
  for (const s of result.prunedSessions) removePooledPhone(s.machineId, poolOpts);
}

async function reapWithDiscovery(
  config: AgenthaulConfig | undefined,
  root: string,
  options: { dryRun: boolean; all: boolean; ledgerPath?: string; onlyProviders?: Set<string> },
): Promise<ReapResult | undefined> {
  const [{ reapSpecs, specsFromConfig }, { isPersistent }, { discoverKnownProviders, isReapDiscoveryEnabled }] =
    await Promise.all([
      import("./core/reaper.js"),
      import("./core/machine.js"),
      import("./providers/discover.js"),
    ]);
  const allSpecs = config ? specsFromConfig(config) : [];
  const specs = options.onlyProviders
    ? allSpecs.filter((s) => options.onlyProviders?.has(s.provider.name))
    : allSpecs;
  const protect = [...allSpecs.filter(isPersistent), ...(config?.workspace ? [config.workspace.machine] : [])];
  const existingNames = new Set(specs.map((s) => s.provider.name));
  const shouldDiscover =
    isReapDiscoveryEnabled() &&
    (!options.onlyProviders || [...options.onlyProviders].some((name) => !existingNames.has(name)));
  const discovered = shouldDiscover
    ? await discoverKnownProviders(defined({
        existingNames,
        env: (name: string) => localEnv(name, root),
        ledgerPath: options.ledgerPath,
      }))
    : [];
  const extraProviders = options.onlyProviders
    ? discovered.filter((p) => options.onlyProviders?.has(p.name))
    : discovered;
  if (options.onlyProviders && specs.length === 0 && extraProviders.length === 0) return undefined;
  const result = await reapSpecs(specs, defined({
    dryRun: options.dryRun,
    all: options.all,
    protect: protect.length ? protect : undefined,
    extraProviders: extraProviders.length ? extraProviders : undefined,
    ledgerPath: options.ledgerPath,
  }));
  if (!options.dryRun) await pruneReapPool(result, options.ledgerPath);
  return result;
}

async function autoReapIfNeeded(config: AgenthaulConfig, root: string, ledgerPath?: string): Promise<void> {
  if (isEnvDisabled(process.env.AGENTHAUL_AUTO_REAP)) return;
  const { listReapableSessions } = await import("./core/usage.js");
  const reapable = listReapableSessions(ledgerPath);
  if (reapable.length === 0) return;
  try {
    const result = await reapWithDiscovery(config, root, defined({
      dryRun: false,
      all: false,
      ledgerPath,
      onlyProviders: new Set(reapable.map((s) => s.provider)),
    }));
    if (!result) return;
    if (result.deleted.length > 0) log(`Auto-reaped ${result.deleted.length} expired/failed machine(s).`);
    for (const err of result.errors) log(`Auto-reap warning (${err.provider}${err.id ? ` ${err.id}` : ""}): ${err.message}`);
  } catch (error) {
    log(`Auto-reap warning: ${errorMessage(error)}`);
  }
}

async function runReapCommand(args: Parsed): Promise<number> {
  const [loaded, { formatReapTable }, { withUsageLedger }] = await Promise.all([
    loadOptionalConfig(one(args, "config")),
    import("./core/reaper.js"),
    import("./core/usage.js"),
  ]);
  const config = loaded?.config;
  const root = loaded?.root;
  const configuredLedger = resolveConfiguredLedger(config, root);
  const dryRun = hasFlag(args, "dry-run") || hasFlag(args, "list");
  const all = hasFlag(args, "all");

  return withUsageLedger(configuredLedger, async () => {
    const result = await reapWithDiscovery(config, root ?? process.cwd(), defined({ dryRun, all, ledgerPath: configuredLedger }));
    if (!result) return 0;
    for (const name of result.unsupported) log(`Skipping ${name}: provider does not support listing machines.`);
    for (const err of result.errors) log(`Reaper error (${err.provider}${err.id ? ` ${err.id}` : ""}): ${err.message}`);
    if (hasFlag(args, "json")) {
      writeJson(result);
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
  const [loaded, { formatUsageReport, summarizeUsage }] = await Promise.all([
    loadOptionalConfig(one(args, "config")),
    import("./core/usage.js"),
  ]);
  const rawLedger = one(args, "ledger");
  const configLedger = loaded?.config.usage?.ledgerPath;
  const ledgerPath = rawLedger
    ? resolveWithHome(rawLedger, process.cwd())
    : configLedger && loaded
      ? resolveWithHome(configLedger, loaded.root)
      : undefined;
  const summary = summarizeUsage(defined({
    ledgerPath,
    month: one(args, "month"),
    provider: one(args, "provider"),
    all: optFlag(args, "all"),
    config: loaded?.config.usage,
  }));

  if (summary.skippedLines > 0) {
    log(`Note: skipped ${summary.skippedLines} malformed line(s) in ${summary.ledgerPath}.`);
  }
  for (const warning of summary.warnings) {
    log(`Warning: ${warning}`);
  }
  if (hasFlag(args, "json")) writeJson(summary);
  else process.stdout.write(`${formatUsageReport(summary)}\n`);
  return 0;
}

async function runDoctorCommand(args: Parsed): Promise<number> {
  const { formatDoctorReport, runDoctor } = await import("./doctor.js");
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
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  if (!command || command === "help" || one(args, "help") === "true") {
    process.stdout.write(`${HELP}\n`);
    return command || one(args, "help") === "true" ? 0 : 2;
  }
  if (command === "controller") {
    if (args.rest.length) throw new Error("Unexpected controller arguments.");
    const { controllerCommand } = await import("./controller.js");
    const result = await controllerCommand(positional);
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  }
  if (command === "cache") {
    const [cacheSub, ...cacheRest] = positional;
    if (cacheSub === "deploy") {
      return cacheDeploy(args);
    }
    if (cacheSub === "init") {
      const { scaffoldCloudflareCache } = await import("./core/cache.js");
      const targetDir = resolve(process.cwd(), cacheRest[0] ?? "turbo-cache");
      const r = scaffoldCloudflareCache(targetDir, defined({
        workerName: one(args, "name"),
        bucketName: one(args, "bucket"),
        team: one(args, "team"),
        force: hasFlag(args, "force"),
      }));
      for (const file of r.written) process.stdout.write(`${join(r.dir, file)}\n`);
      if (r.skipped.length) log(`Skipped existing file(s) (pass --force to overwrite): ${r.skipped.join(", ")}`);
      log(`Scaffolded Cloudflare Workers + R2 Turborepo Remote Cache in ${r.dir}. See ${join(r.dir, "README.md")} for deploy steps.`);
      return 0;
    }
    if (cacheSub !== "status") {
      throw new Error(`Unknown cache command: ${cacheSub ?? "(none)"}. Run \`agenthaul help\`.`);
    }
  }
  if (command === "mcp" && positional[0] === "connect") {
    if (positional.length !== 1) throw new Error("Unexpected arguments for agenthaul mcp connect. Run `agenthaul help`.");
    const { connectMcp } = await import("./mcp/connect.js");
    await connectMcp({ fallbackStdio: hasFlag(args, "fallback-stdio") });
    return 0;
  }
  if (command === "mcp" && ["serve","install","status","uninstall"].includes(positional[0] ?? "")) {
    const { service, settings } = await import("./mcp/service.js");
    const action = positional[0] ?? "";
    if (positional.length !== 1) throw new Error("Unexpected service arguments.");
    if (action === "status" || action === "uninstall") {
      service(action);
      return 0;
    }
    const [{ serve, validateToken, daemonLedger }, { validateConfig }] = await Promise.all([
      import("./mcp/http.js"),
      import("./config.js"),
    ]);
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
    let parsedBudgets: unknown;
    if (file !== undefined) {
      try {
        parsedBudgets = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        throw new Error(`Invalid ${source}: ${errorMessage(error)}`, { cause: error });
      }
    }
    const policy = validateConfig({
      usage: {
        ...(file !== undefined && { budgets: parsedBudgets }),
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
    const { setTrust } = await import("./mcp/workspace.js");
    setTrust(positional[0] === "trust");
    return 0;
  }
  if (command === "mcp" && positional[0] === "init") {
    const { initMcpConfig } = await import("./mcp/init.js");
    const path = one(args, "path");
    const r = initMcpConfig(defined({
      path,
      command: one(args, "command"),
      config: one(args, "config"),
      force: hasFlag(args, "force"),
    }));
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
    const { runInit } = await import("./init/index.js");
    const portRaw = one(args, "port");
    const portOpt = optInt(args, "port");
    if (portOpt !== undefined && portOpt > 65535) {
      throw new Error(`Invalid --port: "${portRaw}" (expected 1..65535).`);
    }
    const result = await withCliSignal((signal) =>
      runInit(defined({
        provider: one(args, "provider"),
        preset: one(args, "preset"),
        section: one(args, "section"),
        mode: one(args, "mode"),
        format: one(args, "format"),
        configPath: one(args, "config"),
        envFile: one(args, "env-file"),
        machine: one(args, "machine"),
        template: one(args, "template"),
        repo: one(args, "repo"),
        machineType: one(args, "machine-type"),
        image: one(args, "image"),
        gpu: one(args, "gpu"),
        host: one(args, "host"),
        user: one(args, "user"),
        port: portOpt,
        identityFile: one(args, "identity-file"),
        snapshot: one(args, "snapshot"),
        setup: one(args, "setup"),
        steps: parseKeyValueArgs(args.flags.get("step")),
        nonInteractive: hasFlag(args, "non-interactive"),
        yes: hasFlag(args, "yes"),
        force: hasFlag(args, "force"),
        writeEnv: hasFlag(args, "write-env") && !hasFlag(args, "no-write-env"),
        run: hasFlag(args, "no-run") ? false : optFlag(args, "run"),
        noGitignore: hasFlag(args, "no-gitignore"),
        signal,
      })),
    );

    if (hasFlag(args, "json")) {
      writeJson(result);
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
  const { loadConfig, makeCtx, runCustomTool } = await import("./config.js");
  const expectedHash = command === "mcp" ? process.env.AGENTHAUL_TRUSTED_CONFIG_HASH : undefined;
  const { config, root } = await loadConfig(
    one(args, "config"),
    process.cwd(),
    expectedHash !== undefined ? { expectedHash } : undefined,
  );
  const ctx = makeCtx(root);
  const sub: Parsed = { ...args, positional };
  const configuredLedger = resolveConfiguredLedger(config, root);

  if (command === "mcp") {
    if (positional.length > 0) {
      throw new Error(`Unknown mcp command: ${positional[0]}. Run \`agenthaul help\`.`);
    }
    const { createMcpServer } = await import("./mcp/server.js");
    const limit = one(args, "max-phones");
    const server = createMcpServer(config, ctx, limit === undefined ? {} : { maxPhones: parsePositiveInt(limit, "--max-phones") });
    await server.start();
    return 0;
  }

  const sharedEnv =
    config.env !== undefined || config.forwardEnv !== undefined
      ? defined({ env: config.env, forwardEnv: config.forwardEnv })
      : undefined;

  const { withUsagePolicy } = await import("./core/usage.js");
  return withUsagePolicy({
    ...(!process.env.AGENTHAUL_RUN_SCOPE && config.usage),
    ...(configuredLedger ? { ledgerPath: configuredLedger } : {}),
  }, async () => {
  switch (command) {
    case "cache":
      return cacheStatus(config, ctx, sub);
    case "check": {
      await autoReapIfNeeded(config, root, configuredLedger);
      const { runCheck } = await import("./presets/check.js");
      const asJson = hasFlag(sub, "json");
      const r = await withCliSignal((signal) =>
        runCheck(need(config.check, "check config"), ctx, positional, defined({
          sync: effectiveSync(config, sub),
          cache: config.cache,
          sharedEnv,
          onOutput: asJson ? () => {} : undefined,
          signal,
        })),
      );
      if (asJson) writeJson({ ok: r.ok, logsDir: r.logs, steps: r.steps });
      return r.ok ? 0 : 1;
    }
    case "run": {
      await autoReapIfNeeded(config, root, configuredLedger);
      const { runRemote } = await import("./presets/run.js");
      const spec = config.run?.machine ?? need(config.check, "run or check config").machine;
      return withCliSignal((signal) =>
        runRemote(spec, ctx, defined({
          command: need(args.rest.length ? args.rest.join(" ") : undefined, "command after --"),
          artifacts: args.flags.get("artifact"),
          out: one(args, "out"),
          timeoutMinutes: optInt(args, "timeout") ?? (config.run?.timeoutMinutes ?? 30),
          env: config.run?.env,
          forwardEnv: config.run?.forwardEnv,
          sharedEnv,
          sync: effectiveSync(config, sub),
          cache: config.cache,
          signal,
        })),
      );
    }
    case "workspace": {
      const action = WORKSPACE_ACTIONS.find(value => value === positional[0]);
      if (!action || positional.length !== 1) throw new Error(`Usage: agenthaul workspace <${WORKSPACE_ACTIONS.join("|")}>`);
      const spec = need(config.workspace, "workspace config");
      const { workspace } = await import("./presets/workspace.js");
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
      const { probeMachine } = await import("./core/probe.js");
      const result = await probeMachine(baseSpec, args.flags.get("require") ?? []);
      writeJson(result);
      if (result.requirements && !result.requirements.ok) {
        for (const m of result.requirements.missing) {
          process.stderr.write(`probe: missing required capability "${m.requirement}": ${m.reason}\n`);
        }
        return 1;
      }
      return 0;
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
        writeJson(result);
      }
      return 0;
    }
    case "publish": {
      const [{ assertNoSecretsInText }, { isExcludedSecretPath }, { localSink }, { jobSummary, markdownTable, parseArtifactArg, publishPrReport, upload }] =
        await Promise.all([
          import("./core/secrets.js"),
          import("./core/sync.js"),
          import("./sinks/index.js"),
          import("./reporters/index.js"),
        ]);
      const prNumber = optInt(args, "pr");
      const markdownFile = one(args, "markdown-file");
      const explicitTitle = one(args, "title");
      const update = one(args, "update") === "true";
      const marker = one(args, "marker");
      if (marker !== undefined && !marker.trim()) {
        throw new Error("--marker must not be empty.");
      }
      const sinkName = one(args, "sink") ?? "default";
      const sync = effectivePublishSync(config, sub);
      if (marker !== undefined) {
        assertNoSecretsInText("PR comment marker", marker, sync);
      }
      const sink = config.sinks?.[sinkName] ?? (sinkName === "default" ? localSink({ dir: resolve(root, "agenthaul-published") }) : undefined);
      if (!sink) throw new Error(`No sink named ${sinkName} in the config.`);
      const commentOptions = sync !== undefined ? { sync } : {};
      if (markdownFile !== undefined) {
        if (prNumber === undefined || positional.length) throw new Error("--markdown-file requires --pr and no files to upload.");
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
        const type = /\.html?$/i.test(markdownFile) ? ("embedded_html" as const) : ("generic" as const);
        const result = await publishPrReport(
          sink,
          defined({ pr: prNumber, body, title: explicitTitle, update: update ? true : undefined, marker, type }),
          commentOptions,
        );
        log(result.kind === "artifact" ? `Published PR artifact: ${result.url}` : `Commented: ${result.url}`);
        return 0;
      }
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
      if (hasFlag(args, "upload-only")) return 0;
      const table = markdownTable(published, explicitTitle ?? "Screenshots");
      if (prNumber !== undefined) {
        const result = await publishPrReport(
          sink,
          defined({ pr: prNumber, body: table, title: explicitTitle, update: update ? true : undefined, marker }),
          commentOptions,
        );
        log(result.kind === "artifact" ? `Published PR artifact: ${result.url}` : `Commented: ${result.url}`);
      }
      if (jobSummary(table)) log("Added to the GitHub job summary.");
      return 0;
    }
    case "evidence": {
      const { runEvidence } = await import("./evidence/index.js");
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

