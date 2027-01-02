// Public entry of @agenthaul/sdk. Only the environment helper ships executable code alongside these factories.
import { toolDefinition, type CustomToolConfig as Tool } from "./config.js";
import type { Ctx, CheckConfig as Check, RunConfig as Run, IosConfig as Ios, ProjectConfig } from "./config.js";
import type { PhoneConfig as PhoneOptions } from "./phone.js";
import type { Phone } from "./device.js";
import type { InstaboxOptions, FreestyleOptions, ModalOptions, CodespacesOptions, SshOptions } from "./providers.js";
import type { CodemagicOptions, GitHubActionsOptions, GitHubOptions, GitHubPrArtifactOptions, S3Options } from "./integrations.js";

export { fromEnv } from "./env.js";
export type { Ctx, EvidenceCapture, EvidenceConfig, EvidenceViewport } from "./config.js";
export type { DeviceProfile } from "./phone.js";

export const instabox = (options: InstaboxOptions = {}) => ({ kind: "instabox", options } as const);
export const freestyle = (options: FreestyleOptions = {}) => ({ kind: "freestyle", options } as const);
export const modal = (options: ModalOptions = {}) => ({ kind: "modal", options } as const);
export const codespaces = (options: CodespacesOptions = {}) => ({ kind: "codespaces", options } as const);
export const ssh = (options: SshOptions) => ({ kind: "ssh", options } as const);
export const codemagic = (options: CodemagicOptions = {}) => ({ kind: "codemagic", options } as const);
export const githubActions = (options: GitHubActionsOptions = {}) => ({ kind: "github-actions", options } as const);
export const githubBranchSink = (options: GitHubOptions & { branch?: string } = {}) => ({ kind: "github", options } as const);
export const githubPrArtifactSink = (options: GitHubPrArtifactOptions = {}) => ({ kind: "github-pr-artifact", options } as const);
export const localSink = (options: { dir: string }) => ({ kind: "local", options } as const);
export const s3Sink = (options: S3Options) => ({ kind: "s3", options } as const);

export type Provider = ReturnType<typeof instabox | typeof freestyle | typeof modal | typeof codespaces | typeof ssh>;
export type Runner = ReturnType<typeof codemagic | typeof githubActions>;
export type Sink = ReturnType<typeof githubBranchSink | typeof githubPrArtifactSink | typeof localSink | typeof s3Sink>;
export type CheckConfig = Check<Provider>;
export type RunConfig = Run<Provider>;
export type PhoneConfig = PhoneOptions<Provider, Phone>;
export type IosConfig = Ios<Runner>;

export interface ToolContext extends Ctx {
  /** Attach to this project's configured phone. Close phone.machine when done. */
  phone: { attach(id: string): Promise<Phone> };
}

export type CustomToolConfig = Tool<ToolContext>;
export const defineTool = toolDefinition<ToolContext>();

export type AgenthaulConfig = ProjectConfig<Provider, Runner, Sink, ToolContext, Phone>;

/** Wire format versions change only when the runtime needs new decoding rules. */
export function defineConfig(config: AgenthaulConfig) {
  return { agenthaulSdk: 1, config } as const;
}
