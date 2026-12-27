import type * as SDK from "./sdk.js";
import type { AgenthaulConfig, IosConfig, PhoneConfig } from "./config.js";
import { phoneAt } from "./phone/index.js";
import { githubBranchSink, githubPrArtifactSink, localSink, s3Sink } from "./sinks/index.js";
import { githubActions } from "./runners/github-actions.js";
import { codemagic } from "./runners/codemagic.js";

function unsupported(category: string): never {
  throw new Error(`Unsupported Agenthaul SDK ${category}. Update the agenthaul runtime.`);
}

async function provider(spec: SDK.Provider) {
  switch (spec.kind) {
    case "instabox": return (await import("./providers/instabox.js")).instabox(spec.options);
    case "freestyle": return (await import("./providers/freestyle.js")).freestyle(spec.options);
    case "modal": return (await import("./providers/modal.js")).modal(spec.options);
    case "codespaces": return (await import("./providers/codespaces.js")).codespaces(spec.options);
    case "ssh": return (await import("./providers/ssh.js")).ssh(spec.options);
    default: return unsupported("provider");
  }
}

function sink(spec: SDK.Sink) {
  switch (spec.kind) {
    case "github": return githubBranchSink(spec.options);
    case "github-pr-artifact": return githubPrArtifactSink(spec.options);
    case "local": return localSink(spec.options);
    case "s3": return s3Sink(spec.options);
    default: return unsupported("sink");
  }
}

function runner(spec: SDK.Runner) {
  switch (spec.kind) {
    case "github-actions": return githubActions(spec.options);
    case "codemagic": return codemagic(spec.options);
    default: return unsupported("runner");
  }
}

function resolveIos({ runner: single, runners, ...rest }: SDK.IosConfig): IosConfig {
  return {
    ...rest,
    ...(single && { runner: runner(single) }),
    ...(runners && { runners: Object.fromEntries(Object.entries(runners).map(([key, spec]) => [key, runner(spec)])) }),
  };
}

async function machine(spec: SDK.CheckConfig["machine"]) {
  return { ...spec, provider: await provider(spec.provider) };
}

/** Resolve only the declared slots. Callbacks, schemas and user data remain opaque. */
export async function resolveSdk(raw: unknown): Promise<unknown> {
  if (!raw || typeof raw !== "object" || !("agenthaulSdk" in raw)) return raw;
  if (raw.agenthaulSdk !== 1) return unsupported("config version");
  const { workspace, check, run, phone, ios, sinks, tools, ...rest } = (raw as ReturnType<typeof SDK.defineConfig>).config;
  const resolvedPhone: PhoneConfig | undefined = phone && { ...phone, machine: await machine(phone.machine) };
  const config: AgenthaulConfig = {
    ...rest,
    ...(workspace && { workspace: {
      ...workspace, machine: { ...workspace.machine, provider: await provider(workspace.machine.provider) },
    } }),
    ...(check && { check: { ...check, machine: await machine(check.machine) } }),
    ...(run && { run: { ...run, machine: await machine(run.machine) } }),
    ...(resolvedPhone && { phone: resolvedPhone }),
    ...(ios && { ios: resolveIos(ios) }),
    ...(sinks && { sinks: Object.fromEntries(Object.entries(sinks).map(([key, spec]) => [key, sink(spec)])) }),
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
