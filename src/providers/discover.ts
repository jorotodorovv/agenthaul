import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "../core/json.js";
import { log } from "../core/log.js";
import type { Provider } from "../core/provider.js";
import { listActiveSessions } from "../core/usage.js";

export type DiscoverableProviderName = "instabox" | "freestyle" | "modal" | "codespaces";

export interface DiscoverProvidersOptions {
  /** Provider names already present from config so discovery does not instantiate duplicates. */
  existingNames?: ReadonlySet<string>;
  /** Optional environment lookup override (defaults to `process.env`). */
  env?: (name: string) => string | undefined;
  /** Optional ledger path override used to inspect active sessions. */
  ledgerPath?: string;
  /** Optional loader overrides for deterministic unit tests. */
  importers?: Partial<Record<DiscoverableProviderName, () => Promise<Provider>>>;
}

function isMissingModuleError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error ? error.code : undefined;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
  return /Cannot find (?:package|module)\b/i.test(errorMessage(error));
}

function isDisabled(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "0" || normalized === "false" || normalized === "off" || normalized === "none";
}

/** Whether automatic cross-provider discovery is enabled by `AGENTHAUL_REAP_DISCOVER`. */
export function isReapDiscoveryEnabled(env: (name: string) => string | undefined = (name) => process.env[name]): boolean {
  return !isDisabled(env("AGENTHAUL_REAP_DISCOVER"));
}

/**
 * Discover providers configured through environment variables or local CLI/profile credentials
 * alongside active ledger sessions, skipping any already in `existingNames`.
 * Gracefully skips optional SDK packages (`freestyle`, `modal`) that are not installed.
 */
export async function discoverKnownProviders(options: DiscoverProvidersOptions = {}): Promise<Provider[]> {
  const existingNames = options.existingNames ?? new Set<string>();
  const readEnv = options.env ?? ((name: string) => process.env[name]);
  const nonEmpty = (name: string): string | undefined => {
    const value = readEnv(name)?.trim();
    return value ? value : undefined;
  };
  const homeDir = options.env ? nonEmpty("HOME") : (nonEmpty("HOME") ?? homedir());
  const activeProviders = new Set(listActiveSessions(options.ledgerPath).map((session) => session.provider));
  const discovered: Provider[] = [];

  const load = async (name: DiscoverableProviderName, factory: () => Promise<Provider>): Promise<void> => {
    try {
      const override = options.importers?.[name];
      discovered.push(await (override ? override() : factory()));
    } catch (error) {
      if (isMissingModuleError(error)) {
        log(`Skipping ${name} discovery: optional SDK is not installed.`);
        return;
      }
      log(`Skipping ${name} discovery: ${errorMessage(error)}`);
    }
  };

  if (!existingNames.has("instabox")) {
    const apiKey = nonEmpty("INSTABOX_API_KEY");
    if (apiKey) {
      const baseUrl = nonEmpty("INSTABOX_API_URL");
      await load("instabox", async () => {
        const { instabox } = await import("./instabox.js");
        return instabox({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
      });
    } else if (activeProviders.has("instabox")) {
      log("Note: active instabox session(s) found in ledger, but INSTABOX_API_KEY is unset in this environment; skipping discovery.");
    }
  }

  if (!existingNames.has("freestyle")) {
    const apiKey = nonEmpty("FREESTYLE_API_KEY");
    if (apiKey) {
      await load("freestyle", async () => {
        const { freestyle } = await import("./freestyle.js");
        return freestyle({ apiKey });
      });
    } else if (activeProviders.has("freestyle")) {
      log("Note: active freestyle session(s) found in ledger, but FREESTYLE_API_KEY is unset in this environment; skipping discovery.");
    }
  }

  if (!existingNames.has("modal")) {
    const tokenId = nonEmpty("MODAL_TOKEN_ID");
    const tokenSecret = nonEmpty("MODAL_TOKEN_SECRET");
    const environment = nonEmpty("MODAL_ENVIRONMENT");
    const hasProfile = Boolean(homeDir && existsSync(join(homeDir, ".modal.toml")));
    if (tokenId && tokenSecret) {
      await load("modal", async () => {
        const { modal } = await import("./modal.js");
        return modal({ tokenId, tokenSecret, ...(environment ? { environment } : {}) });
      });
    } else if (activeProviders.has("modal") && hasProfile) {
      await load("modal", async () => {
        const { modal } = await import("./modal.js");
        return modal({ ...(environment ? { environment } : {}) });
      });
    } else if (activeProviders.has("modal")) {
      log("Note: active modal session(s) found in ledger, but Modal credentials are unset in this environment; skipping discovery.");
    }
  }

  if (!existingNames.has("codespaces")) {
    const ghToken = nonEmpty("GITHUB_TOKEN") ?? nonEmpty("GH_TOKEN");
    const ghConfigDir =
      nonEmpty("GH_CONFIG_DIR") ??
      (nonEmpty("XDG_CONFIG_HOME") ? join(nonEmpty("XDG_CONFIG_HOME") ?? "", "gh") : undefined) ??
      (homeDir ? join(homeDir, ".config", "gh") : undefined);
    const hasGhHosts = Boolean(ghConfigDir && existsSync(join(ghConfigDir, "hosts.yml")));
    if (ghToken || (activeProviders.has("codespaces") && hasGhHosts)) {
      await load("codespaces", async () => {
        const { codespaces } = await import("./codespaces.js");
        return codespaces();
      });
    } else if (activeProviders.has("codespaces")) {
      log("Note: active codespaces session(s) found in ledger, but GitHub credentials are unset in this environment; skipping discovery.");
    }
  }

  return discovered;
}
