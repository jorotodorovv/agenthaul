import { z } from "zod";
import type { Machine } from "../core/machine.js";
import type { ProgressStructuredEvent } from "./progress-card.js";

export type McpToolResult = import("@modelcontextprotocol/server").CallToolResult;
export interface ProgressReporter {
  emit(message: string): void;
  detail(line: string): void;
  event?: (event: ProgressStructuredEvent) => void;
}

export interface ToolCallContext {
  onMachine?: (machine: Machine) => void;
  onRemote?: (remote: RemoteRun) => void;
  progress: ProgressReporter;
  signal: AbortSignal;
}

export interface RemoteRun {
  runner: string;
  id: string;
  status?: "cancelled" | "unknown";
}

export function jsonText(value: unknown, isError = false): McpToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

export type RegisterTool = <T>(
  name: string,
  description: string,
  schema: z.ZodType<T>,
  handler: (args: T, callCtx: ToolCallContext) => Promise<McpToolResult>,
  supportsAsync?: boolean,
  ui?: boolean | "passthrough",
  preload?: () => Promise<unknown>,
) => void;

export const MAX_JOB_WAIT_SECONDS = 120;

export function toolFields(defaultSyncWaitSeconds: number) {
  const text = z.string().min(1);
  const strings = z.array(text);
  const publishFields = {
    pr: z.number().int().positive().exactOptional(),
    sink: text.exactOptional(),
    title: text.exactOptional(),
    prefix: text.exactOptional(),
  };
  const waitSeconds = z.number().min(0).max(MAX_JOB_WAIT_SECONDS).optional();
  const asyncFields = {
    async: z.boolean().optional().describe("Return a jobId immediately and poll with agenthaul_job instead of waiting."),
    waitSeconds: waitSeconds.describe(`Soft wait budget in seconds before detaching into a background job (default ${defaultSyncWaitSeconds}, max ${MAX_JOB_WAIT_SECONDS}).`),
  };
  return { text, strings, publishFields, waitSeconds, asyncFields };
}
