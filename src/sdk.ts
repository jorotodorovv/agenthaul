// Public entry of @agenthaul/sdk. Only the environment helper ships executable code alongside these factories.
import type { z } from "zod";
import type * as Runtime from "./config.js";
import type { EphemeralSpec, PersistentSpec } from "./core/machine.js";
import type { Phone } from "./phone/index.js";
import type { InstaboxOptions } from "./providers/instabox.js";
import type { FreestyleOptions } from "./providers/freestyle.js";
import type { ModalOptions } from "./providers/modal.js";
import type { CodespacesOptions } from "./providers/codespaces.js";
import type { BoatOptions } from "./providers/boat.js";
import type { SshOptions } from "./providers/ssh.js";
import type { CodemagicOptions } from "./runners/codemagic.js";
import type { GitHubActionsOptions } from "./runners/github-actions.js";
import type { GitHubOptions } from "./core/github.js";
import type { GitHubPrArtifactOptions, S3Options } from "./sinks/index.js";

export { fromEnv } from "./core/env.js";
export type { Ctx } from "./config.js";

export const instabox = (options: InstaboxOptions = {}) => ({ kind: "instabox", options } as const);
export const freestyle = (options: FreestyleOptions = {}) => ({ kind: "freestyle", options } as const);
export const modal = (options: ModalOptions = {}) => ({ kind: "modal", options } as const);
export const codespaces = (options: CodespacesOptions = {}) => ({ kind: "codespaces", options } as const);
export const boat = (options: BoatOptions = {}) => ({ kind: "boat", options } as const);
export const ssh = (options: SshOptions) => ({ kind: "ssh", options } as const);
export const codemagic = (options: CodemagicOptions = {}) => ({ kind: "codemagic", options } as const);
export const githubActions = (options: GitHubActionsOptions = {}) => ({ kind: "github-actions", options } as const);
export const githubBranchSink = (options: GitHubOptions & { branch?: string } = {}) => ({ kind: "github", options } as const);
export const githubPrArtifactSink = (options: GitHubPrArtifactOptions = {}) => ({ kind: "github-pr-artifact", options } as const);
export const localSink = (options: { dir: string }) => ({ kind: "local", options } as const);
export const s3Sink = (options: S3Options) => ({ kind: "s3", options } as const);

export type Provider = ReturnType<typeof instabox | typeof freestyle | typeof modal | typeof codespaces | typeof boat | typeof ssh>;
export type Runner = ReturnType<typeof codemagic | typeof githubActions>;
export type Sink = ReturnType<typeof githubBranchSink | typeof githubPrArtifactSink | typeof localSink | typeof s3Sink>;
type Machine = (Omit<EphemeralSpec, "provider"> | Omit<PersistentSpec, "provider">) & { provider: Provider };
type MachineInput = Machine | readonly Machine[];
export type CheckConfig = Omit<Runtime.CheckConfig, "machine"> & { machine: MachineInput };
export type RunConfig = Omit<Runtime.RunConfig, "machine"> & { machine: MachineInput };
export type PhoneConfig = Omit<Runtime.PhoneConfig, "machine"> & { machine: Machine };
export type IosConfig = Omit<Runtime.IosConfig, "runner" | "runners"> & { runner?: Runner; runners?: Record<string, Runner> };

export interface ToolContext extends Runtime.Ctx {
  /** Attach to this project's configured phone. Close phone.machine when done. */
  phone: { attach(id: string): Promise<Phone> };
}

export interface CustomToolConfig {
  description: string;
  input?: z.ZodType;
  run(input: unknown, ctx: ToolContext): unknown;
}

export function defineTool<S extends z.ZodType>(tool: {
  description: string;
  input: S;
  run(input: z.infer<S>, ctx: ToolContext): unknown;
}): CustomToolConfig;
export function defineTool(tool: {
  description: string;
  run(input: Record<string, never>, ctx: ToolContext): unknown;
}): CustomToolConfig;
export function defineTool(tool: CustomToolConfig): CustomToolConfig {
  return tool;
}

export interface AgenthaulConfig extends Pick<Runtime.AgenthaulConfig, "sync" | "usage" | "env" | "forwardEnv" | "cache" | "publish"> {
  workspace?: Omit<NonNullable<Runtime.AgenthaulConfig["workspace"]>, "machine"> & {
    machine: Omit<PersistentSpec, "provider"> & { provider: Provider };
  };
  check?: CheckConfig;
  run?: RunConfig;
  phone?: PhoneConfig;
  ios?: IosConfig;
  sinks?: Record<string, Sink>;
  tools?: Record<string, CustomToolConfig>;
}

/** Wire format versions change only when the runtime needs new decoding rules. */
export function defineConfig(config: AgenthaulConfig) {
  return { agenthaulSdk: 1, config } as const;
}
