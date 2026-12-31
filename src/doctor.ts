import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { getProviderCapabilities, validateConfigCapabilities } from "./capabilities.js";
import { discoverConfig, loadConfigFile, validateConfig, type AgenthaulConfig } from "./config.js";
import { inspectDatabase, isDatabase } from "./core/database.js";
import { localEnv } from "./core/env.js";
import { errorMessage, tryParseJson } from "./core/json.js";
import { isPersistent, type MachineSpec, type PersistentSpec } from "./core/machine.js";
import { repoRoot } from "./core/proc.js";
import { getCredentialPresence, isNotFound, ProviderError, redactTargetSecrets, type Provider } from "./core/provider.js";
import { normalizeMachineSpecs } from "./core/routing.js";
import { RunnerError, type BatchRunner } from "./core/runner.js";
import { projectUsagePolicy, readUsageLedger, resolveLedgerPath } from "./core/usage.js";
import { trustedConfig } from "./mcp/workspace.js";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorStatus;
  required: boolean;
  summary: string;
  details?: Record<string, unknown>;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  root: string;
  configPath?: string;
  checkedAt: string;
  summary: { pass: number; warn: number; fail: number; total: number };
  checks: DoctorCheck[];
}

export interface ReachabilityTarget {
  kind: "provider" | "runner";
  name: string;
  provider?: Provider;
  runner?: BatchRunner;
  persistentRef?: PersistentSpec["persistent"];
}

export interface ReachabilityProbeResult {
  ok: boolean;
  latencyMs: number;
  method?: string;
  message?: string;
  error?: string;
}

export interface DoctorOptions {
  configPath?: string;
  cwd?: string;
  config?: AgenthaulConfig;
  env?: (name: string) => string | undefined;
  ledgerPath?: string;
  reachabilityTimeoutMs?: number;
  skipReachability?: boolean;
  probeProvider?: (target: ReachabilityTarget, timeoutMs: number) => Promise<ReachabilityProbeResult>;
  homeDir?: string;
  checkMcpTrust?: (root: string) => boolean;
}

type EnvLookup = (name: string) => string | undefined;
interface CredSpec {
  vars?: readonly [name: string, secret: boolean][];
  anyEnv?: readonly string[];
  fallback?: readonly [label: string, path: (env: EnvLookup, home: string) => string];
  noKey?: string;
  fix?: string;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const McpJsonSchema = z.record(z.string(), z.unknown());
const CHECK_NAMES: Readonly<Record<string, string>> = {
  config: "Config", credentials: "Credentials", reachability: "Reachability",
  capabilities: "Capabilities", ledger: "Ledger", mcp: "MCP",
};
const EXPECTED_TABLES: readonly (readonly [number, readonly string[]])[] = [
  [1, ["imports", "usage", "active_sessions", "phone_timings", "daemons", "phones", "budgets"]],
  [2, ["imported_sessions"]], [3, ["job_units", "job_cleanups"]], [4, ["budget_reservations"]],
];

const ghHosts = (env: EnvLookup, home: string) => {
  const xdg = env("XDG_CONFIG_HOME")?.trim();
  return join(env("GH_CONFIG_DIR")?.trim() || (xdg ? join(xdg, "gh") : join(home, ".config", "gh")), "hosts.yml");
};
const GH_CRED: CredSpec = {
  anyEnv: ["GITHUB_TOKEN", "GH_TOKEN"], fallback: ["gh CLI auth", ghHosts],
  fix: "Run `gh auth login` or set GITHUB_TOKEN / GH_TOKEN in .env.local.",
};
const PROVIDER_CREDS: Readonly<Record<string, CredSpec>> = {
  instabox: { vars: [["INSTABOX_API_KEY", true]], fix: "Set INSTABOX_API_KEY in .env.local or your environment (https://instabox.sh)." },
  freestyle: { vars: [["FREESTYLE_API_KEY", true]], fix: "Set FREESTYLE_API_KEY in .env.local or your environment (https://freestyle.sh)." },
  modal: { vars: [["MODAL_TOKEN_ID", true], ["MODAL_TOKEN_SECRET", true]], fallback: ["~/.modal.toml", (_, h) => join(h, ".modal.toml")], fix: "Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET in .env.local or run `modal token new`." },
  codespaces: GH_CRED, "github-actions": GH_CRED,
  codemagic: { vars: [["CODEMAGIC_APP_ID", false], ["CODEMAGIC_API_TOKEN", true]], fix: "Set CODEMAGIC_APP_ID and CODEMAGIC_API_TOKEN in .env.local." },
  ssh: { noKey: "SSH key/agent" },
};

function check(
  id: string, status: DoctorStatus, summary: string,
  opts: { required?: boolean; details?: Record<string, unknown>; fix?: string } = {},
): DoctorCheck {
  return {
    id, name: CHECK_NAMES[id] ?? id, status, required: opts.required ?? status !== "warn", summary,
    ...(opts.details ? { details: opts.details } : {}),
    ...(opts.fix ? { fix: opts.fix } : {}),
  };
}

/** Mask a secret so raw tokens are never logged or printed. */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length < 12) return "****";
  const edge = trimmed.length < 16 ? 2 : 4;
  return `${trimmed.slice(0, edge)}...${trimmed.slice(-edge)}`;
}

/** Scrub known secret values and common token/credential patterns from diagnostic messages. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const unique = [...new Set(secrets.map((s) => s.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const secret of unique) out = out.split(secret).join("[redacted]");
  return out
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@")
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, "$1 [redacted]")
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|AKIA[0-9A-Z]{16}|(?:sk|ak|as)-[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const work = Promise.resolve().then(() => fn(controller.signal));
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Timed out after ${timeoutMs}ms checking ${label}.`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const displayPath = (filePath: string, root: string) => {
  const rel = relative(root, filePath);
  return rel && !rel.startsWith("..") && !rel.startsWith("/") ? rel : filePath;
};

function resolveRoot(cwd: string): string {
  try { return repoRoot(cwd); } catch { return resolve(cwd); }
}

function machineSections(config: AgenthaulConfig): [string, MachineSpec[]][] {
  const out: [string, MachineSpec[]][] = [];
  if (config.check?.machine) out.push(["check", normalizeMachineSpecs(config.check.machine)]);
  if (config.run?.machine) out.push(["run", normalizeMachineSpecs(config.run.machine)]);
  if (config.workspace?.machine) out.push(["workspace", [config.workspace.machine]]);
  if (config.phone?.machine) out.push(["phone", [config.phone.machine]]);
  return out;
}

function collectRunners(config: AgenthaulConfig): BatchRunner[] {
  const seen = new Set<BatchRunner>();
  for (const r of [config.ios?.runner, ...Object.values(config.ios?.runners ?? {})]) {
    if (r) seen.add(r);
  }
  return [...seen];
}

function collectCredentialTargets(config: AgenthaulConfig): { name: string; instance: Provider | BatchRunner }[] {
  const seen = new Set<object>();
  const out: { name: string; instance: Provider | BatchRunner }[] = [];
  for (const [, specs] of machineSections(config)) {
    for (const spec of specs) {
      if (!seen.has(spec.provider)) {
        seen.add(spec.provider);
        out.push({ name: spec.provider.name, instance: spec.provider });
      }
    }
  }
  for (const runner of collectRunners(config)) {
    if (!seen.has(runner)) {
      seen.add(runner);
      out.push({ name: runner.name, instance: runner });
    }
  }
  return out;
}

function collectTargets(config: AgenthaulConfig): ReachabilityTarget[] {
  const providerTargets = new Map<Provider, { ephemeral?: ReachabilityTarget; persistent: Map<string, ReachabilityTarget> }>();
  for (const [, specs] of machineSections(config)) {
    for (const spec of specs) {
      let bucket = providerTargets.get(spec.provider);
      if (!bucket) {
        bucket = { persistent: new Map() };
        providerTargets.set(spec.provider, bucket);
      }
      if (isPersistent(spec)) {
        const refKey = `${spec.persistent.id ?? ""}\0${spec.persistent.name ?? ""}`;
        if (!bucket.persistent.has(refKey)) {
          bucket.persistent.set(refKey, { kind: "provider", name: spec.provider.name, provider: spec.provider, persistentRef: spec.persistent });
        }
      } else if (!bucket.ephemeral) {
        bucket.ephemeral = { kind: "provider", name: spec.provider.name, provider: spec.provider };
      }
    }
  }

  const targets: ReachabilityTarget[] = [];
  for (const bucket of providerTargets.values()) {
    if (bucket.ephemeral) targets.push(bucket.ephemeral);
    for (const target of bucket.persistent.values()) targets.push(target);
  }
  for (const runner of collectRunners(config)) {
    targets.push({ kind: "runner", name: runner.name, runner });
  }
  return targets;
}

async function checkConfig(
  root: string, cwd: string, options: DoctorOptions,
): Promise<{ result: DoctorCheck; config?: AgenthaulConfig; configPath?: string }> {
  const explicitPath = options.configPath ? resolve(cwd, options.configPath) : undefined;
  const file = options.config !== undefined ? explicitPath : (explicitPath ?? discoverConfig(root));
  const pathMeta = file ? { configPath: file } : {};
  if (options.config === undefined && (!file || !existsSync(file))) {
    const summary = explicitPath ? `Config file not found: ${explicitPath}` : `No agenthaul config found in ${root}`;
    const fix = explicitPath
      ? "Check the --config path or run `agenthaul init` to create agenthaul.config.ts."
      : "Run `agenthaul init` to create agenthaul.config.ts, or pass --config <file>.";
    return { ...pathMeta, result: check("config", "fail", summary, { details: { root, searchedPath: explicitPath ?? null }, fix }) };
  }

  const label = file ? displayPath(file, root) : "inline config";
  const fileDetails = file ? { path: file, relativePath: label } : {};
  try {
    const config = options.config !== undefined
      ? validateConfig(options.config, label, { silent: true, skipCapabilities: true })
      : await loadConfigFile(file as string, root, { fresh: true, silent: true, skipCapabilities: true, sourceName: label });
    const sections = [
      ...(["workspace", "check", "run", "phone", "ios", "cache"] as const).filter((k) => Boolean(config[k])),
      ...(config.sinks && Object.keys(config.sinks).length ? ["sinks"] : []),
      ...(config.tools && Object.keys(config.tools).length ? ["tools"] : []),
    ];
    const verb = options.config !== undefined ? "Valid config" : `Loaded ${label}`;
    const desc = sections.length ? `sections: ${sections.join(", ")}` : "no sections configured";
    return { config, ...pathMeta, result: check("config", "pass", `${verb} (${desc})`, { details: { ...fileDetails, sections } }) };
  } catch (error) {
    const msg = redactSecrets(errorMessage(error));
    const unknownKeys = /Unrecognized keys?:/i.test(msg);
    const fix = unknownKeys ? `Remove or rename the unrecognized key(s) in ${label} (see \`agenthaul help\`).`
      : /has no default export/i.test(msg) ? `Export your config with \`export default defineConfig({ ... })\` in ${label}.`
      : `Fix the configuration error in ${label} and re-run \`agenthaul doctor\`.`;
    return { ...pathMeta, result: check("config", "fail", msg, { details: { ...fileDetails, unknownKeys }, fix }) };
  }
}

function checkCredentials(
  config: AgenthaulConfig | undefined,
  env: EnvLookup,
  homeDir: string,
): { result: DoctorCheck; secrets: string[] } {
  const secrets: string[] = [];
  if (!config) {
    return { secrets, result: check("credentials", "warn", "Skipped because config could not be loaded.", { fix: "Fix the config check first so provider credentials can be verified." }) };
  }

  const readEnv = (name: string, secret: boolean) => {
    const val = env(name)?.trim();
    if (val && secret) secrets.push(val);
    return val || undefined;
  };

  type Entry = { target: string; envVar?: string; present: boolean; required: boolean; masked?: string; source?: string; fix?: string };
  const entries: Entry[] = [];

  for (const { name: target, instance } of collectCredentialTargets(config)) {
    const spec = PROVIDER_CREDS[target];
    if (!spec || spec.noKey) {
      entries.push({ target, present: true, required: false, source: spec?.noKey ?? "custom provider" });
      continue;
    }
    const presence = getCredentialPresence(instance);
    const explicit = presence?.explicit ?? {};
    const fallback = spec.fallback && existsSync(spec.fallback[1](env, homeDir)) ? spec.fallback[0] : undefined;
    const optFix = spec.fix ? { fix: spec.fix } : {};

    if (spec.anyEnv) {
      const envHits = spec.anyEnv.map((v) => [v, readEnv(v, true)] as const);
      if (presence?.customClient) {
        entries.push({ target, present: true, required: true, source: "custom client" });
        continue;
      }
      const explicitVar = spec.anyEnv.find((v) => explicit[v]);
      if (explicitVar) {
        entries.push({ target, envVar: explicitVar, present: true, required: true, source: "config" });
        continue;
      }
      const hit = envHits.find(([, val]) => Boolean(val));
      entries.push(
        hit?.[1]
          ? { target, envVar: hit[0], present: true, required: true, masked: maskSecret(hit[1]), source: "env" }
          : fallback
            ? { target, present: true, required: true, source: fallback }
            : { target, envVar: spec.anyEnv[0] ?? "TOKEN", present: false, required: true, ...optFix },
      );
      continue;
    }

    const vars = (spec.vars ?? []).map(([name, secret]) => ({
      name, secret, val: readEnv(name, secret), explicit: Boolean(explicit[name]),
    }));
    if (presence?.customClient) {
      entries.push({ target, present: true, required: true, source: "custom client" });
      continue;
    }
    const anySet = vars.some((v) => Boolean(v.val) || v.explicit);
    if (!anySet && fallback) {
      entries.push({ target, present: true, required: true, source: fallback });
    } else if (!anySet && vars.length > 1 && spec.fallback) {
      entries.push({ target, envVar: vars.map((v) => v.name).join("/"), present: false, required: true, ...optFix });
    } else {
      for (const { name, secret, val, explicit: fromConfig } of vars) {
        if (fromConfig) {
          entries.push({ target, envVar: name, present: true, required: true, source: "config" });
        } else {
          entries.push({
            target, envVar: name, present: Boolean(val), required: true,
            ...(val ? { source: "env", ...(secret ? { masked: maskSecret(val) } : {}) } : optFix),
          });
        }
      }
    }
  }

  if (config.cache && !config.cache.allowAnonymous) {
    const cfgTok = config.cache.token?.trim();
    if (cfgTok) secrets.push(cfgTok);
    const token = cfgTok || readEnv("TURBO_TOKEN", true);
    entries.push({
      target: "cache", envVar: "TURBO_TOKEN", present: Boolean(token), required: false,
      ...(token ? { masked: maskSecret(token), source: cfgTok ? "config" : "env" } : { fix: "Set TURBO_TOKEN in .env.local or enable cache.allowAnonymous." }),
    });
  }

  if (!entries.length) {
    return { secrets, result: check("credentials", "pass", "No providers configured requiring credentials.", { required: false, details: { credentials: [] } }) };
  }

  const missingReq = entries.filter((e) => e.required && !e.present);
  const missingOpt = entries.filter((e) => !e.required && !e.present);
  const summary = entries
    .map((e) => !e.present ? `${e.target}: ${e.envVar ?? "credentials"} missing`
      : e.envVar && e.masked ? `${e.target}: ${e.envVar} (${e.masked})`
      : e.envVar ? `${e.target}: ${e.envVar} set`
      : `${e.target}: ${e.source ?? "configured"}`)
    .join("; ");
  const status: DoctorStatus = missingReq.length ? "fail" : missingOpt.length ? "warn" : "pass";
  const fix = status === "fail"
    ? (missingReq.find((e) => e.fix)?.fix ?? "Set the missing provider credentials in .env.local or your environment.")
    : status === "warn" ? missingOpt.find((e) => e.fix)?.fix : undefined;
  return {
    secrets,
    result: check("credentials", status, summary, { details: { credentials: entries.map(({ fix: _f, ...rest }) => rest) }, ...(fix ? { fix } : {}) }),
  };
}

async function defaultProbeTarget(target: ReachabilityTarget, timeoutMs: number): Promise<ReachabilityProbeResult> {
  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);

  if (target.kind === "provider" && target.provider) {
    const { provider } = target;
    const reachabilityFn = provider.checkReachability;
    if (typeof reachabilityFn === "function") {
      try {
        const res = await withTimeout(
          (signal) => reachabilityFn.call(provider, target.persistentRef, { signal }),
          timeoutMs,
          provider.name,
        );
        return {
          ok: res.ok,
          latencyMs: elapsed(),
          method: "checkReachability",
          ...(res.message ? { message: res.message } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (error) {
        return { ok: false, latencyMs: elapsed(), method: "checkReachability", error: errorMessage(error) };
      }
    }
    if (target.persistentRef) {
      const ref = target.persistentRef;
      try {
        const info = await withTimeout(() => provider.lookup.call(provider, ref), timeoutMs, provider.name);
        return { ok: true, latencyMs: elapsed(), method: "lookup", message: `reachable (${info.state})` };
      } catch (error) {
        if (isNotFound(error)) {
          return { ok: true, latencyMs: elapsed(), method: "lookup", message: "reachable (persistent machine not created yet)" };
        }
        if (!(error instanceof ProviderError && error.code === "unsupported")) {
          return { ok: false, latencyMs: elapsed(), method: "lookup", error: errorMessage(error) };
        }
      }
    }
    const listFn = provider.list;
    if (typeof listFn === "function") {
      try {
        const machines = await withTimeout(() => listFn.call(provider), timeoutMs, provider.name);
        return { ok: true, latencyMs: elapsed(), method: "list", message: `reachable (${machines.length} machine${machines.length === 1 ? "" : "s"})` };
      } catch (error) {
        if (!(error instanceof ProviderError && error.code === "unsupported")) {
          return { ok: false, latencyMs: elapsed(), method: "list", error: errorMessage(error) };
        }
      }
    }
    try {
      const info = await withTimeout(() => provider.lookup.call(provider, target.persistentRef ?? { id: "__agenthaul_doctor_probe__" }), timeoutMs, provider.name);
      return { ok: true, latencyMs: elapsed(), method: "lookup", message: `reachable (${info.state})` };
    } catch (error) {
      if (isNotFound(error)) {
        return { ok: true, latencyMs: elapsed(), method: "lookup", message: target.persistentRef ? "reachable (persistent machine not created yet)" : "reachable" };
      }
      return { ok: false, latencyMs: elapsed(), method: "lookup", error: errorMessage(error) };
    }
  }

  if (target.kind === "runner" && target.runner) {
    const { runner } = target;
    try {
      await withTimeout(() => runner.status.call(runner, "0"), timeoutMs, runner.name);
      return { ok: true, latencyMs: elapsed(), method: "status", message: "reachable" };
    } catch (error) {
      if (error instanceof RunnerError && (error.code === "not_found" || error.code === "invalid")) {
        return { ok: true, latencyMs: elapsed(), method: "status", message: "reachable" };
      }
      return { ok: false, latencyMs: elapsed(), method: "status", error: errorMessage(error) };
    }
  }
  return { ok: false, latencyMs: elapsed(), error: `Unsupported target ${target.name}.` };
}

async function checkReachability(
  config: AgenthaulConfig | undefined,
  options: DoctorOptions,
  secrets: readonly string[],
): Promise<DoctorCheck> {
  if (!config) return check("reachability", "warn", "Skipped because config could not be loaded.", { fix: "Fix the config check first so provider reachability can be verified." });
  if (options.skipReachability) return check("reachability", "warn", "Skipped (reachability checks disabled).");
  const targets = collectTargets(config);
  if (!targets.length) return check("reachability", "warn", "No providers or runners configured to probe.", { fix: "Configure at least one provider (check, run, workspace, phone, or ios) in agenthaul.config.ts." });

  const timeoutMs = options.reachabilityTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const probeFn = options.probeProvider ?? defaultProbeTarget;
  const results = await Promise.all(targets.map(async (target) => {
    const started = Date.now();
    const targetObj = target.provider ?? target.runner;
    const scrub = (text: string) => redactSecrets(redactTargetSecrets(targetObj, text), secrets);
    try {
      const res = await withTimeout(() => probeFn(target, timeoutMs), timeoutMs, target.name);
      return {
        name: target.name, kind: target.kind, ok: res.ok, latencyMs: res.latencyMs,
        ...(res.method ? { method: res.method } : {}),
        ...(res.message ? { message: scrub(res.message) } : {}),
        ...(res.error ? { error: scrub(res.error) } : {}),
      };
    } catch (error) {
      return { name: target.name, kind: target.kind, ok: false, latencyMs: Math.max(0, Date.now() - started), error: scrub(errorMessage(error)) };
    }
  }));

  const failed = results.filter((r) => !r.ok);
  const summary = results.map((r) => (r.ok ? `${r.name} ok (${r.latencyMs}ms)` : `${r.name} failed (${r.error ?? "unreachable"})`)).join("; ");
  if (!failed.length) return check("reachability", "pass", summary, { details: { timeoutMs, targets: results } });
  const names = failed.map((r) => r.name).join(", ");
  const fix = failed.some((r) => /timed?\s*out/i.test(r.error ?? ""))
    ? `Check network connectivity, proxy/firewall rules, or provider status for ${names}.`
    : `Verify credentials, endpoint configuration, and network access for ${names}.`;
  return check("reachability", "fail", summary, { details: { timeoutMs, targets: results }, fix });
}

function checkCapabilities(config: AgenthaulConfig | undefined): DoctorCheck {
  if (!config) return check("capabilities", "warn", "Skipped because config could not be loaded.", { fix: "Fix the config check first so workload capabilities can be verified." });

  const workloads = machineSections(config).map(([section, specs]) => ({
    section,
    providers: [...new Set(specs.map((s) => s.provider.name))],
    capabilities: Object.fromEntries(specs.map((s) => [s.provider.name, getProviderCapabilities(s.provider)])),
  }));
  if (config.ios) workloads.push({ section: "ios", providers: collectRunners(config).map((r) => r.name), capabilities: {} });

  const { errors, warnings } = validateConfigCapabilities(config);
  const details = { workloads, errors, warnings };
  if (errors.length) {
    return check("capabilities", "fail", errors.map((d) => `${d.path}: ${d.message}`).join("; "), {
      details, fix: errors[0]?.suggestion ?? "Update the configured provider or workload options in agenthaul.config.ts.",
    });
  }
  if (warnings.length) {
    return check("capabilities", "warn", warnings.map((d) => `${d.path}: ${d.message}`).join("; "), {
      details, ...(warnings[0]?.suggestion ? { fix: warnings[0].suggestion } : {}),
    });
  }
  if (!workloads.length) {
    return check("capabilities", "warn", "No workloads configured (check, run, workspace, phone, or ios).", {
      details, fix: "Add a workload section in agenthaul.config.ts or run `agenthaul init`.",
    });
  }
  const bindings = workloads.map((w) => `${w.section}: ${w.providers.join("/")}`).join(", ");
  return check("capabilities", "pass", `All ${workloads.length} configured workload(s) match provider capabilities (${bindings})`, { details });
}

function checkMissingLedgerDir(resolved: string, kind: "sqlite" | "jsonl"): DoctorCheck {
  let parentDir = dirname(resolved);
  while (!existsSync(parentDir) && dirname(parentDir) !== parentDir) parentDir = dirname(parentDir);
  const details = { path: resolved, kind, exists: false, parentDir };
  try {
    if (!statSync(parentDir).isDirectory()) throw new Error(`${parentDir} is not a directory`);
    accessSync(parentDir, constants.R_OK | constants.W_OK);
    const label = kind === "sqlite" ? "SQLite ledger not yet initialized" : "Legacy JSONL ledger not yet created";
    return check("ledger", "pass", `${label} (${resolved}; parent directory writable)`, { details });
  } catch (error) {
    return check("ledger", "fail", `Ledger directory is not writable (${parentDir}): ${errorMessage(error)}`, {
      details, fix: `Make ${parentDir} writable or set usage.ledgerPath to a writable .db path.`,
    });
  }
}

function checkLedger(config: AgenthaulConfig | undefined, root: string, options: DoctorOptions): DoctorCheck {
  const configured = options.ledgerPath
    ? resolve(options.cwd ?? process.cwd(), options.ledgerPath)
    : config?.usage?.ledgerPath ? projectUsagePolicy(config.usage, root).ledgerPath : undefined;
  const ledgerPath = resolveLedgerPath(configured);
  if (!ledgerPath) {
    return check("ledger", "warn", "Usage ledger is disabled via AGENTHAUL_USAGE_LEDGER.", {
      details: { disabled: true }, fix: "Unset AGENTHAUL_USAGE_LEDGER to re-enable local SQLite storage and usage tracking.",
    });
  }

  const resolved = resolve(ledgerPath);
  if (!isDatabase(resolved)) {
    if (!existsSync(resolved)) return checkMissingLedgerDir(resolved, "jsonl");
    try {
      accessSync(resolved, constants.R_OK);
      const { records, skippedLines } = readUsageLedger(resolved);
      const details = { path: resolved, kind: "jsonl", records: records.length, skippedLines };
      return skippedLines > 0
        ? check("ledger", "warn", `Legacy JSONL ledger readable (${records.length} record(s), ${skippedLines} malformed line(s))`, { details, fix: `Clean malformed JSONL lines in ${resolved} or switch to the default SQLite ledger (~/.agenthaul/agenthaul.db).` })
        : check("ledger", "pass", `Legacy JSONL ledger OK (${resolved}, ${records.length} record(s))`, { details });
    } catch (error) {
      return check("ledger", "fail", `Ledger file is unreadable (${resolved}): ${errorMessage(error)}`, {
        details: { path: resolved, kind: "jsonl", exists: true }, fix: `Fix permissions on ${resolved} or point usage.ledgerPath to a writable .db file.`,
      });
    }
  }

  const info = inspectDatabase(resolved);
  if (!info.exists) return checkMissingLedgerDir(resolved, "sqlite");
  const details = { path: resolved, kind: "sqlite", ...info };
  if (!info.readable) {
    const errText = info.error ?? "unknown error";
    if (info.errorKind === "corrupt") {
      return check("ledger", "fail", `SQLite ledger appears corrupted (${resolved}): ${errText}`, {
        details,
        fix: `Back up and remove the corrupted database at ${resolved} so Agenthaul can recreate it.`,
      });
    }
    if (info.errorKind === "locked") {
      return check("ledger", "fail", `SQLite ledger is currently locked (${resolved}): ${errText}`, {
        details,
        fix: `Wait for active Agenthaul commands to finish and re-run \`agenthaul doctor\`.`,
      });
    }
    if (info.errorKind === "permission") {
      return check("ledger", "fail", `SQLite ledger is not readable due to file permissions (${resolved}): ${errText}`, {
        details,
        fix: `Fix read/write permissions on ${resolved} and its parent directory, then re-run \`agenthaul doctor\`.`,
      });
    }
    if (info.errorKind === "invalid_path") {
      return check("ledger", "fail", `Invalid SQLite ledger path (${resolved}): ${errText}`, {
        details,
        fix: `Point usage.ledgerPath to a SQLite .db file path (default: ~/.agenthaul/agenthaul.db).`,
      });
    }
    return check("ledger", "fail", `Could not inspect SQLite ledger (${resolved}): ${errText}`, {
      details,
      fix: `Check permissions, disk space, and active processes using ${resolved}, then re-run \`agenthaul doctor\`.`,
    });
  }
  if (!info.integrityOk) return check("ledger", "fail", `SQLite integrity check failed (${resolved}): ${info.integrityMessages.join("; ") || "corrupt"}`, { details, fix: `Back up and remove the corrupted SQLite database at ${resolved}, then re-run \`agenthaul doctor\`.` });
  if (!info.validApplicationId) {
    return info.applicationId === 0 && !info.tables.length && (info.schemaVersion ?? 0) === 0
      ? check("ledger", "warn", `SQLite file at ${resolved} is empty and uninitialized (will initialize on first write).`, { details, fix: "Run `agenthaul usage` to initialize the SQLite ledger schema." })
      : check("ledger", "fail", `File at ${resolved} is not an Agenthaul database (application_id=${info.applicationId ?? "unknown"}).`, { details, fix: "Point usage.ledgerPath to a dedicated Agenthaul .db file (default: ~/.agenthaul/agenthaul.db)." });
  }

  const version = info.schemaVersion;
  if (version === undefined || version < 1 || version > info.expectedSchemaVersion) {
    return check("ledger", "fail", `Unsupported SQLite schema version (${version ?? "unknown"}; expected 1..${info.expectedSchemaVersion}) at ${resolved}.`, { details, fix: "Upgrade agenthaul or point usage.ledgerPath to a compatible database file." });
  }
  const tableSet = new Set(info.tables);
  const missingTables = EXPECTED_TABLES.filter(([v]) => v <= version).flatMap(([, t]) => t).filter((t) => !tableSet.has(t));
  if (missingTables.length) {
    return check("ledger", "fail", `SQLite schema is incomplete at ${resolved} (missing table(s): ${missingTables.join(", ")}).`, { details: { ...details, missingTables }, fix: `Back up and recreate the database at ${resolved} so Agenthaul can rebuild its schema.` });
  }

  const notes = [
    ...(info.journalMode?.toLowerCase() !== "wal" ? [`journal_mode is "${info.journalMode ?? "unknown"}" (expected "wal")`] : []),
    ...(version < info.expectedSchemaVersion ? [`schema v${version} will auto-migrate to v${info.expectedSchemaVersion} on next write`] : []),
  ];
  return notes.length
    ? check("ledger", "warn", `SQLite readable and intact (${resolved}): ${notes.join("; ")}`, { details, fix: "Run `agenthaul usage` to apply WAL mode and schema migrations." })
    : check("ledger", "pass", `SQLite OK (${resolved}, WAL, schema v${version}, integrity ok)`, { details });
}

function checkMcp(root: string, homeDir: string, options: DoctorOptions): DoctorCheck {
  const mcpJsonPath = join(root, ".mcp.json");
  const relMcp = displayPath(mcpJsonPath, root);
  const mcpJsonExists = existsSync(mcpJsonPath);
  let mcpJsonRegistered = false;
  let mcpCommand: string | undefined;

  if (mcpJsonExists) {
    let parsed: Record<string, unknown> | undefined;
    try { parsed = tryParseJson(readFileSync(mcpJsonPath, "utf8"), McpJsonSchema); } catch (error) {
      return check("mcp", "fail", `Could not read ${relMcp}: ${errorMessage(error)}`, { details: { mcpJsonPath, mcpJsonExists: true }, fix: `Fix file permissions on ${relMcp} or run \`agenthaul mcp init --force\`.` });
    }
    if (!parsed) {
      return check("mcp", "fail", `Invalid JSON in ${relMcp}.`, { details: { mcpJsonPath, mcpJsonExists: true, validJson: false }, fix: `Fix JSON syntax in ${relMcp} or run \`agenthaul mcp init --force\`.` });
    }
    const servers = McpJsonSchema.safeParse(parsed.mcpServers).data;
    const entry = servers ? McpJsonSchema.safeParse(servers.agenthaul).data : undefined;
    if (entry && typeof entry.command === "string" && entry.command.trim()) {
      mcpJsonRegistered = true;
      mcpCommand = entry.command.trim();
    }
  }

  const trusted = options.checkMcpTrust ? options.checkMcpTrust(root) : Boolean(trustedConfig(root));
  const serviceInstalled = existsSync(join(homeDir, ".agenthaul", "service.json"));
  const activeModes = [
    ...(mcpJsonRegistered ? [`.mcp.json (${mcpCommand ?? "agenthaul"})`] : []),
    ...(trusted ? ["global checkout trusted"] : []),
    ...(serviceInstalled ? ["user daemon service installed"] : []),
  ];
  const details = { mcpJsonPath, mcpJsonExists, mcpJsonRegistered, ...(mcpCommand ? { command: mcpCommand } : {}), trusted, serviceInstalled };
  if (activeModes.length) return check("mcp", "pass", `Registered via ${activeModes.join(", ")}`, { required: false, details });
  const summary = mcpJsonExists ? `${relMcp} has no "agenthaul" server entry and checkout is not trusted for global MCP.` : "Not registered in .mcp.json and checkout is not trusted for global MCP.";
  return check("mcp", "warn", summary, { details, fix: "Run `agenthaul mcp init` to register .mcp.json, or `agenthaul mcp trust` for global MCP." });
}

/** Run all diagnostic checks for `agenthaul doctor` and return a structured report. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const root = resolveRoot(cwd);
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? ((name: string) => localEnv(name, root));
  const configOutcome = await checkConfig(root, cwd, options);
  const credOutcome = checkCredentials(configOutcome.config, env, homeDir);
  const checks: DoctorCheck[] = [
    configOutcome.result,
    credOutcome.result,
    await checkReachability(configOutcome.config, options, credOutcome.secrets),
    checkCapabilities(configOutcome.config),
    checkLedger(configOutcome.config, root, options),
    checkMcp(root, homeDir, options),
  ];
  const count = (s: DoctorStatus) => checks.filter((c) => c.status === s).length;
  return {
    ok: checks.every((c) => c.status !== "fail" || !c.required),
    root,
    ...(configOutcome.configPath ? { configPath: configOutcome.configPath } : {}),
    checkedAt: new Date().toISOString(),
    summary: { pass: count("pass"), warn: count("warn"), fail: count("fail"), total: checks.length },
    checks,
  };
}

/** Render a human-readable aligned diagnostic table with concrete one-line Fix suggestions. */
export function formatDoctorReport(report: DoctorReport): string {
  const statusWidth = 6;
  const checkWidth = Math.max("CHECK".length, ...report.checks.map((c) => c.id.length));
  const indent = " ".repeat(statusWidth + 2 + checkWidth + 2);
  const lines = [`${"STATUS".padEnd(statusWidth)}  ${"CHECK".padEnd(checkWidth)}  DETAILS`];
  for (const c of report.checks) {
    lines.push(`${c.status.toUpperCase().padEnd(statusWidth)}  ${c.id.padEnd(checkWidth)}  ${c.summary}`);
    if (c.fix && c.status !== "pass") lines.push(`${indent}Fix: ${c.fix}`);
  }
  const { pass, warn, fail } = report.summary;
  lines.push("", `Doctor: ${pass} passed, ${warn} warning${warn === 1 ? "" : "s"}, ${fail} failed.`);
  return lines.join("\n");
}
