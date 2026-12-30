import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { getProviderCapabilities, validateConfigCapabilities, type CapabilityDiagnostic } from "./capabilities.js";
import { discoverConfig, loadConfigFile, validateConfig, type AgenthaulConfig } from "./config.js";
import { inspectDatabase, isDatabase, type DatabaseInspection } from "./core/database.js";
import { localEnv } from "./core/env.js";
import { errorMessage, tryParseJson } from "./core/json.js";
import { isPersistent, type MachineSpec, type PersistentSpec } from "./core/machine.js";
import { repoRoot } from "./core/proc.js";
import { isNotFound, ProviderError, type Provider } from "./core/provider.js";
import { normalizeMachineSpecs } from "./core/routing.js";
import { RunnerError, type BatchRunner } from "./core/runner.js";
import { projectUsagePolicy, readUsageLedger, resolveLedgerPath } from "./core/usage.js";
import { trustedConfig } from "./mcp/workspace.js";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  /** Stable check identifier (`config`, `credentials`, `reachability`, `capabilities`, `ledger`, `mcp`). */
  id: string;
  /** Short human-readable label. */
  name: string;
  status: DoctorStatus;
  /** When `true`, a `"fail"` status causes `agenthaul doctor` to exit non-zero. */
  required: boolean;
  /** Concise single-line outcome summary (never contains raw secrets). */
  summary: string;
  /** Structured check details for `--json` output (never contains raw secrets). */
  details?: Record<string, unknown>;
  /** Concrete one-line fix suggestion when a check fails or warns. */
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  root: string;
  configPath?: string;
  checkedAt: string;
  summary: {
    pass: number;
    warn: number;
    fail: number;
    total: number;
  };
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
  /** Explicit config path (`--config`). */
  configPath?: string;
  /** Working directory for discovery and relative paths. Default `process.cwd()`. */
  cwd?: string;
  /** Pre-loaded config object (bypasses disk import when provided; still schema-validated). */
  config?: AgenthaulConfig;
  /** Environment lookup override. Default `localEnv(name, root)`. */
  env?: (name: string) => string | undefined;
  /** Explicit usage ledger path override. */
  ledgerPath?: string;
  /** Per-provider reachability timeout in milliseconds. Default `5000`. */
  reachabilityTimeoutMs?: number;
  /** Skip network/provider reachability checks. Default `false`. */
  skipReachability?: boolean;
  /** Custom provider reachability probe override (primarily for deterministic unit tests). */
  probeProvider?: (target: ReachabilityTarget, timeoutMs: number) => Promise<ReachabilityProbeResult>;
  /** Override user home directory for `~/.modal.toml`, `~/.config/gh/hosts.yml`, and `~/.agenthaul/service.json`. */
  homeDir?: string;
  /** Override MCP checkout trust check (defaults to `trustedConfig`). */
  checkMcpTrust?: (root: string) => boolean;
}

const DEFAULT_REACHABILITY_TIMEOUT_MS = 5_000;

const EXPECTED_TABLES_BY_VERSION: Readonly<Record<number, readonly string[]>> = {
  1: ["imports", "usage", "active_sessions", "phone_timings", "daemons", "phones", "budgets"],
  2: ["imported_sessions"],
  3: ["job_units", "job_cleanups"],
  4: ["budget_reservations"],
};

const McpJsonSchema = z.record(z.string(), z.unknown());

/** Mask a secret so raw tokens are never logged or printed. */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length < 12) return "****";
  if (trimmed.length < 16) return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/** Scrub known secret values and common token/credential patterns from diagnostic messages. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const uniqueSecrets = [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@")
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, "$1 [redacted]")
    .replace(
      /\b((?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|AKIA[0-9A-Z]{16}|(?:sk|ak|as)-[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
}

async function withTimeout<T>(fn: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(fn);
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms checking ${label}.`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function displayPath(filePath: string, root: string): string {
  const rel = relative(root, filePath);
  if (rel && !rel.startsWith("..") && !rel.startsWith("/")) return rel;
  return filePath;
}

function resolveRoot(cwd: string): string {
  try {
    return repoRoot(cwd);
  } catch {
    return resolve(cwd);
  }
}

function configuredSections(config: AgenthaulConfig): string[] {
  const sections: string[] = [];
  if (config.workspace) sections.push("workspace");
  if (config.check) sections.push("check");
  if (config.run) sections.push("run");
  if (config.phone) sections.push("phone");
  if (config.ios) sections.push("ios");
  if (config.cache) sections.push("cache");
  if (config.sinks && Object.keys(config.sinks).length > 0) sections.push("sinks");
  if (config.tools && Object.keys(config.tools).length > 0) sections.push("tools");
  return sections;
}

function collectMachineSpecs(config: AgenthaulConfig): { section: string; spec: MachineSpec }[] {
  const out: { section: string; spec: MachineSpec }[] = [];
  if (config.check?.machine) {
    for (const spec of normalizeMachineSpecs(config.check.machine)) out.push({ section: "check", spec });
  }
  if (config.run?.machine) {
    for (const spec of normalizeMachineSpecs(config.run.machine)) out.push({ section: "run", spec });
  }
  if (config.workspace?.machine) {
    out.push({ section: "workspace", spec: config.workspace.machine });
  }
  if (config.phone?.machine) {
    out.push({ section: "phone", spec: config.phone.machine });
  }
  return out;
}

function collectBatchRunners(config: AgenthaulConfig): BatchRunner[] {
  const byName = new Map<string, BatchRunner>();
  if (config.ios?.runner) byName.set(config.ios.runner.name, config.ios.runner);
  if (config.ios?.runners) {
    for (const runner of Object.values(config.ios.runners)) {
      if (!byName.has(runner.name)) byName.set(runner.name, runner);
    }
  }
  return [...byName.values()];
}

function collectReachabilityTargets(config: AgenthaulConfig): ReachabilityTarget[] {
  const targets = new Map<string, ReachabilityTarget>();
  for (const { spec } of collectMachineSpecs(config)) {
    const key = `provider:${spec.provider.name}`;
    const existing = targets.get(key);
    if (!existing) {
      targets.set(key, {
        kind: "provider",
        name: spec.provider.name,
        provider: spec.provider,
        ...(isPersistent(spec) ? { persistentRef: spec.persistent } : {}),
      });
    } else if (!existing.persistentRef && isPersistent(spec)) {
      existing.persistentRef = spec.persistent;
    }
  }
  for (const runner of collectBatchRunners(config)) {
    const key = `runner:${runner.name}`;
    if (!targets.has(key)) {
      targets.set(key, { kind: "runner", name: runner.name, runner });
    }
  }
  return [...targets.values()];
}

async function checkConfig(
  root: string,
  cwd: string,
  options: DoctorOptions,
): Promise<{ check: DoctorCheck; config?: AgenthaulConfig; configPath?: string }> {
  if (options.config !== undefined) {
    const label = options.configPath ? displayPath(resolve(cwd, options.configPath), root) : "inline config";
    try {
      const validated = validateConfig(options.config, label, { silent: true, skipCapabilities: true });
      const sections = configuredSections(validated);
      return {
        config: validated,
        ...(options.configPath ? { configPath: resolve(cwd, options.configPath) } : {}),
        check: {
          id: "config",
          name: "Config",
          status: "pass",
          required: true,
          summary: `Valid config (${sections.length ? `sections: ${sections.join(", ")}` : "no sections configured"})`,
          details: {
            ...(options.configPath ? { path: resolve(cwd, options.configPath) } : {}),
            sections,
          },
        },
      };
    } catch (error) {
      const msg = redactSecrets(errorMessage(error));
      const hasUnknownKey = /Unrecognized keys?:/i.test(msg);
      return {
        ...(options.configPath ? { configPath: resolve(cwd, options.configPath) } : {}),
        check: {
          id: "config",
          name: "Config",
          status: "fail",
          required: true,
          summary: msg,
          details: {
            ...(options.configPath ? { path: resolve(cwd, options.configPath) } : {}),
            unknownKeys: hasUnknownKey,
          },
          fix: hasUnknownKey
            ? `Remove or rename the unrecognized key(s) in ${label} (see \`agenthaul help\`).`
            : `Fix the configuration validation error in ${label} and re-run \`agenthaul doctor\`.`,
        },
      };
    }
  }

  const file = options.configPath ? resolve(cwd, options.configPath) : discoverConfig(root);
  if (!file || !existsSync(file)) {
    const missingDesc = options.configPath
      ? `Config file not found: ${resolve(cwd, options.configPath)}`
      : `No agenthaul config found in ${root}`;
    return {
      ...(options.configPath ? { configPath: resolve(cwd, options.configPath) } : {}),
      check: {
        id: "config",
        name: "Config",
        status: "fail",
        required: true,
        summary: missingDesc,
        details: { root, searchedPath: options.configPath ? resolve(cwd, options.configPath) : null },
        fix: options.configPath
          ? "Check the --config path or run `agenthaul init` to create agenthaul.config.ts."
          : "Run `agenthaul init` to create agenthaul.config.ts, or pass --config <file>.",
      },
    };
  }

  const label = displayPath(file, root);
  try {
    const config = await loadConfigFile(file, root, {
      fresh: true,
      silent: true,
      skipCapabilities: true,
      sourceName: label,
    });
    const sections = configuredSections(config);
    return {
      config,
      configPath: file,
      check: {
        id: "config",
        name: "Config",
        status: "pass",
        required: true,
        summary: `Loaded ${label} (${sections.length ? `sections: ${sections.join(", ")}` : "no sections configured"})`,
        details: {
          path: file,
          relativePath: label,
          sections,
        },
      },
    };
  } catch (error) {
    const msg = redactSecrets(errorMessage(error));
    const hasUnknownKey = /Unrecognized keys?:/i.test(msg);
    const missingDefault = /has no default export/i.test(msg);
    const fix = hasUnknownKey
      ? `Remove or rename the unrecognized key(s) in ${label} (see \`agenthaul help\`).`
      : missingDefault
        ? `Export your config with \`export default defineConfig({ ... })\` in ${label}.`
        : `Fix the configuration error in ${label} and re-run \`agenthaul doctor\`.`;
    return {
      configPath: file,
      check: {
        id: "config",
        name: "Config",
        status: "fail",
        required: true,
        summary: msg,
        details: {
          path: file,
          relativePath: label,
          unknownKeys: hasUnknownKey,
        },
        fix,
      },
    };
  }
}

interface CredentialEntry {
  target: string;
  envVar?: string;
  present: boolean;
  required: boolean;
  masked?: string;
  source?: string;
  fix?: string;
}

function ghHostsPath(env: (name: string) => string | undefined, homeDir: string): string {
  const ghConfigDir =
    env("GH_CONFIG_DIR")?.trim() ||
    (env("XDG_CONFIG_HOME")?.trim() ? join(env("XDG_CONFIG_HOME")?.trim() ?? "", "gh") : undefined) ||
    join(homeDir, ".config", "gh");
  return join(ghConfigDir, "hosts.yml");
}

function checkCredentials(
  config: AgenthaulConfig | undefined,
  env: (name: string) => string | undefined,
  homeDir: string,
): { check: DoctorCheck; secrets: string[] } {
  const secrets: string[] = [];
  if (!config) {
    return {
      secrets,
      check: {
        id: "credentials",
        name: "Credentials",
        status: "warn",
        required: false,
        summary: "Skipped because config could not be loaded.",
        fix: "Fix the config check first so provider credentials can be verified.",
      },
    };
  }

  const readNonEmpty = (name: string, secret: boolean): string | undefined => {
    const val = env(name)?.trim();
    if (val && secret) secrets.push(val);
    return val || undefined;
  };

  const targets = collectReachabilityTargets(config);
  const entries: CredentialEntry[] = [];

  for (const target of targets) {
    switch (target.name) {
      case "instabox": {
        const val = readNonEmpty("INSTABOX_API_KEY", true);
        entries.push({
          target: "instabox",
          envVar: "INSTABOX_API_KEY",
          present: Boolean(val),
          required: true,
          ...(val ? { masked: maskSecret(val), source: "env" } : {}),
          ...(!val ? { fix: "Set INSTABOX_API_KEY in .env.local or your environment (https://instabox.sh)." } : {}),
        });
        break;
      }
      case "freestyle": {
        const val = readNonEmpty("FREESTYLE_API_KEY", true);
        entries.push({
          target: "freestyle",
          envVar: "FREESTYLE_API_KEY",
          present: Boolean(val),
          required: true,
          ...(val ? { masked: maskSecret(val), source: "env" } : {}),
          ...(!val ? { fix: "Set FREESTYLE_API_KEY in .env.local or your environment (https://freestyle.sh)." } : {}),
        });
        break;
      }
      case "modal": {
        const tokenId = readNonEmpty("MODAL_TOKEN_ID", true);
        const tokenSecret = readNonEmpty("MODAL_TOKEN_SECRET", true);
        const profilePath = join(homeDir, ".modal.toml");
        const hasProfile = existsSync(profilePath);
        if (tokenId && tokenSecret) {
          entries.push(
            { target: "modal", envVar: "MODAL_TOKEN_ID", present: true, required: true, masked: maskSecret(tokenId), source: "env" },
            { target: "modal", envVar: "MODAL_TOKEN_SECRET", present: true, required: true, masked: maskSecret(tokenSecret), source: "env" },
          );
        } else if (tokenId || tokenSecret) {
          entries.push(
            {
              target: "modal",
              envVar: "MODAL_TOKEN_ID",
              present: Boolean(tokenId),
              required: true,
              ...(tokenId ? { masked: maskSecret(tokenId), source: "env" } : { fix: "Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET in .env.local or run `modal token new`." }),
            },
            {
              target: "modal",
              envVar: "MODAL_TOKEN_SECRET",
              present: Boolean(tokenSecret),
              required: true,
              ...(tokenSecret ? { masked: maskSecret(tokenSecret), source: "env" } : { fix: "Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET in .env.local or run `modal token new`." }),
            },
          );
        } else if (hasProfile) {
          entries.push({
            target: "modal",
            present: true,
            required: true,
            source: "~/.modal.toml",
          });
        } else {
          entries.push({
            target: "modal",
            envVar: "MODAL_TOKEN_ID/MODAL_TOKEN_SECRET",
            present: false,
            required: true,
            fix: "Set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET in .env.local or run `modal token new`.",
          });
        }
        break;
      }
      case "codespaces":
      case "github-actions": {
        const ghToken = readNonEmpty("GITHUB_TOKEN", true);
        const cliToken = !ghToken ? readNonEmpty("GH_TOKEN", true) : undefined;
        const tokenVar = ghToken ? "GITHUB_TOKEN" : cliToken ? "GH_TOKEN" : undefined;
        const tokenVal = ghToken ?? cliToken;
        const hasGhHosts = existsSync(ghHostsPath(env, homeDir));
        if (tokenVal && tokenVar) {
          entries.push({
            target: target.name,
            envVar: tokenVar,
            present: true,
            required: true,
            masked: maskSecret(tokenVal),
            source: "env",
          });
        } else if (hasGhHosts) {
          entries.push({
            target: target.name,
            present: true,
            required: true,
            source: "gh CLI auth",
          });
        } else {
          entries.push({
            target: target.name,
            envVar: "GITHUB_TOKEN",
            present: false,
            required: true,
            fix: "Run `gh auth login` or set GITHUB_TOKEN / GH_TOKEN in .env.local.",
          });
        }
        break;
      }
      case "codemagic": {
        const appId = readNonEmpty("CODEMAGIC_APP_ID", false);
        const apiToken = readNonEmpty("CODEMAGIC_API_TOKEN", true);
        entries.push(
          {
            target: "codemagic",
            envVar: "CODEMAGIC_APP_ID",
            present: Boolean(appId),
            required: true,
            ...(appId ? { source: "env" } : { fix: "Set CODEMAGIC_APP_ID and CODEMAGIC_API_TOKEN in .env.local." }),
          },
          {
            target: "codemagic",
            envVar: "CODEMAGIC_API_TOKEN",
            present: Boolean(apiToken),
            required: true,
            ...(apiToken ? { masked: maskSecret(apiToken), source: "env" } : { fix: "Set CODEMAGIC_APP_ID and CODEMAGIC_API_TOKEN in .env.local." }),
          },
        );
        break;
      }
      case "ssh": {
        entries.push({
          target: "ssh",
          present: true,
          required: false,
          source: "SSH key/agent",
        });
        break;
      }
      default: {
        entries.push({
          target: target.name,
          present: true,
          required: false,
          source: "custom provider",
        });
        break;
      }
    }
  }

  if (config.cache) {
    const configToken = config.cache.token?.trim();
    if (configToken) secrets.push(configToken);
    const envToken = !configToken ? readNonEmpty("TURBO_TOKEN", true) : undefined;
    const token = configToken || envToken;
    if (!config.cache.allowAnonymous) {
      entries.push({
        target: "cache",
        envVar: "TURBO_TOKEN",
        present: Boolean(token),
        required: false,
        ...(token ? { masked: maskSecret(token), source: configToken ? "config" : "env" } : {}),
        ...(!token ? { fix: "Set TURBO_TOKEN in .env.local or enable cache.allowAnonymous." } : {}),
      });
    }
  }

  if (entries.length === 0) {
    return {
      secrets,
      check: {
        id: "credentials",
        name: "Credentials",
        status: "pass",
        required: false,
        summary: "No providers configured requiring credentials.",
        details: { credentials: [] },
      },
    };
  }

  const missingRequired = entries.filter((e) => e.required && !e.present);
  const missingOptional = entries.filter((e) => !e.required && !e.present);
  const formattedItems = entries.map((e) => {
    if (!e.present) return `${e.target}: ${e.envVar ?? "credentials"} missing`;
    if (e.envVar && e.masked) return `${e.target}: ${e.envVar} (${e.masked})`;
    if (e.envVar) return `${e.target}: ${e.envVar} set`;
    return `${e.target}: ${e.source ?? "configured"}`;
  });

  if (missingRequired.length > 0) {
    const firstFix = missingRequired.find((e) => e.fix)?.fix ?? "Set the missing provider credentials in .env.local or your environment.";
    return {
      secrets,
      check: {
        id: "credentials",
        name: "Credentials",
        status: "fail",
        required: true,
        summary: formattedItems.join("; "),
        details: { credentials: entries.map(({ fix: _fix, ...rest }) => rest) },
        fix: firstFix,
      },
    };
  }

  if (missingOptional.length > 0) {
    const firstFix = missingOptional.find((e) => e.fix)?.fix;
    return {
      secrets,
      check: {
        id: "credentials",
        name: "Credentials",
        status: "warn",
        required: false,
        summary: formattedItems.join("; "),
        details: { credentials: entries.map(({ fix: _fix, ...rest }) => rest) },
        ...(firstFix ? { fix: firstFix } : {}),
      },
    };
  }

  return {
    secrets,
    check: {
      id: "credentials",
      name: "Credentials",
      status: "pass",
      required: true,
      summary: formattedItems.join("; "),
      details: { credentials: entries.map(({ fix: _fix, ...rest }) => rest) },
    },
  };
}

async function defaultProbeTarget(target: ReachabilityTarget, timeoutMs: number): Promise<ReachabilityProbeResult> {
  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);

  if (target.kind === "provider" && target.provider) {
    const provider = target.provider;
    const listFn = provider.list;
    if (typeof listFn === "function") {
      try {
        const machines = await withTimeout(() => listFn(), timeoutMs, provider.name);
        return {
          ok: true,
          latencyMs: elapsed(),
          method: "list",
          message: `reachable (${machines.length} machine${machines.length === 1 ? "" : "s"})`,
        };
      } catch (error) {
        if (!(error instanceof ProviderError && error.code === "unsupported")) {
          return {
            ok: false,
            latencyMs: elapsed(),
            method: "list",
            error: errorMessage(error),
          };
        }
      }
    }

    const ref = target.persistentRef ?? { id: "__agenthaul_doctor_probe__" };
    try {
      const info = await withTimeout(() => provider.lookup(ref), timeoutMs, provider.name);
      return {
        ok: true,
        latencyMs: elapsed(),
        method: "lookup",
        message: `reachable (${info.state})`,
      };
    } catch (error) {
      if (isNotFound(error)) {
        return {
          ok: true,
          latencyMs: elapsed(),
          method: "lookup",
          message: target.persistentRef ? "reachable (persistent machine not created yet)" : "reachable",
        };
      }
      return {
        ok: false,
        latencyMs: elapsed(),
        method: "lookup",
        error: errorMessage(error),
      };
    }
  }

  if (target.kind === "runner" && target.runner) {
    const runner = target.runner;
    try {
      await withTimeout(() => runner.status("0"), timeoutMs, runner.name);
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
  if (!config) {
    return {
      id: "reachability",
      name: "Reachability",
      status: "warn",
      required: false,
      summary: "Skipped because config could not be loaded.",
      fix: "Fix the config check first so provider reachability can be verified.",
    };
  }
  if (options.skipReachability) {
    return {
      id: "reachability",
      name: "Reachability",
      status: "warn",
      required: false,
      summary: "Skipped (reachability checks disabled).",
    };
  }

  const targets = collectReachabilityTargets(config);
  if (targets.length === 0) {
    return {
      id: "reachability",
      name: "Reachability",
      status: "warn",
      required: false,
      summary: "No providers or runners configured to probe.",
      fix: "Configure at least one provider (check, run, workspace, phone, or ios) in agenthaul.config.ts.",
    };
  }

  const timeoutMs = options.reachabilityTimeoutMs ?? DEFAULT_REACHABILITY_TIMEOUT_MS;
  const probeFn = options.probeProvider ?? defaultProbeTarget;

  const results = await Promise.all(
    targets.map(async (target) => {
      const started = Date.now();
      try {
        const res = await withTimeout(() => probeFn(target, timeoutMs), timeoutMs, target.name);
        return {
          name: target.name,
          kind: target.kind,
          ok: res.ok,
          latencyMs: res.latencyMs,
          ...(res.method ? { method: res.method } : {}),
          ...(res.message ? { message: redactSecrets(res.message, secrets) } : {}),
          ...(res.error ? { error: redactSecrets(res.error, secrets) } : {}),
        };
      } catch (error) {
        return {
          name: target.name,
          kind: target.kind,
          ok: false,
          latencyMs: Math.max(0, Date.now() - started),
          error: redactSecrets(errorMessage(error), secrets),
        };
      }
    }),
  );

  const failed = results.filter((r) => !r.ok);
  const parts = results.map((r) =>
    r.ok ? `${r.name} ok (${r.latencyMs}ms)` : `${r.name} failed (${r.error ?? "unreachable"})`,
  );

  if (failed.length > 0) {
    const names = failed.map((r) => r.name).join(", ");
    const timedOut = failed.some((r) => /timed?\s*out/i.test(r.error ?? ""));
    return {
      id: "reachability",
      name: "Reachability",
      status: "fail",
      required: true,
      summary: parts.join("; "),
      details: { timeoutMs, targets: results },
      fix: timedOut
        ? `Check network connectivity, proxy/firewall rules, or provider status for ${names}.`
        : `Verify credentials, endpoint configuration, and network access for ${names}.`,
    };
  }

  return {
    id: "reachability",
    name: "Reachability",
    status: "pass",
    required: true,
    summary: parts.join("; "),
    details: { timeoutMs, targets: results },
  };
}

function checkCapabilities(config: AgenthaulConfig | undefined): DoctorCheck {
  if (!config) {
    return {
      id: "capabilities",
      name: "Capabilities",
      status: "warn",
      required: false,
      summary: "Skipped because config could not be loaded.",
      fix: "Fix the config check first so workload capabilities can be verified.",
    };
  }

  const workloads: { section: string; providers: string[]; capabilities: Record<string, unknown> }[] = [];
  const addMachineSection = (section: string, specs: readonly MachineSpec[]) => {
    const names = [...new Set(specs.map((s) => s.provider.name))];
    const caps: Record<string, unknown> = {};
    for (const spec of specs) {
      if (!(spec.provider.name in caps)) caps[spec.provider.name] = getProviderCapabilities(spec.provider);
    }
    workloads.push({ section, providers: names, capabilities: caps });
  };

  if (config.check?.machine) addMachineSection("check", normalizeMachineSpecs(config.check.machine));
  if (config.run?.machine) addMachineSection("run", normalizeMachineSpecs(config.run.machine));
  if (config.workspace?.machine) addMachineSection("workspace", [config.workspace.machine]);
  if (config.phone?.machine) addMachineSection("phone", [config.phone.machine]);
  if (config.ios) {
    const runners = collectBatchRunners(config).map((r) => r.name);
    workloads.push({ section: "ios", providers: runners, capabilities: {} });
  }

  const { errors, warnings } = validateConfigCapabilities(config);
  const formatDiag = (d: CapabilityDiagnostic) => `${d.path}: ${d.message}`;

  if (errors.length > 0) {
    const first = errors[0];
    return {
      id: "capabilities",
      name: "Capabilities",
      status: "fail",
      required: true,
      summary: errors.map(formatDiag).join("; "),
      details: { workloads, errors, warnings },
      fix: first?.suggestion ?? "Update the configured provider or workload options in agenthaul.config.ts.",
    };
  }

  if (warnings.length > 0) {
    const first = warnings[0];
    return {
      id: "capabilities",
      name: "Capabilities",
      status: "warn",
      required: false,
      summary: warnings.map(formatDiag).join("; "),
      details: { workloads, errors, warnings },
      ...(first?.suggestion ? { fix: first.suggestion } : {}),
    };
  }

  if (workloads.length === 0) {
    return {
      id: "capabilities",
      name: "Capabilities",
      status: "warn",
      required: false,
      summary: "No workloads configured (check, run, workspace, phone, or ios).",
      details: { workloads, errors, warnings },
      fix: "Add a workload section in agenthaul.config.ts or run `agenthaul init`.",
    };
  }

  const bindingList = workloads.map((w) => `${w.section}: ${w.providers.join("/")}`).join(", ");
  return {
    id: "capabilities",
    name: "Capabilities",
    status: "pass",
    required: true,
    summary: `All ${workloads.length} configured workload(s) match provider capabilities (${bindingList})`,
    details: { workloads, errors, warnings },
  };
}

function nearestExistingDir(targetPath: string): string {
  let dir = dirname(resolve(targetPath));
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dir;
}

function isWritableDir(dir: string): { ok: boolean; error?: string } {
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return { ok: false, error: `${dir} is not a directory` };
    accessSync(dir, constants.R_OK | constants.W_OK);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function expectedTablesForVersion(version: number): string[] {
  const tables: string[] = [];
  for (let v = 1; v <= version; v++) {
    const list = EXPECTED_TABLES_BY_VERSION[v];
    if (list) tables.push(...list);
  }
  return tables;
}

function checkLedger(
  config: AgenthaulConfig | undefined,
  root: string,
  options: DoctorOptions,
): DoctorCheck {
  const configuredPath = options.ledgerPath
    ? resolve(options.cwd ?? process.cwd(), options.ledgerPath)
    : config?.usage?.ledgerPath
      ? projectUsagePolicy(config.usage, root).ledgerPath
      : undefined;
  const ledgerPath = resolveLedgerPath(configuredPath);

  if (!ledgerPath) {
    return {
      id: "ledger",
      name: "Ledger",
      status: "warn",
      required: false,
      summary: "Usage ledger is disabled via AGENTHAUL_USAGE_LEDGER.",
      details: { disabled: true },
      fix: "Unset AGENTHAUL_USAGE_LEDGER to re-enable local SQLite storage and usage tracking.",
    };
  }

  const resolved = resolve(ledgerPath);
  if (!isDatabase(resolved)) {
    if (!existsSync(resolved)) {
      const parentDir = nearestExistingDir(resolved);
      const writable = isWritableDir(parentDir);
      if (!writable.ok) {
        return {
          id: "ledger",
          name: "Ledger",
          status: "fail",
          required: true,
          summary: `Ledger directory is not writable (${parentDir}): ${writable.error ?? "permission denied"}`,
          details: { path: resolved, kind: "jsonl", exists: false, parentDir },
          fix: `Make ${parentDir} writable or set usage.ledgerPath to a writable .db path.`,
        };
      }
      return {
        id: "ledger",
        name: "Ledger",
        status: "pass",
        required: true,
        summary: `Legacy JSONL ledger not yet created (${resolved}; parent directory writable)`,
        details: { path: resolved, kind: "jsonl", exists: false },
      };
    }

    try {
      accessSync(resolved, constants.R_OK);
      const { records, skippedLines } = readUsageLedger(resolved);
      if (skippedLines > 0) {
        return {
          id: "ledger",
          name: "Ledger",
          status: "warn",
          required: false,
          summary: `Legacy JSONL ledger readable (${records.length} record(s), ${skippedLines} malformed line(s))`,
          details: { path: resolved, kind: "jsonl", records: records.length, skippedLines },
          fix: `Clean malformed JSONL lines in ${resolved} or switch to the default SQLite ledger (~/.agenthaul/agenthaul.db).`,
        };
      }
      return {
        id: "ledger",
        name: "Ledger",
        status: "pass",
        required: true,
        summary: `Legacy JSONL ledger OK (${resolved}, ${records.length} record(s))`,
        details: { path: resolved, kind: "jsonl", records: records.length, skippedLines: 0 },
      };
    } catch (error) {
      return {
        id: "ledger",
        name: "Ledger",
        status: "fail",
        required: true,
        summary: `Ledger file is unreadable (${resolved}): ${errorMessage(error)}`,
        details: { path: resolved, kind: "jsonl", exists: true },
        fix: `Fix permissions on ${resolved} or point usage.ledgerPath to a writable .db file.`,
      };
    }
  }

  const inspection: DatabaseInspection = inspectDatabase(resolved);
  if (!inspection.exists) {
    const parentDir = nearestExistingDir(resolved);
    const writable = isWritableDir(parentDir);
    if (!writable.ok) {
      return {
        id: "ledger",
        name: "Ledger",
        status: "fail",
        required: true,
        summary: `SQLite ledger directory is not writable (${parentDir}): ${writable.error ?? "permission denied"}`,
        details: { path: resolved, kind: "sqlite", exists: false, parentDir },
        fix: `Make ${parentDir} writable or set usage.ledgerPath to a writable .db path.`,
      };
    }
    return {
      id: "ledger",
      name: "Ledger",
      status: "pass",
      required: true,
      summary: `SQLite ledger not yet initialized (${resolved}; parent directory writable)`,
      details: { path: resolved, kind: "sqlite", exists: false, parentDir },
    };
  }

  if (!inspection.readable) {
    return {
      id: "ledger",
      name: "Ledger",
      status: "fail",
      required: true,
      summary: `SQLite ledger unreadable or invalid (${resolved}): ${inspection.error ?? "unknown error"}`,
      details: { path: resolved, kind: "sqlite", ...inspection },
      fix: `Back up and remove the corrupted database at ${resolved} so Agenthaul can recreate it.`,
    };
  }

  if (!inspection.integrityOk) {
    return {
      id: "ledger",
      name: "Ledger",
      status: "fail",
      required: true,
      summary: `SQLite integrity check failed (${resolved}): ${inspection.integrityMessages.join("; ") || "corrupt"}`,
      details: { path: resolved, kind: "sqlite", ...inspection },
      fix: `Back up and remove the corrupted SQLite database at ${resolved}, then re-run \`agenthaul doctor\`.`,
    };
  }

  if (!inspection.validApplicationId) {
    if (inspection.applicationId === 0 && inspection.tables.length === 0 && (inspection.schemaVersion ?? 0) === 0) {
      return {
        id: "ledger",
        name: "Ledger",
        status: "warn",
        required: false,
        summary: `SQLite file at ${resolved} is empty and uninitialized (will initialize on first write).`,
        details: { path: resolved, kind: "sqlite", ...inspection },
        fix: "Run `agenthaul usage` to initialize the SQLite ledger schema.",
      };
    }
    return {
      id: "ledger",
      name: "Ledger",
      status: "fail",
      required: true,
      summary: `File at ${resolved} is not an Agenthaul database (application_id=${inspection.applicationId ?? "unknown"}).`,
      details: { path: resolved, kind: "sqlite", ...inspection },
      fix: "Point usage.ledgerPath to a dedicated Agenthaul .db file (default: ~/.agenthaul/agenthaul.db).",
    };
  }

  const version = inspection.schemaVersion;
  if (version === undefined || version < 1 || version > inspection.expectedSchemaVersion) {
    return {
      id: "ledger",
      name: "Ledger",
      status: "fail",
      required: true,
      summary: `Unsupported SQLite schema version (${version ?? "unknown"}; expected 1..${inspection.expectedSchemaVersion}) at ${resolved}.`,
      details: { path: resolved, kind: "sqlite", ...inspection },
      fix: "Upgrade agenthaul or point usage.ledgerPath to a compatible database file.",
    };
  }

  const tableSet = new Set(inspection.tables);
  const missingTables = expectedTablesForVersion(version).filter((t) => !tableSet.has(t));
  if (missingTables.length > 0) {
    return {
      id: "ledger",
      name: "Ledger",
      status: "fail",
      required: true,
      summary: `SQLite schema is incomplete at ${resolved} (missing table(s): ${missingTables.join(", ")}).`,
      details: { path: resolved, kind: "sqlite", ...inspection, missingTables },
      fix: `Back up and recreate the database at ${resolved} so Agenthaul can rebuild its schema.`,
    };
  }

  const notes: string[] = [];
  if (inspection.journalMode?.toLowerCase() !== "wal") {
    notes.push(`journal_mode is "${inspection.journalMode ?? "unknown"}" (expected "wal")`);
  }
  if (version < inspection.expectedSchemaVersion) {
    notes.push(`schema v${version} will auto-migrate to v${inspection.expectedSchemaVersion} on next write`);
  }

  if (notes.length > 0) {
    return {
      id: "ledger",
      name: "Ledger",
      status: "warn",
      required: false,
      summary: `SQLite readable and intact (${resolved}): ${notes.join("; ")}`,
      details: { path: resolved, kind: "sqlite", ...inspection },
      fix: "Run `agenthaul usage` to apply WAL mode and schema migrations.",
    };
  }

  return {
    id: "ledger",
    name: "Ledger",
    status: "pass",
    required: true,
    summary: `SQLite OK (${resolved}, WAL, schema v${version}, integrity ok)`,
    details: { path: resolved, kind: "sqlite", ...inspection },
  };
}

function checkMcp(root: string, homeDir: string, options: DoctorOptions): DoctorCheck {
  const mcpJsonPath = join(root, ".mcp.json");
  const mcpJsonExists = existsSync(mcpJsonPath);
  let mcpJsonRegistered = false;
  let mcpCommand: string | undefined;

  if (mcpJsonExists) {
    let rawText: string;
    try {
      rawText = readFileSync(mcpJsonPath, "utf8");
    } catch (error) {
      return {
        id: "mcp",
        name: "MCP",
        status: "fail",
        required: true,
        summary: `Could not read ${displayPath(mcpJsonPath, root)}: ${errorMessage(error)}`,
        details: { mcpJsonPath, mcpJsonExists: true },
        fix: `Fix file permissions on ${displayPath(mcpJsonPath, root)} or run \`agenthaul mcp init --force\`.`,
      };
    }

    const parsed = tryParseJson(rawText, McpJsonSchema);
    if (!parsed) {
      return {
        id: "mcp",
        name: "MCP",
        status: "fail",
        required: true,
        summary: `Invalid JSON in ${displayPath(mcpJsonPath, root)}.`,
        details: { mcpJsonPath, mcpJsonExists: true, validJson: false },
        fix: `Fix JSON syntax in ${displayPath(mcpJsonPath, root)} or run \`agenthaul mcp init --force\`.`,
      };
    }

    const servers = McpJsonSchema.safeParse(parsed.mcpServers).data;
    const entry = servers ? McpJsonSchema.safeParse(servers.agenthaul).data : undefined;
    if (entry && typeof entry.command === "string" && entry.command.trim().length > 0) {
      mcpJsonRegistered = true;
      const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
      mcpCommand = [entry.command, ...args].join(" ");
    }
  }

  const trusted = options.checkMcpTrust ? options.checkMcpTrust(root) : Boolean(trustedConfig(root));
  const servicePath = join(homeDir, ".agenthaul", "service.json");
  const serviceInstalled = existsSync(servicePath);

  const activeModes: string[] = [];
  if (mcpJsonRegistered) activeModes.push(`.mcp.json (${mcpCommand ?? "agenthaul"})`);
  if (trusted) activeModes.push("global checkout trusted");
  if (serviceInstalled) activeModes.push("user daemon service installed");

  if (activeModes.length > 0) {
    return {
      id: "mcp",
      name: "MCP",
      status: "pass",
      required: false,
      summary: `Registered via ${activeModes.join(", ")}`,
      details: {
        mcpJsonPath,
        mcpJsonExists,
        mcpJsonRegistered,
        ...(mcpCommand ? { command: mcpCommand } : {}),
        trusted,
        serviceInstalled,
      },
    };
  }

  return {
    id: "mcp",
    name: "MCP",
    status: "warn",
    required: false,
    summary: mcpJsonExists
      ? `${displayPath(mcpJsonPath, root)} has no "agenthaul" server entry and checkout is not trusted for global MCP.`
      : "Not registered in .mcp.json and checkout is not trusted for global MCP.",
    details: {
      mcpJsonPath,
      mcpJsonExists,
      mcpJsonRegistered: false,
      trusted: false,
      serviceInstalled: false,
    },
    fix: "Run `agenthaul mcp init` to register .mcp.json, or `agenthaul mcp trust` for global MCP.",
  };
}

/** Run all diagnostic checks for `agenthaul doctor` and return a structured report. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const root = resolveRoot(cwd);
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? ((name: string) => localEnv(name, root));

  const configOutcome = await checkConfig(root, cwd, options);
  const credOutcome = checkCredentials(configOutcome.config, env, homeDir);
  const reachabilityCheck = await checkReachability(configOutcome.config, options, credOutcome.secrets);
  const capabilitiesCheck = checkCapabilities(configOutcome.config);
  const ledgerCheck = checkLedger(configOutcome.config, root, options);
  const mcpCheck = checkMcp(root, homeDir, options);

  const checks: DoctorCheck[] = [
    configOutcome.check,
    credOutcome.check,
    reachabilityCheck,
    capabilitiesCheck,
    ledgerCheck,
    mcpCheck,
  ];

  const pass = checks.filter((c) => c.status === "pass").length;
  const warn = checks.filter((c) => c.status === "warn").length;
  const fail = checks.filter((c) => c.status === "fail").length;
  const ok = checks.every((c) => c.status !== "fail" || !c.required);

  return {
    ok,
    root,
    ...(configOutcome.configPath ? { configPath: configOutcome.configPath } : {}),
    checkedAt: new Date().toISOString(),
    summary: { pass, warn, fail, total: checks.length },
    checks,
  };
}

/** Render a human-readable aligned diagnostic table with concrete one-line Fix suggestions. */
export function formatDoctorReport(report: DoctorReport): string {
  const statusLabel: Record<DoctorStatus, string> = {
    pass: "PASS",
    warn: "WARN",
    fail: "FAIL",
  };
  const statusWidth = Math.max("STATUS".length, 4);
  const checkWidth = Math.max("CHECK".length, ...report.checks.map((c) => c.id.length));
  const indent = " ".repeat(statusWidth + 2 + checkWidth + 2);

  const lines: string[] = [
    `${"STATUS".padEnd(statusWidth)}  ${"CHECK".padEnd(checkWidth)}  DETAILS`,
  ];

  for (const check of report.checks) {
    lines.push(`${statusLabel[check.status].padEnd(statusWidth)}  ${check.id.padEnd(checkWidth)}  ${check.summary}`);
    if (check.fix && (check.status === "fail" || check.status === "warn")) {
      lines.push(`${indent}Fix: ${check.fix}`);
    }
  }

  const { pass, warn, fail } = report.summary;
  lines.push(
    "",
    `Doctor: ${pass} passed, ${warn} warning${warn === 1 ? "" : "s"}, ${fail} failed.`,
  );

  return lines.join("\n");
}
