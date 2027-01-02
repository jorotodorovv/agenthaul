import type * as SDK from "./sdk.js";
import type { AgenthaulConfig, IosConfig, PhoneConfig } from "./config.js";
import { validateGpuOption } from "./capabilities.js";
import { localEnv } from "./core/env.js";
import { errorMessage } from "./core/json.js";

function unsupported(category: string): never {
  throw new Error(`Unsupported Agenthaul SDK ${category}. Update the agenthaul runtime.`);
}

function isMissingOptionalPackage(error: unknown, pkg: string): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const msg = errorMessage(error);
  const pkgMatch = msg.includes(`'${pkg}'`) || msg.includes(`"${pkg}"`);
  return (
    (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (package|module)/i.test(msg)) &&
    pkgMatch
  );
}

async function importOptionalProvider<T>(pkg: string, loader: () => Promise<T>): Promise<T> {
  try {
    return await loader();
  } catch (error) {
    if (isMissingOptionalPackage(error, pkg)) {
      throw new Error(
        `Provider "${pkg}" requires the optional "${pkg}" package. Install it with \`npm install -D ${pkg}\` or \`bun add -d ${pkg}\`.`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function provider(spec: SDK.Provider, root?: string) {
  const rawOptions: object = spec.options;
  const gpu = "gpu" in rawOptions ? (rawOptions as { gpu?: unknown }).gpu : undefined;
  const gpuDiag = validateGpuOption(spec.kind, gpu);
  if (gpuDiag?.level === "error") {
    throw new Error(`${gpuDiag.message}${gpuDiag.suggestion ? ` ${gpuDiag.suggestion}` : ""}`);
  }
  const env = (name: string) => (root ? localEnv(name, root) : undefined);

  switch (spec.kind) {
    case "instabox": {
      const apiKey = spec.options.apiKey ?? env("INSTABOX_API_KEY");
      const opts = { ...spec.options, ...(apiKey !== undefined ? { apiKey } : {}) };
      return (await import("./providers/instabox.js")).instabox(opts);
    }
    case "freestyle": {
      const apiKey = spec.options.apiKey ?? env("FREESTYLE_API_KEY");
      const opts = { ...spec.options, ...(apiKey !== undefined ? { apiKey } : {}) };
      return (await importOptionalProvider("freestyle", () => import("./providers/freestyle.js"))).freestyle(opts);
    }
    case "modal": {
      const tokenId = spec.options.tokenId ?? env("MODAL_TOKEN_ID");
      const tokenSecret = spec.options.tokenSecret ?? env("MODAL_TOKEN_SECRET");
      const opts = {
        ...spec.options,
        ...(tokenId !== undefined ? { tokenId } : {}),
        ...(tokenSecret !== undefined ? { tokenSecret } : {}),
      };
      return (await importOptionalProvider("modal", () => import("./providers/modal.js"))).modal(opts);
    }
    case "codespaces": return (await import("./providers/codespaces.js")).codespaces(spec.options);
    case "boat": {
      const apiKey = spec.options.apiKey ?? env("BOAT_API_KEY");
      const opts = { ...spec.options, ...(apiKey !== undefined ? { apiKey } : {}) };
      return (await import("./providers/boat.js")).boat(opts);
    }
    case "ssh": return (await import("./providers/ssh.js")).ssh(spec.options);
    default: return unsupported("provider");
  }
}

async function sink(spec: SDK.Sink) {
  const sinks = await import("./sinks/index.js");
  switch (spec.kind) {
    case "github": return sinks.githubBranchSink(spec.options);
    case "github-pr-artifact": return sinks.githubPrArtifactSink(spec.options);
    case "local": return sinks.localSink(spec.options);
    case "s3": return sinks.s3Sink(spec.options);
    default: return unsupported("sink");
  }
}

async function runner(spec: SDK.Runner, root?: string) {
  const env = (name: string) => (root ? localEnv(name, root) : undefined);
  switch (spec.kind) {
    case "github-actions": {
      const token =
        spec.options.token ??
        (process.env.GITHUB_TOKEN || undefined) ??
        (process.env.GH_TOKEN || undefined) ??
        env("GITHUB_TOKEN") ??
        env("GH_TOKEN");
      const { githubActions } = await import("./runners/github-actions.js");
      return githubActions({ ...spec.options, ...(token !== undefined ? { token } : {}) });
    }
    case "codemagic": {
      const appId = spec.options.appId ?? env("CODEMAGIC_APP_ID");
      const apiToken = spec.options.apiToken ?? env("CODEMAGIC_API_TOKEN");
      const { codemagic } = await import("./runners/codemagic.js");
      return codemagic({
        ...spec.options,
        ...(appId !== undefined ? { appId } : {}),
        ...(apiToken !== undefined ? { apiToken } : {}),
      });
    }
    default: return unsupported("runner");
  }
}

async function resolveIos({ runner: single, runners, ...rest }: SDK.IosConfig, root?: string): Promise<IosConfig> {
  return {
    ...rest,
    ...(single && { runner: await runner(single, root) }),
    ...(runners && {
      runners: Object.fromEntries(
        await Promise.all(Object.entries(runners).map(async ([key, spec]) => [key, await runner(spec, root)] as const)),
      ),
    }),
  };
}

async function machine(spec: SDK.PhoneConfig["machine"], root?: string) {
  return { ...spec, provider: await provider(spec.provider, root) };
}

async function machineInput(spec: SDK.CheckConfig["machine"], root?: string) {
  if (Array.isArray(spec)) {
    return Promise.all(spec.map((item) => machine(item, root)));
  }
  return machine(spec as SDK.PhoneConfig["machine"], root);
}

/** Resolve only the declared slots. Callbacks, schemas and user data remain opaque. */
export async function resolveSdk(raw: unknown, root?: string): Promise<unknown> {
  if (!raw || typeof raw !== "object" || !("agenthaulSdk" in raw)) return raw;
  if (raw.agenthaulSdk !== 1) return unsupported("config version");
  const { workspace, check, run, phone, ios, sinks, tools, ...rest } = (raw as ReturnType<typeof SDK.defineConfig>).config;
  const resolvedPhone: PhoneConfig | undefined = phone && { ...phone, machine: await machine(phone.machine, root) };
  const config: AgenthaulConfig = {
    ...rest,
    ...(workspace && { workspace: {
      ...workspace, machine: { ...workspace.machine, provider: await provider(workspace.machine.provider, root) },
    } }),
    ...(check && { check: { ...check, machine: await machineInput(check.machine, root) } }),
    ...(run && { run: { ...run, machine: await machineInput(run.machine, root) } }),
    ...(resolvedPhone && { phone: resolvedPhone }),
    ...(ios && { ios: await resolveIos(ios, root) }),
    ...(sinks && {
      sinks: Object.fromEntries(
        await Promise.all(Object.entries(sinks).map(async ([key, spec]) => [key, await sink(spec)] as const)),
      ),
    }),
  };
  if (tools) {
    config.tools = {};
    for (const [name, tool] of Object.entries(tools)) {
      if (typeof tool?.run !== "function") throw new Error(`Invalid SDK tool ${name}. Expected a run function.`);
      config.tools[name] = {
        ...tool,
        run(input, ctx) {
          return tool.run(input, {
            ...ctx,
            phone: {
              async attach(id) {
                if (!resolvedPhone) throw new Error("Configure a phone before calling ctx.phone.attach().");
                const { phoneAt } = await import("./phone/index.js");
                return phoneAt(resolvedPhone, ctx, id);
              },
            },
          });
        },
      };
    }
  }
  return config;
}
