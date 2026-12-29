import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PROVIDER_CAPABILITIES, validateConfigCapabilities, validateGpuOption } from "../capabilities.js";
import { discoverConfig, loadConfigFile, makeCtx, validateConfigSource, type AgenthaulConfig, type Ctx } from "../config.js";
import { raceAbort, raceResource } from "../core/abort.js";
import { localEnv } from "../core/env.js";
import { errorMessage } from "../core/json.js";
import { log as defaultLog } from "../core/log.js";
import { acquire } from "../core/machine.js";
import { normalizeMachineSpecs } from "../core/routing.js";
import { projectUsagePolicy, withUsagePolicy } from "../core/usage.js";
import { probe } from "../core/probe.js";
import { git, runLocal } from "../core/proc.js";
import { iosCheck, iosInit } from "../presets/ios.js";
import { runRemote } from "../presets/run.js";
import { workspace } from "../presets/workspace.js";
import {
  detectRepoDefaults,
  INIT_PROVIDERS,
  parseSshHostSpec,
  resolveProviderOption,
  type ConfigFormat,
  type ConfigImportMode,
  type ConfigSection,
  type InitPresetId,
  type InitProviderId,
  type ProviderCatalogEntry,
  type RepoDefaults,
} from "./catalog.js";
import { detectExistingImportMode, extendConfigSource, generateConfigSource, type InitSelection } from "./codegen.js";
import { checkAndProtectGitignore, writeEnvVars, type GitignoreResult } from "./env-file.js";
import { createPrompter, type PromptIO } from "./prompt.js";

export type InitRerunMode = "keep" | "extend" | "overwrite";

export interface InitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  io?: PromptIO;
  /** Override TTY detection (primarily for interactive tests using PassThrough streams). */
  interactive?: boolean;
  nonInteractive?: boolean;
  yes?: boolean;
  force?: boolean;
  mode?: string;
  provider?: string;
  preset?: string;
  section?: string;
  format?: string;
  configPath?: string;
  envFile?: string;
  machine?: string;
  template?: string;
  repo?: string;
  machineType?: string;
  image?: string;
  gpu?: string;
  host?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  snapshot?: string;
  setup?: string;
  steps?: Record<string, string>;
  /** Persist env-provided keys into `.env.local` as well as newly prompted keys. */
  writeEnv?: boolean;
  /** Explicit override for running the first smoke test (`true` = always, `false` = skip). */
  run?: boolean;
  /** Disable automatic `.gitignore` entry addition. */
  noGitignore?: boolean;
  /** Abort signal forwarded to prompts and first-run smoke checks for clean Ctrl-C cleanup. */
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Injectable `gh auth status` checker for tests. */
  checkGhAuth?: () => boolean;
  /** Injectable check for an existing `~/.modal.toml` profile. */
  hasModalProfile?: () => boolean;
  /** Injectable first-run smoke check runner for tests. */
  firstRun?: (
    config: AgenthaulConfig,
    ctx: Ctx,
    section: ConfigSection,
    meta: { isGitRepo: boolean; scaffoldedWorkflows: string[] },
  ) => Promise<InitFirstRunResult>;
}

export interface InitFirstRunResult {
  status: "ok" | "failed" | "skipped";
  summary: string;
  error?: string;
}

export interface InitResult {
  status: "created" | "extended" | "kept" | "overwritten";
  mode: InitRerunMode | "create";
  configPath: string;
  provider?: InitProviderId;
  preset?: InitPresetId;
  section?: ConfigSection;
  extraSections: ConfigSection[];
  importMode?: ConfigImportMode;
  envFile?: string;
  envKeysWritten: string[];
  gitignore?: GitignoreResult;
  workflowFiles: string[];
  warnings: string[];
  firstRun: InitFirstRunResult;
  nextCommands: string[];
}

const VALID_MODES = new Set<InitRerunMode>(["keep", "extend", "overwrite"]);
const VALID_SECTIONS = new Set<ConfigSection>(["check", "run", "phone", "ios", "workspace"]);
const VALID_FORMATS = new Set<ConfigFormat>(["auto", "ts", "mjs"]);

function defaultCheckGhAuth(): boolean {
  try {
    return runLocal("gh", ["auth", "status"]).code === 0;
  } catch {
    return false;
  }
}

function defaultHasModalProfile(): boolean {
  return existsSync(join(homedir(), ".modal.toml"));
}

function parseMode(raw: string): InitRerunMode {
  const value = raw.trim().toLowerCase() as InitRerunMode;
  if (!VALID_MODES.has(value)) {
    throw new Error(`Invalid --mode "${raw}". Use keep, extend, or overwrite.`);
  }
  return value;
}

function parseSection(raw: string): ConfigSection {
  const value = raw.trim().toLowerCase() as ConfigSection;
  if (!VALID_SECTIONS.has(value)) {
    throw new Error(`Invalid --section "${raw}". Use check, run, phone, ios, or workspace.`);
  }
  return value;
}

function parseFormat(raw: string | undefined): ConfigFormat {
  if (!raw) return "auto";
  const value = raw.trim().toLowerCase() as ConfigFormat;
  if (!VALID_FORMATS.has(value)) {
    throw new Error(`Invalid --format "${raw}". Use auto, ts, or mjs.`);
  }
  return value;
}

function configuredSections(config: AgenthaulConfig): ConfigSection[] {
  const out: ConfigSection[] = [];
  if (config.workspace) out.push("workspace");
  if (config.check) out.push("check");
  if (config.run) out.push("run");
  if (config.phone) out.push("phone");
  if (config.ios) out.push("ios");
  return out;
}

function cliPrefix(defaults: RepoDefaults): string {
  if (defaults.importMode === "standalone") return "npx agenthaul";
  return defaults.isBun ? "bunx agenthaul" : "npx agenthaul";
}

function buildNextCommands(
  defaults: RepoDefaults,
  section: ConfigSection | undefined,
  extraSections: readonly ConfigSection[],
  provider: InitProviderId | undefined,
  workflowFiles: readonly string[],
): string[] {
  const bin = cliPrefix(defaults);
  const commands: string[] = [];
  if (section === "ios") {
    if (workflowFiles.length > 0) {
      commands.push(`git add ${workflowFiles.join(" ")} && git commit -m "ci: add agenthaul ios workflow" && git push`);
    }
    commands.push(`${bin} ios check`);
    commands.push(`${bin} ios run --url exp://... --out ios-shots`);
  } else if (section === "phone") {
    if (provider === "ssh") commands.push(`${bin} probe phone`);
    commands.push(`${bin} phone up`);
    commands.push(`${bin} phone verify .maestro/smoke.yaml`);
  } else if (section === "workspace") {
    commands.push(`${bin} workspace status`);
    commands.push(`${bin} workspace up`);
  } else if (section === "run") {
    commands.push(`${bin} run -- echo "hello from agenthaul"`);
    commands.push(`${bin} probe run`);
  } else if (section === "check") {
    commands.push(`${bin} check`);
    commands.push(`${bin} probe check`);
    if (extraSections.includes("workspace")) commands.push(`${bin} workspace status`);
  }
  return commands;
}

async function performFirstRun(
  config: AgenthaulConfig,
  ctx: Ctx,
  section: ConfigSection,
  meta: { isGitRepo: boolean; scaffoldedWorkflows: string[] },
  writeLog: (message: string) => void = defaultLog,
  signal?: AbortSignal,
): Promise<InitFirstRunResult> {
  signal?.throwIfAborted();

  if (section === "ios") {
    if (meta.scaffoldedWorkflows.length > 0) {
      return {
        status: "skipped",
        summary: "Commit and push the generated CI workflow file(s) before running `agenthaul ios check`.",
      };
    }
    if (!config.ios) return { status: "skipped", summary: "No iOS section configured." };
    const firstStep = Object.keys(config.ios.checks ?? {})[0];
    const r = await iosCheck(config.ios, ctx, firstStep ? [firstStep] : [], {
      ...(config.sync !== undefined ? { sync: config.sync } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return r.ok
      ? { status: "ok", summary: "iOS runner check completed successfully." }
      : { status: "failed", summary: "iOS runner check failed.", error: "iOS runner check exited non-zero." };
  }

  if (section === "phone") {
    if (!config.phone) return { status: "skipped", summary: "No phone section configured." };
    const machine = await raceResource(
      acquire(config.phone.machine, "init-probe"),
      signal,
      (m) => (m.owned ? m.destroy().catch(() => undefined) : m.close()),
    );
    try {
      const caps = await raceAbort(probe(machine), signal);
      if (caps.kvm === "absent") {
        return {
          status: "failed",
          summary: `Probed ${machine.provider.name} (${machine.id}): /dev/kvm is absent.`,
          error: "Host does not expose /dev/kvm, which is required for the Android emulator.",
        };
      }
      return {
        status: "ok",
        summary: `Probed ${machine.provider.name} (${machine.id}): kvm=${caps.kvm}, ${caps.cpus} vCPU, ${caps.memMiB} MiB RAM, ${caps.diskFreeGiB} GiB free.`,
      };
    } finally {
      await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
    }
  }

  if (section === "workspace") {
    if (!config.workspace) return { status: "skipped", summary: "No workspace section configured." };
    const info = await workspace(config.workspace, "status", signal);
    return { status: "ok", summary: `Workspace ${info.id} is ${info.state}.` };
  }

  const spec = section === "run" ? (config.run?.machine ?? config.check?.machine) : config.check?.machine;
  if (!spec) return { status: "skipped", summary: `No ${section} machine configured.` };

  if (meta.isGitRepo) {
    let providerName = normalizeMachineSpecs(spec)[0]?.provider.name ?? "remote";
    const code = await runRemote(spec, ctx, {
      command: "echo 'agenthaul ready' && uname -srm",
      timeoutMinutes: 5,
      ...(config.sync !== undefined ? { sync: config.sync } : {}),
      ...(signal !== undefined ? { signal } : {}),
      onLine: (line) => writeLog(line),
      onMachine: (m) => {
        providerName = m.provider.name;
      },
    });
    return code === 0
      ? { status: "ok", summary: `First remote run succeeded on ${providerName}.` }
      : { status: "failed", summary: `First remote run failed on ${providerName} (exit ${code}).`, error: `Remote command exited ${code}.` };
  }

  const machine = await raceResource(
    acquire(spec, "init-smoke"),
    signal,
    (m) => (m.owned ? m.destroy().catch(() => undefined) : m.close()),
  );
  try {
    const out = (await raceAbort(machine.must("echo 'agenthaul ready' && uname -srm"), signal)).trim();
    return { status: "ok", summary: `First remote run succeeded on ${machine.provider.name}: ${out}` };
  } finally {
    await (machine.owned ? machine.destroy().catch(() => undefined) : machine.close());
  }
}

function precheckCapabilities(
  entry: ProviderCatalogEntry,
  preset: InitPresetId,
  options: { gpu?: string; machine?: string; section?: ConfigSection },
): void {
  const caps = PROVIDER_CAPABILITIES[entry.id];

  if (preset === "t3os" && entry.id !== "instabox") {
    throw new Error(`Preset "t3os" is only available for Instabox, not "${entry.id}".`);
  }
  if (preset === "ios" && entry.kind !== "runner") {
    throw new Error(`Preset "ios" requires a batch CI runner (github-actions or codemagic), not "${entry.id}".`);
  }
  if (preset === "phone") {
    if (entry.kind === "runner") {
      throw new Error(`Preset "phone" requires a KVM machine provider (freestyle or ssh), not runner "${entry.id}".`);
    }
    if (caps?.kvm === false) {
      throw new Error(
        `Provider "${entry.id}" does not support KVM (/dev/kvm), which is required for the Android emulator. Use Freestyle (--provider freestyle) or SSH (--provider ssh) with /dev/kvm.`,
      );
    }
  }
  if (options.section === "phone" && caps?.kvm === false) {
    throw new Error(
      `Provider "${entry.id}" does not support KVM (/dev/kvm), which is required for the Android emulator. Use Freestyle or SSH with /dev/kvm.`,
    );
  }
  if (options.gpu !== undefined) {
    const diag = validateGpuOption(entry.id, options.gpu);
    if (diag?.level === "error") {
      throw new Error(`${diag.message}${diag.suggestion ? ` ${diag.suggestion}` : ""}`);
    }
  }
  if (options.machine !== undefined && caps?.persistent === false) {
    throw new Error(
      `Provider "${entry.id}" does not support persistent machines (terminated sandboxes cannot be restarted). Omit --machine to use ephemeral sandboxes with persistent Volumes.`,
    );
  }
}

function resolveTargetSection(
  entry: ProviderCatalogEntry,
  presetId: InitPresetId,
  mode: InitRerunMode | "create",
  existingSections: readonly ConfigSection[],
  explicitSection?: ConfigSection,
  hasMachine?: boolean,
): { section: ConfigSection; extraSections: ConfigSection[] } {
  const presetSpec = entry.presets.find((p) => p.id === presetId);
  if (!presetSpec) {
    const valid = entry.presets.map((p) => p.id).join(", ");
    throw new Error(`Invalid preset "${presetId}" for provider "${entry.id}". Valid presets: ${valid}.`);
  }

  let section: ConfigSection = explicitSection ?? presetSpec.defaultSection;
  let extraSections: ConfigSection[] = [];

  if (mode === "extend" && !explicitSection) {
    if (entry.id === "instabox" && presetId === "t3os" && hasMachine && existingSections.includes("check")) {
      section = "workspace";
    } else if (section === "check" && existingSections.includes("check") && !existingSections.includes("run")) {
      section = "run";
    }
  }

  if (entry.id === "instabox" && presetId === "t3os" && hasMachine && section === "check") {
    if (mode !== "extend" || !existingSections.includes("workspace")) {
      extraSections = ["workspace"];
    }
  }

  if (mode === "extend" && existingSections.includes(section)) {
    throw new Error(
      `Section "${section}" is already configured in the existing config. Pass --section <other>, or use --mode overwrite to replace the config.`,
    );
  }

  return { section, extraSections };
}

/** Run the interactive or non-interactive `agenthaul init` onboarding flow. */
export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const writeLog = options.log ?? defaultLog;
  const envFileRel = options.envFile?.trim() || ".env.local";
  const format = parseFormat(options.format);
  const warnings: string[] = [];

  const detectedRoot = git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true }).trim();
  const isGitRepo = Boolean(detectedRoot);
  const root = detectedRoot || cwd;
  if (resolve(root, envFileRel) !== resolve(root, ".env.local")) {
    throw new Error(
      `Custom --env-file "${envFileRel}" is not supported because agenthaul reads credentials from environment variables and .env.local. Omit --env-file or pass ".env.local".`,
    );
  }
  if (!isGitRepo) {
    const msg = `${cwd} is not inside a git repository. \`agenthaul check\` and \`run\` require git (\`git init\`).`;
    warnings.push(msg);
    writeLog(`Warning: ${msg}`);
  }

  const defaults = detectRepoDefaults(root);
  const input = options.io?.input ?? process.stdin;
  const output = options.io?.output ?? process.stderr;
  const interactive =
    options.interactive ??
    (!options.nonInteractive && !options.yes && Boolean((input as { isTTY?: boolean }).isTTY));

  const prompter = interactive
    ? createPrompter({ input, output, ...(options.signal !== undefined ? { signal: options.signal } : {}) })
    : undefined;
  const existingConfigPath = options.configPath ? resolve(cwd, options.configPath) : discoverConfig(root);
  const hasExisting = Boolean(existingConfigPath && existsSync(existingConfigPath));
  const checkGhAuth = options.checkGhAuth ?? defaultCheckGhAuth;
  const hasModalProfile = options.hasModalProfile ?? defaultHasModalProfile;
  const execFirstRun =
    options.firstRun ??
    ((cfg, ctx, section, meta) => withUsagePolicy(projectUsagePolicy(cfg.usage, ctx.root),
      () => performFirstRun(cfg, ctx, section, meta, writeLog, options.signal)));

  const warn = (message: string) => {
    warnings.push(message);
    writeLog(`Warning: ${message}`);
  };

  try {
    let mode: InitRerunMode | "create" = "create";
    if (hasExisting && existingConfigPath) {
      const explicitModeRaw = options.force ? "overwrite" : (options.mode ?? env.AGENTHAUL_INIT_MODE);
      if (explicitModeRaw) {
        mode = parseMode(explicitModeRaw);
      } else if (prompter) {
        mode = await prompter.select<InitRerunMode>(
          `Found existing config at ${existingConfigPath}. What would you like to do?`,
          [
            { value: "keep", label: "Keep existing config", description: "Validate and verify it without changes", recommended: true },
            { value: "extend", label: "Extend existing config", description: "Add another provider/section safely" },
            { value: "overwrite", label: "Overwrite existing config", description: "Generate a fresh config from scratch" },
          ],
          "keep",
        );
      } else {
        throw new Error(
          `Existing config found at ${existingConfigPath}. Pass --mode keep, --mode extend, or --mode overwrite (or --force).`,
        );
      }
    }

    if (mode === "keep" && existingConfigPath) {
      const loaded = await loadConfigFile(existingConfigPath, root, { fresh: true });
      const ctx = makeCtx(root);
      const sections = configuredSections(loaded);
      const primarySection = sections[0];
      const gitignore = existsSync(resolve(root, envFileRel))
        ? checkAndProtectGitignore(root, envFileRel, { autoAdd: !options.noGitignore, isGitRepo })
        : undefined;
      if (gitignore?.warning) warn(gitignore.warning);

      let firstRun: InitFirstRunResult = { status: "skipped", summary: "Skipped first run." };
      const shouldRun =
        options.run === false
          ? false
          : options.run === true
            ? true
            : prompter && primarySection
              ? await prompter.confirm(`Run a quick smoke test on your existing ${primarySection} config now?`, true)
              : !options.nonInteractive && options.run !== false;
      if (shouldRun && primarySection) {
        firstRun = await execFirstRun(loaded, ctx, primarySection, { isGitRepo, scaffoldedWorkflows: [] });
      }
      const nextCommands = buildNextCommands(defaults, primarySection, [], undefined, []);
      return {
        status: "kept",
        mode: "keep",
        configPath: existingConfigPath,
        extraSections: [],
        envKeysWritten: [],
        ...(gitignore ? { gitignore } : {}),
        workflowFiles: [],
        warnings,
        firstRun,
        nextCommands,
      };
    }

    let existingSections: ConfigSection[] = [];
    let existingSource = "";
    if (mode === "extend" && existingConfigPath) {
      existingSource = readFileSync(existingConfigPath, "utf8");
      const loadedExisting = await loadConfigFile(existingConfigPath, root, { fresh: true, silent: true });
      existingSections = configuredSections(loadedExisting);
    }

    // 1. Choose provider.
    const rawProvider = options.provider ?? env.AGENTHAUL_INIT_PROVIDER;
    let entry: ProviderCatalogEntry;
    if (rawProvider) {
      const resolved = resolveProviderOption(rawProvider);
      if (!resolved) {
        const names = INIT_PROVIDERS.map((p) => p.id).join(", ");
        throw new Error(`Unknown provider "${rawProvider}". Supported providers: ${names}, codemagic.`);
      }
      entry = resolved;
    } else if (prompter) {
      const picked = await prompter.select<InitProviderId>(
        "Which platform/provider do you want to configure?",
        INIT_PROVIDERS.map((p) => ({
          value: p.id,
          label: p.label,
          description: p.summary,
          note: p.costNote,
          ...(p.recommended ? { recommended: true } : {}),
          ...(p.aliases ? { aliases: p.aliases } : {}),
        })),
        "instabox",
      );
      const resolved = resolveProviderOption(picked);
      if (!resolved) throw new Error(`Unknown provider "${picked}".`);
      entry = resolved;
    } else {
      const resolved = resolveProviderOption("instabox");
      if (!resolved) throw new Error("Default provider instabox is unavailable.");
      entry = resolved;
    }

    if (entry.optionalPackage) {
      writeLog(`Note: ${entry.label} uses the optional "${entry.optionalPackage}" package (\`npm install -D ${entry.optionalPackage}\` or \`bun add -d ${entry.optionalPackage}\`).`);
    }

    // 2. Choose preset.
    const rawPreset = options.preset ?? env.AGENTHAUL_INIT_PRESET;
    let preset: InitPresetId;
    if (rawPreset) {
      preset = rawPreset.trim().toLowerCase() as InitPresetId;
    } else if (prompter && entry.presets.length > 1) {
      const defaultPreset =
        entry.id === "github-actions" && defaults.isExpoOrMobile ? "ios" : entry.defaultPreset;
      preset = await prompter.select<InitPresetId>(
        `Which ${entry.label} preset should agenthaul configure?`,
        entry.presets.map((p) => ({
          value: p.id,
          label: p.label,
          description: p.description,
          recommended: p.id === defaultPreset,
        })),
        defaultPreset,
      );
    } else {
      preset = entry.id === "github-actions" && defaults.isExpoOrMobile ? "ios" : entry.defaultPreset;
    }

    const explicitSection = options.section ? parseSection(options.section) : undefined;
    precheckCapabilities(entry, preset, {
      ...(options.gpu !== undefined ? { gpu: options.gpu } : {}),
      ...(options.machine !== undefined ? { machine: options.machine } : {}),
      ...(explicitSection !== undefined ? { section: explicitSection } : {}),
    });

    // 3. Gather provider-specific non-secret settings before finalizing target sections.
    let sshConfig: InitSelection["ssh"];
    if (entry.id === "ssh") {
      const rawHost = options.host ?? env.AGENTHAUL_INIT_SSH_HOST;
      if (rawHost) {
        const parsed = parseSshHostSpec(rawHost);
        const user = options.user ?? parsed.user;
        const port = options.port ?? parsed.port;
        sshConfig = {
          host: parsed.host,
          ...(user ? { user } : {}),
          ...(port !== undefined ? { port } : {}),
          ...(options.identityFile ? { identityFile: options.identityFile } : {}),
        };
      } else if (prompter) {
        const entered = await prompter.text("SSH host (e.g. ubuntu@oci-box.example.com or host:2222)", {
          validate: (v) => {
            try {
              parseSshHostSpec(v);
              return undefined;
            } catch (err) {
              return errorMessage(err);
            }
          },
        });
        const parsed = parseSshHostSpec(entered);
        const identityFile = options.identityFile ?? (await prompter.text("SSH identity file path (optional)", {}));
        sshConfig = {
          host: parsed.host,
          ...(options.user ?? parsed.user ? { user: options.user ?? parsed.user } : {}),
          ...(options.port ?? parsed.port !== undefined ? { port: options.port ?? parsed.port } : {}),
          ...(identityFile ? { identityFile } : {}),
        };
      } else {
        throw new Error(
          "SSH provider requires a host. Pass --host user@host (or set AGENTHAUL_INIT_SSH_HOST).",
        );
      }
    }

    let repo = options.repo;
    if (entry.id === "codespaces" && !repo && !defaults.gitRepo && prompter) {
      const entered = await prompter.text("GitHub repository (owner/repo, optional)", {
        validate: (v) => (!v || /^[^/\s]+\/[^/\s]+$/.test(v) ? undefined : "Expected owner/repo."),
      });
      if (entered) repo = entered;
    }

    let machineName = options.machine;
    if (
      !machineName &&
      prompter &&
      (entry.id === "instabox" || entry.id === "codespaces") &&
      (preset === "t3os" || preset === "checks")
    ) {
      const label =
        entry.id === "instabox" && preset === "t3os"
          ? "Persistent Instabox machine name (leave blank for ephemeral)"
          : `Persistent ${entry.label} machine name (leave blank for ephemeral)`;
      const entered = await prompter.text(label, {});
      if (entered) machineName = entered;
    }

    let gpu = options.gpu;
    if (entry.id === "modal" && preset === "gpu" && !gpu && prompter) {
      gpu = await prompter.text("Modal GPU type", { defaultValue: "T4" });
    }

    precheckCapabilities(entry, preset, {
      ...(gpu !== undefined ? { gpu } : {}),
      ...(machineName !== undefined ? { machine: machineName } : {}),
      ...(explicitSection !== undefined ? { section: explicitSection } : {}),
    });

    const { section, extraSections } = resolveTargetSection(
      entry,
      preset,
      mode,
      existingSections,
      explicitSection,
      Boolean(machineName),
    );

    // 4. Prompt / validate required credentials for this provider ONLY.
    const envToWrite: Record<string, string> = {};
    const modalHasProfile = entry.id === "modal" && hasModalProfile();
    const ghAuthed =
      (entry.id === "codespaces" || entry.id === "github-actions") ? checkGhAuth() : false;
    let includeGithubTokenEnv = false;

    for (const cred of entry.credentials) {
      const fromProcess = env[cred.envVar];
      const fromLocal = localEnv(cred.envVar, root, env);
      const hasExistingCred = Boolean(fromLocal);
      const requiredHere =
        cred.required &&
        !(entry.id === "modal" && modalHasProfile) &&
        !(entry.id === "github-actions" && ghAuthed);

      if (prompter) {
        const entered = cred.secret
          ? await prompter.secret(cred.label, {
              required: requiredHere,
              ...(cred.hint ? { hint: cred.hint } : {}),
              hasExisting: hasExistingCred,
            })
          : await prompter.text(cred.label, {
              ...(cred.hint ? { placeholder: cred.hint } : {}),
              ...(hasExistingCred ? { defaultValue: "" } : {}),
              ...(requiredHere
                ? { validate: (v) => (v || hasExistingCred ? undefined : `${cred.label} is required.`) }
                : {}),
            });
        if (entered) {
          envToWrite[cred.envVar] = entered;
          if (cred.envVar === "GITHUB_TOKEN") includeGithubTokenEnv = true;
        } else if (options.writeEnv && fromProcess) {
          envToWrite[cred.envVar] = fromProcess;
          if (cred.envVar === "GITHUB_TOKEN") includeGithubTokenEnv = true;
        } else if (cred.envVar === "GITHUB_TOKEN" && fromLocal) {
          includeGithubTokenEnv = true;
        }
      } else {
        if (!hasExistingCred && requiredHere) {
          throw new Error(
            `Missing required credential ${cred.envVar}. Set ${cred.envVar} in your environment or ${envFileRel} and re-run.`,
          );
        }
        if (options.writeEnv && fromProcess) {
          envToWrite[cred.envVar] = fromProcess;
        }
        if (cred.envVar === "GITHUB_TOKEN" && fromLocal) {
          includeGithubTokenEnv = true;
        }
      }
    }

    if (entry.id === "codespaces" && !ghAuthed) {
      warn("GitHub CLI (`gh`) does not appear to be logged in. Run `gh auth login` before using Codespaces.");
    }
    if (entry.id === "github-actions" && !ghAuthed && !localEnv("GITHUB_TOKEN", root, env) && !localEnv("GH_TOKEN", root, env) && !envToWrite.GITHUB_TOKEN) {
      warn("No GITHUB_TOKEN/GH_TOKEN found and `gh auth status` failed. Run `gh auth login` or set GITHUB_TOKEN before running workflows.");
    }

    // Check and establish .gitignore protection BEFORE persisting any credentials.
    let envFileWritten: string | undefined;
    let envKeysWritten: string[] = [];
    let gitignore: GitignoreResult | undefined;
    if (Object.keys(envToWrite).length > 0) {
      gitignore = checkAndProtectGitignore(root, envFileRel, { autoAdd: !options.noGitignore, isGitRepo });
      if (gitignore.tracked) {
        throw new Error(
          `SECURITY ERROR: ${envFileRel} is tracked by git! Remove it first with \`git rm --cached ${envFileRel}\` before storing secrets.`,
        );
      }
      if (gitignore.added) writeLog(`Added ${envFileRel} to ${gitignore.path}.`);
      if (gitignore.warning) warn(gitignore.warning);
    } else if (existsSync(resolve(root, envFileRel))) {
      gitignore = checkAndProtectGitignore(root, envFileRel, { autoAdd: !options.noGitignore, isGitRepo });
      if (gitignore.warning) warn(gitignore.warning);
    }

    // 5. Generate or extend config source from fresh disk contents and validate BEFORE writing.
    const selection: InitSelection = {
      provider: entry.id,
      preset,
      section,
      ...(extraSections.length > 0 ? { extraSections } : {}),
      importMode: defaults.importMode,
      format,
      supportsTs: defaults.supportsTs,
      defaults,
      ...(machineName ? { machine: machineName } : {}),
      ...(options.template ? { template: options.template } : {}),
      ...(repo ? { repo } : {}),
      ...(options.machineType ? { machineType: options.machineType } : {}),
      ...(options.image ? { image: options.image } : {}),
      ...(gpu ? { gpu } : {}),
      ...(sshConfig ? { ssh: sshConfig } : {}),
      ...(options.snapshot ? { snapshot: options.snapshot } : {}),
      ...(options.setup ? { setup: options.setup } : {}),
      ...(options.steps ? { steps: options.steps } : {}),
      ...(includeGithubTokenEnv ? { includeGithubTokenEnv: true } : {}),
    };

    let targetConfigPath: string;
    let nextContent: string;
    let finalImportMode: ConfigImportMode;
    let latestExistingSource: string | undefined;

    if (mode === "extend" && existingConfigPath) {
      targetConfigPath = existingConfigPath;
      latestExistingSource = readFileSync(existingConfigPath, "utf8");
      if (latestExistingSource !== existingSource) {
        const refreshed = await loadConfigFile(existingConfigPath, root, { fresh: true, silent: true });
        const refreshedSections = configuredSections(refreshed);
        if (refreshedSections.includes(section)) {
          throw new Error(
            `Section "${section}" was added concurrently to ${existingConfigPath}. Re-run \`agenthaul init\` to review the updated config.`,
          );
        }
      }
      const extended = extendConfigSource(latestExistingSource, selection);
      nextContent = extended.content;
      finalImportMode = detectExistingImportMode(latestExistingSource);
    } else if (mode === "overwrite" && existingConfigPath) {
      const generated = generateConfigSource(selection);
      targetConfigPath = options.configPath
        ? resolve(cwd, options.configPath)
        : options.format
          ? resolve(dirname(existingConfigPath), generated.filename)
          : existingConfigPath;
      nextContent = generated.content;
      finalImportMode = generated.importMode;
    } else {
      const generated = generateConfigSource(selection);
      targetConfigPath = options.configPath ? resolve(cwd, options.configPath) : resolve(root, generated.filename);
      nextContent = generated.content;
      finalImportMode = generated.importMode;
    }

    // 6. Validate proposed config BEFORE modifying targetConfigPath or persisting credentials.
    await validateConfigSource(nextContent, targetConfigPath, root, { silent: true });

    if (mode === "extend" && existingConfigPath && latestExistingSource !== undefined) {
      if (readFileSync(existingConfigPath, "utf8") !== latestExistingSource) {
        throw new Error(
          `Config file ${existingConfigPath} changed while setup was running. Re-run \`agenthaul init\` to avoid overwriting concurrent edits.`,
        );
      }
    }

    if (Object.keys(envToWrite).length > 0) {
      const written = writeEnvVars(root, envToWrite, envFileRel);
      envFileWritten = written.path;
      envKeysWritten = written.keysWritten;
      writeLog(`Saved ${envKeysWritten.join(", ")} to ${envFileWritten} (mode 0600; values never printed).`);
    }

    writeFileSync(targetConfigPath, nextContent);

    if (
      mode === "overwrite" &&
      existingConfigPath &&
      !options.configPath &&
      resolve(targetConfigPath) !== resolve(existingConfigPath)
    ) {
      rmSync(existingConfigPath, { force: true });
      writeLog(`Removed superseded config ${existingConfigPath}.`);
    }

    const loadedConfig = await loadConfigFile(targetConfigPath, root, { fresh: true, silent: true });
    const { warnings: capWarnings } = validateConfigCapabilities(loadedConfig);
    for (const w of capWarnings) {
      warn(`${w.path}: ${w.message}${w.suggestion ? ` ${w.suggestion}` : ""}`);
    }

    const ctx = makeCtx(root);
    const workflowFiles: string[] = [];
    if (section === "ios" && loadedConfig.ios) {
      const iosRes = iosInit(loadedConfig.ios, ctx, { force: mode === "overwrite" });
      workflowFiles.push(...iosRes.written);
      if (iosRes.written.length > 0) {
        writeLog(`Wrote workflow template(s): ${iosRes.written.join(", ")}`);
      }
      if (iosRes.skipped.length > 0) {
        writeLog(`Skipped existing workflow template(s): ${iosRes.skipped.join(", ")}`);
      }
    }

    // 7. First successful run (unless opted out).
    let firstRun: InitFirstRunResult = { status: "skipped", summary: "Skipped first run (--no-run)." };
    const shouldRun =
      options.run === false
        ? false
        : options.run === true
          ? true
          : prompter
            ? await prompter.confirm(`Run a quick smoke test on ${entry.label} now?`, true)
            : true;

    if (shouldRun) {
      try {
        firstRun = await execFirstRun(loadedConfig, ctx, section, {
          isGitRepo,
          scaffoldedWorkflows: workflowFiles,
        });
      } catch (error) {
        firstRun = {
          status: "failed",
          summary: `First run failed on ${entry.label}.`,
          error: errorMessage(error),
        };
      }
    }

    const nextCommands = buildNextCommands(defaults, section, extraSections, entry.id, workflowFiles);
    const status: InitResult["status"] =
      mode === "extend" ? "extended" : mode === "overwrite" ? "overwritten" : "created";

    return {
      status,
      mode,
      configPath: targetConfigPath,
      provider: entry.id,
      preset,
      section,
      extraSections,
      importMode: finalImportMode,
      ...(envFileWritten ? { envFile: envFileWritten } : {}),
      envKeysWritten,
      ...(gitignore ? { gitignore } : {}),
      workflowFiles,
      warnings,
      firstRun,
      nextCommands,
    };
  } finally {
    prompter?.close();
  }
}

export { INIT_PROVIDERS, resolveProviderOption, parseSshHostSpec, detectRepoDefaults } from "./catalog.js";
export type {
  ConfigFormat,
  ConfigImportMode,
  ConfigSection,
  CredentialSpec,
  InitPresetId,
  InitProviderId,
  PresetSpec,
  ProviderCatalogEntry,
  RepoDefaults,
} from "./catalog.js";
export { generateConfigSource, extendConfigSource, detectExistingImportMode } from "./codegen.js";
export type { GeneratedConfig, InitSelection, SshHostSelection } from "./codegen.js";
export { writeEnvVars, checkAndProtectGitignore } from "./env-file.js";
export type { GitignoreResult } from "./env-file.js";
export type { PromptIO } from "./prompt.js";
