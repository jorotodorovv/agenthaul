import type { McpServer as SdkServer } from "@modelcontextprotocol/server";
import type { McpToolResult } from "./tools.js";
import { renderProgressCardHtml } from "./progress-card-html.js";

export const PROGRESS_CARD_URI = "ui://agenthaul/progress-card";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const PROGRESS_STATE_TOOL_NAME = "agenthaul_progress_state";

export const PROGRESS_CARD_TOOL_META: Record<string, unknown> = {
  ui: {
    resourceUri: PROGRESS_CARD_URI,
  },
};

export const PROGRESS_STATE_TOOL_META: Record<string, unknown> = {
  ui: {
    visibility: ["app"],
  },
};

type ProgressRunStatus = "running" | "done" | "failed" | "cancelled";
type ProgressStepStatus = "pending" | "running" | "done" | "failed" | "skipped";

interface ProgressStep {
  id: string;
  label: string;
  status: ProgressStepStatus;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  detail?: string;
}

interface ProgressCapture {
  key?: string;
  name: string;
  caption?: string;
  url?: string;
  dataUrl?: string;
  mimeType?: string;
  capturedAt: number;
}

interface ProgressCost {
  provider?: string;
  machineMinutes?: number;
  phoneHours?: number;
  estimatedUsd?: number;
  currency?: string;
}

interface ProgressLink {
  label: string;
  url: string;
}

interface ProgressCardState {
  runId: string;
  jobId?: string;
  tool: string;
  title: string;
  status: ProgressRunStatus;
  phase: string;
  stage: string;
  startedAt: number;
  finishedAt?: number;
  elapsedMs: number;
  stepIndex?: number;
  stepTotal?: number;
  steps: ProgressStep[];
  captures: ProgressCapture[];
  cost?: ProgressCost;
  links: ProgressLink[];
  error?: string;
  failedStage?: string;
  machineId?: string;
  provider?: string;
}

export type ProgressStructuredEvent =
  | { type: "phase"; phase: string; stage?: string }
  | { type: "machine"; machineId: string; provider?: string; stage?: string }
  | { type: "step"; id?: string; label: string; status: ProgressStepStatus; index?: number; total?: number; durationMs?: number; detail?: string }
  | { type: "capture"; key?: string; name: string; caption?: string; url?: string; dataUrl?: string; mimeType?: string }
  | { type: "cost"; provider?: string; machineMinutes?: number; phoneHours?: number; estimatedUsd?: number; currency?: string }
  | { type: "link"; label: string; url: string }
  | { type: "error"; message: string; stage?: string };

const MAX_RETAINED_RUNS = 50;
const MAX_CAPTURES_PER_RUN = 24;
const MAX_STEPS_PER_RUN = 60;

const TOOL_TITLES: Record<string, string> = {
  agenthaul_workspace: "Persistent Workspace",
  agenthaul_phone_verify: "Cloud Phone Verify",
  agenthaul_phone_session: "Cloud Phone Session",
  agenthaul_phone_maestro: "Phone Maestro Run",
  agenthaul_phone_act: "Phone Actions",
  agenthaul_phone_shard: "Phone Shard Run",
  agenthaul_phone_snapshot: "Phone Snapshot",
  agenthaul_check: "Remote Check",
  agenthaul_run: "Remote Command",
  agenthaul_ios_run: "iOS Simulator Run",
  agenthaul_publish: "Publish Evidence",
  agenthaul_reap: "Reap Cloud Machines",
  agenthaul_probe: "Probe Machine",
  agenthaul_usage: "Usage Summary",
  agenthaul_cache_status: "Remote Cache Status",
  agenthaul_job: "Background Job",
};

function toolDisplayTitle(tool: string): string {
  if (TOOL_TITLES[tool]) return TOOL_TITLES[tool];
  if (tool.startsWith("agenthaul_tool_")) {
    return `Tool: ${tool.slice("agenthaul_tool_".length).replace(/_/g, " ")}`;
  }
  return tool.replace(/^agenthaul_/, "").replace(/_/g, " ");
}

function inferPhase(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (lower.includes("lease") || lower.includes("waiting for machine") || lower.includes("acquir")) return "leasing";
  if (lower.includes("boot") || lower.includes("vm create") || lower.includes("emulator")) return "booting";
  if (lower.includes("snapshot") || lower.includes("restor")) return "snapshot";
  if (lower.includes("prepare")) return "prepare";
  if (lower.includes("maestro") || lower.includes("flow") || lower.includes("step ") || lower.includes("running ")) return "running";
  if (lower.includes("upload") || lower.includes("publish")) return "publishing";
  if (lower.includes("cleanup") || lower.includes("teardown") || lower.includes("destroy")) return "teardown";
  return undefined;
}

function parseStepProgress(message: string): { index: number; total: number } | undefined {
  const match = /\b(?:step|flow|leg|shard)\s+(\d+)\s*(?:of|\/)\s*(\d+)\b/i.exec(message);
  if (!match) return undefined;
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isFinite(index) || !Number.isFinite(total) || total <= 0 || index < 0) return undefined;
  return { index, total };
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseTerminalStageMessage(
  message: string,
): { label: string; status: "done" | "failed"; durationMs: number; detail?: string } | undefined {
  const match = /^(.+?)\s+(ok|failed)\s+(\d+(?:\.\d+)?)s(?:\s+\((.+)\))?$/.exec(message);
  if (!match) return undefined;
  const label = match[1]?.trim();
  const outcome = match[2];
  const secs = Number(match[3]);
  if (!label || (outcome !== "ok" && outcome !== "failed") || !Number.isFinite(secs)) return undefined;
  const detail = match[4]?.trim();
  return {
    label,
    status: outcome === "ok" ? "done" : "failed",
    durationMs: Math.round(secs * 1000),
    ...(detail ? { detail } : {}),
  };
}

function hasDirectoryComponent(filePath: string): boolean {
  return /[\\/]/.test(filePath);
}

function isVerifyWrapperStage(label: string): boolean {
  return /^verify\s+[0-9a-f-]{8,}$/i.test(label);
}

function basenameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export class ProgressCardTracker {
  readonly #runs = new Map<string, ProgressCardState>();
  readonly #byJobId = new Map<string, string>();
  readonly #lastFailure = new Map<string, { stage: string; detail?: string; specific: boolean }>();
  readonly #order: string[] = [];

  startRun(opts: { runId: string; jobId?: string; tool: string; title?: string; provider?: string }): ProgressCardState {
    const now = Date.now();
    const state: ProgressCardState = {
      runId: opts.runId,
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      tool: opts.tool,
      title: opts.title ?? toolDisplayTitle(opts.tool),
      status: "running",
      phase: "starting",
      stage: `Starting ${opts.tool}...`,
      startedAt: now,
      elapsedMs: 0,
      steps: [],
      captures: [],
      links: [],
      ...(opts.provider ? { provider: opts.provider } : {}),
    };
    this.#runs.set(opts.runId, state);
    if (opts.jobId) this.#byJobId.set(opts.jobId, opts.runId);
    this.#order.push(opts.runId);
    this.#prune();
    return this.#snapshot(state);
  }

  linkJob(runId: string, jobId: string): void {
    const state = this.#runs.get(runId);
    if (!state) return;
    state.jobId = jobId;
    this.#byJobId.set(jobId, runId);
  }

  recordStageMessage(runId: string, message: string, isDetail = false): void {
    const state = this.#runs.get(runId);
    if (!state || state.status !== "running") return;
    const cleaned = message.trim().slice(0, 200);
    if (!cleaned) return;
    state.stage = cleaned;
    state.elapsedMs = Math.max(0, Date.now() - state.startedAt);

    const inferred = inferPhase(cleaned);
    if (inferred) state.phase = inferred;

    const stepProgress = parseStepProgress(cleaned);
    if (stepProgress) {
      state.stepIndex = stepProgress.index;
      state.stepTotal = stepProgress.total;
    }

    if (!isDetail) {
      const now = Date.now();
      const terminal = parseTerminalStageMessage(cleaned);
      if (terminal) {
        let matching: ProgressStep | undefined;
        for (let i = state.steps.length - 1; i >= 0; i--) {
          const candidate = state.steps[i];
          if (
            candidate &&
            candidate.status === "running" &&
            (candidate.label === `${terminal.label}...` || candidate.label === terminal.label)
          ) {
            matching = candidate;
            break;
          }
        }
        if (matching) {
          matching.label = terminal.label;
          matching.status = terminal.status;
          matching.finishedAt = now;
          matching.durationMs = terminal.durationMs;
          if (terminal.detail !== undefined) matching.detail = terminal.detail;
        } else if (state.steps.length < MAX_STEPS_PER_RUN) {
          state.steps.push({
            id: `step-${state.steps.length + 1}`,
            label: terminal.label,
            status: terminal.status,
            startedAt: Math.max(state.startedAt, now - terminal.durationMs),
            finishedAt: now,
            durationMs: terminal.durationMs,
            ...(terminal.detail !== undefined ? { detail: terminal.detail } : {}),
          });
        }
        if (terminal.status === "failed") {
          const prevFailure = this.#lastFailure.get(runId);
          const skipOuterVerify = isVerifyWrapperStage(terminal.label) && prevFailure !== undefined;
          const skipGenericActions = terminal.label === "actions" && prevFailure?.specific === true;
          if (!skipOuterVerify && !skipGenericActions) {
            this.#lastFailure.set(runId, {
              stage: terminal.label,
              ...(terminal.detail ? { detail: terminal.detail } : {}),
              specific: false,
            });
          }
        }
        return;
      }

      const prev = state.steps[state.steps.length - 1];
      if (prev && prev.status === "running" && prev.label !== cleaned) {
        prev.status = "done";
        prev.finishedAt = now;
        if (prev.startedAt !== undefined) prev.durationMs = Math.max(0, now - prev.startedAt);
      }
      if (!prev || prev.label !== cleaned) {
        if (state.steps.length < MAX_STEPS_PER_RUN) {
          state.steps.push({
            id: `step-${state.steps.length + 1}`,
            label: cleaned,
            status: "running",
            startedAt: now,
          });
        }
      }
    }
  }

  recordEvent(runId: string, event: ProgressStructuredEvent): void {
    const state = this.#runs.get(runId);
    if (!state) return;
    const now = Date.now();
    state.elapsedMs = Math.max(0, (state.finishedAt ?? now) - state.startedAt);

    switch (event.type) {
      case "phase": {
        state.phase = event.phase;
        if (event.stage) state.stage = event.stage;
        break;
      }
      case "machine": {
        state.machineId = event.machineId;
        if (event.provider) state.provider = event.provider;
        if (event.stage) state.stage = event.stage;
        break;
      }
      case "step": {
        if (event.index !== undefined) state.stepIndex = event.index;
        if (event.total !== undefined) state.stepTotal = event.total;
        const id = event.id ?? `step-${event.label}`;
        const existing = event.id !== undefined
          ? state.steps.find((s) => s.id === event.id)
          : state.steps.find((s) => s.id === id || s.label === event.label);
        if (existing) {
          existing.label = event.label;
          existing.status = event.status;
          if (event.detail !== undefined) existing.detail = event.detail;
          if (event.durationMs !== undefined) existing.durationMs = event.durationMs;
          if (event.status === "done" || event.status === "failed" || event.status === "skipped") {
            existing.finishedAt = now;
            if (existing.durationMs === undefined && existing.startedAt !== undefined) {
              existing.durationMs = Math.max(0, now - existing.startedAt);
            }
          }
        } else if (state.steps.length < MAX_STEPS_PER_RUN) {
          state.steps.push({
            id,
            label: event.label,
            status: event.status,
            startedAt: now,
            ...(event.status === "done" || event.status === "failed" || event.status === "skipped" ? { finishedAt: now } : {}),
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(event.detail !== undefined ? { detail: event.detail } : {}),
          });
        }
        if (event.status === "failed") {
          this.#lastFailure.set(runId, {
            stage: event.label,
            ...(event.detail ? { detail: event.detail } : {}),
            specific: true,
          });
        }
        break;
      }
      case "capture": {
        this.#upsertCapture(state, event, now);
        break;
      }
      case "cost": {
        state.cost = {
          ...state.cost,
          ...(event.provider ? { provider: event.provider } : {}),
          ...(event.machineMinutes !== undefined ? { machineMinutes: event.machineMinutes } : {}),
          ...(event.phoneHours !== undefined ? { phoneHours: event.phoneHours } : {}),
          ...(event.estimatedUsd !== undefined ? { estimatedUsd: event.estimatedUsd } : {}),
          ...(event.currency ? { currency: event.currency } : {}),
        };
        break;
      }
      case "link": {
        if (!isSafeHttpUrl(event.url)) break;
        if (!state.links.some((l) => l.url === event.url)) {
          state.links.push({ label: event.label, url: event.url });
        }
        break;
      }
      case "error": {
        state.error = event.message;
        state.failedStage = event.stage ?? state.stage;
        break;
      }
    }
  }

  finishRun(runId: string, status: Exclude<ProgressRunStatus, "running">, result?: McpToolResult): ProgressCardState | undefined {
    const state = this.#runs.get(runId);
    if (!state) return undefined;
    const now = Date.now();
    state.finishedAt = now;
    state.elapsedMs = Math.max(0, now - state.startedAt);

    if (result) {
      this.#ingestToolResult(state, result);
    }

    const effectiveStatus: Exclude<ProgressRunStatus, "running"> =
      status === "cancelled" ? "cancelled" : result?.isError || state.error ? "failed" : status;
    state.status = effectiveStatus;
    state.phase = effectiveStatus === "done" ? "done" : effectiveStatus === "cancelled" ? "cancelled" : "failed";

    for (const step of state.steps) {
      if (step.status === "running") {
        step.status = effectiveStatus === "done" ? "done" : "failed";
        step.finishedAt = now;
        if (step.startedAt !== undefined) step.durationMs = Math.max(0, now - step.startedAt);
      }
    }

    if (effectiveStatus === "failed") {
      const lastFailure = this.#lastFailure.get(runId);
      if (!state.failedStage) state.failedStage = lastFailure?.stage ?? state.stage;
      if (!state.error && lastFailure?.detail) state.error = lastFailure.detail;
    }
    this.#lastFailure.delete(runId);

    const snapshot = this.#snapshot(state);
    this.#prune();
    return snapshot;
  }

  attachToResult(runId: string, result: McpToolResult, status: ProgressRunStatus = result.isError ? "failed" : "done"): McpToolResult {
    const state = status === "running" ? this.getState({ runId }) : this.finishRun(runId, status, result);
    if (!state) return result;
    return {
      ...result,
      _meta: {
        ...(result["_meta"] ?? {}),
        ui: { resourceUri: PROGRESS_CARD_URI },
        progressCard: state,
      },
    };
  }

  attachExisting(runId: string, result: McpToolResult): McpToolResult {
    const existingMeta = result["_meta"];
    if (isRecord(existingMeta) && "progressCard" in existingMeta) return result;
    const state = this.getState({ runId });
    if (!state) return result;
    return {
      ...result,
      _meta: {
        ...(existingMeta ?? {}),
        ui: { resourceUri: PROGRESS_CARD_URI },
        progressCard: state,
      },
    };
  }

  getState(query: { runId?: string; jobId?: string } = {}): ProgressCardState | undefined {
    let state: ProgressCardState | undefined;
    if (query.runId) {
      state = this.#runs.get(query.runId);
    } else if (query.jobId) {
      const mapped = this.#byJobId.get(query.jobId);
      if (mapped) state = this.#runs.get(mapped);
    }
    return state ? this.#snapshot(state) : undefined;
  }

  #ingestToolResult(state: ProgressCardState, result: McpToolResult): void {
    const now = Date.now();
    const textBlock = result.content.find((c): c is { type: "text"; text: string } => c.type === "text");
    const parsed = textBlock ? parseJsonObject(textBlock.text) : undefined;

    if (parsed) {
      if (typeof parsed.machineId === "string") state.machineId = parsed.machineId;
      else if (typeof parsed.id === "string" && state.tool.startsWith("agenthaul_phone_")) state.machineId = parsed.id;

      if (typeof parsed.provider === "string") state.provider = parsed.provider;
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        state.error = parsed.error.trim();
      } else if (result.isError && textBlock && !parsed) {
        state.error = textBlock.text.trim().slice(0, 300);
      }

      if (typeof parsed.prCommentUrl === "string" && isSafeHttpUrl(parsed.prCommentUrl)) {
        this.recordEvent(state.runId, { type: "link", label: "PR Comment", url: parsed.prCommentUrl });
      }
      if (typeof parsed.prArtifactUrl === "string" && isSafeHttpUrl(parsed.prArtifactUrl)) {
        this.recordEvent(state.runId, { type: "link", label: "PR Artifact", url: parsed.prArtifactUrl });
      }
      if (typeof parsed.url === "string" && isSafeHttpUrl(parsed.url)) {
        this.recordEvent(state.runId, { type: "link", label: "Run URL", url: parsed.url });
      }

      // Extract structured steps from agenthaul_check results
      if (Array.isArray(parsed.steps)) {
        const checkSteps: ProgressStep[] = [];
        for (const item of parsed.steps) {
          if (!isRecord(item) || typeof item.name !== "string") continue;
          const ok = item.ok === true;
          const durationMs = typeof item.ms === "number" ? item.ms : typeof item.durationMs === "number" ? item.durationMs : undefined;
          checkSteps.push({
            id: `check-${item.name}`,
            label: item.name,
            status: ok ? "done" : "failed",
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
        }
        if (checkSteps.length > 0) {
          state.steps = checkSteps;
          state.stepIndex = checkSteps.filter((s) => s.status === "done").length;
          state.stepTotal = checkSteps.length;
        }
      }

      // Extract structured legs from agenthaul_phone_shard results
      if (Array.isArray(parsed.legs)) {
        const legSteps: ProgressStep[] = [];
        for (const leg of parsed.legs) {
          if (!isRecord(leg)) continue;
          const rawId = typeof leg.id === "string" ? leg.id : typeof leg.flow === "string" ? leg.flow : undefined;
          const label = rawId ? basenameFromPath(rawId) : `leg-${legSteps.length + 1}`;
          const stepId = rawId ? `leg-${rawId}` : `leg-${legSteps.length + 1}`;
          const ok = leg.ok === true;
          const durationMs = typeof leg.durationMs === "number" ? leg.durationMs : undefined;
          legSteps.push({
            id: stepId,
            label,
            status: ok ? "done" : "failed",
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(typeof leg.error === "string" ? { detail: leg.error } : {}),
          });
        }
        if (legSteps.length > 0) {
          state.steps = legSteps;
          state.stepIndex = legSteps.filter((s) => s.status === "done").length;
          state.stepTotal = legSteps.length;
        }
      }

      // Extract cost/usage if present in result payload
      if (isRecord(parsed.cost)) {
        const machineMinutes =
          typeof parsed.cost.machineMinutes === "number"
            ? parsed.cost.machineMinutes
            : typeof parsed.cost.totalBilledMinutes === "number"
              ? parsed.cost.totalBilledMinutes
              : undefined;
        const phoneHours =
          typeof parsed.cost.phoneHours === "number"
            ? parsed.cost.phoneHours
            : typeof parsed.cost.totalPhoneHours === "number"
              ? parsed.cost.totalPhoneHours
              : undefined;
        this.recordEvent(state.runId, {
          type: "cost",
          ...(typeof parsed.cost.provider === "string" ? { provider: parsed.cost.provider } : {}),
          ...(machineMinutes !== undefined ? { machineMinutes } : {}),
          ...(phoneHours !== undefined ? { phoneHours } : {}),
          ...(typeof parsed.cost.estimatedUsd === "number" ? { estimatedUsd: parsed.cost.estimatedUsd } : {}),
          ...(typeof parsed.cost.currency === "string" ? { currency: parsed.cost.currency } : {}),
        });
      } else if (typeof parsed.phoneMinutes === "number") {
        this.recordEvent(state.runId, {
          type: "cost",
          ...(state.provider ? { provider: state.provider } : {}),
          phoneHours: Number((parsed.phoneMinutes / 60).toFixed(3)),
        });
      }

      // Pair screenshot metadata with inline image blocks and merge published URLs
      const rawShots = Array.isArray(parsed.screenshots)
        ? parsed.screenshots
        : Array.isArray(parsed.shots)
          ? parsed.shots
          : [];
      const rawPublished = Array.isArray(parsed.published) ? parsed.published : [];
      const imageBlocks = result.content.filter(
        (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
      );

      interface PublishedEntry {
        file: string;
        name: string;
        url?: string;
        caption?: string;
        matched: boolean;
      }
      const publishedEntries: PublishedEntry[] = [];
      const publishedByPath = new Map<string, PublishedEntry>();
      const publishedByName = new Map<string, PublishedEntry | "ambiguous">();
      for (const item of rawPublished) {
        if (!isRecord(item)) continue;
        const file = typeof item.file === "string" ? item.file : typeof item.path === "string" ? item.path : undefined;
        if (!file) continue;
        const name = basenameFromPath(file);
        const url = typeof item.url === "string" && isSafeHttpUrl(item.url) ? item.url : undefined;
        const caption =
          typeof item.caption === "string"
            ? item.caption
            : typeof item.description === "string"
              ? item.description
              : undefined;
        const entry: PublishedEntry = {
          file,
          name,
          ...(url ? { url } : {}),
          ...(caption ? { caption } : {}),
          matched: false,
        };
        publishedEntries.push(entry);
        publishedByPath.set(file, entry);
        publishedByName.set(name, publishedByName.has(name) ? "ambiguous" : entry);
      }

      const shotBasenameCounts = new Map<string, number>();
      for (const item of rawShots) {
        if (!isRecord(item)) continue;
        const p = typeof item.path === "string" ? item.path : typeof item.file === "string" ? item.file : undefined;
        if (!p) continue;
        const base = basenameFromPath(p);
        shotBasenameCounts.set(base, (shotBasenameCounts.get(base) ?? 0) + 1);
      }

      if (imageBlocks.length > 0 || rawShots.length > 0) {
        let imgIdx = 0;
        for (let i = 0; i < rawShots.length; i++) {
          const meta = isRecord(rawShots[i]) ? rawShots[i] : undefined;
          const expectsImage =
            typeof meta?.inline === "boolean"
              ? meta.inline
              : meta?.inlineOmittedReason === undefined;
          const img = expectsImage ? imageBlocks[imgIdx++] : undefined;
          const pathOrFile =
            typeof meta?.path === "string"
              ? meta.path
              : typeof meta?.file === "string"
                ? meta.file
                : undefined;
          const name = pathOrFile ? basenameFromPath(pathOrFile) : `capture-${i + 1}.png`;
          const byPath = pathOrFile ? publishedByPath.get(pathOrFile) : undefined;
          const byNameCandidate = publishedByName.get(name);
          const conflictingFullPaths = Boolean(
            pathOrFile &&
            byNameCandidate &&
            byNameCandidate !== "ambiguous" &&
            hasDirectoryComponent(pathOrFile) &&
            hasDirectoryComponent(byNameCandidate.file) &&
            pathOrFile !== byNameCandidate.file,
          );
          const canMatchByName =
            byNameCandidate !== undefined &&
            byNameCandidate !== "ambiguous" &&
            !byNameCandidate.matched &&
            (shotBasenameCounts.get(name) ?? 0) <= 1 &&
            !conflictingFullPaths;
          const pub = byPath ?? (canMatchByName ? byNameCandidate : undefined);
          if (pub) pub.matched = true;
          const caption =
            (typeof meta?.caption === "string" ? meta.caption : undefined) ??
            (typeof meta?.description === "string" ? meta.description : undefined) ??
            pub?.caption;
          const url =
            (typeof meta?.url === "string" && isSafeHttpUrl(meta.url) ? meta.url : undefined) ??
            pub?.url;
          const dataUrl = img ? `data:${img.mimeType};base64,${img.data}` : undefined;
          this.#upsertCapture(
            state,
            {
              ...(pathOrFile ? { key: pathOrFile } : {}),
              name,
              ...(caption ? { caption } : {}),
              ...(url ? { url } : {}),
              ...(dataUrl ? { dataUrl } : {}),
              ...(img ? { mimeType: img.mimeType } : {}),
            },
            now,
          );
        }
        for (let i = rawShots.length; imgIdx < imageBlocks.length; i++, imgIdx++) {
          const img = imageBlocks[imgIdx];
          if (!img) continue;
          this.#upsertCapture(
            state,
            {
              name: `capture-${i + 1}.png`,
              dataUrl: `data:${img.mimeType};base64,${img.data}`,
              mimeType: img.mimeType,
            },
            now,
          );
        }
      }

      for (const pub of publishedEntries) {
        if (pub.matched || !pub.url) continue;
        // Enrich an existing capture by exact key, or unambiguous non-conflicting basename if it lacks a URL
        const exact = state.captures.find((c) => c.key === pub.file);
        if (exact) {
          exact.url = pub.url;
          if (!exact.caption && pub.caption) exact.caption = pub.caption;
          continue;
        }
        const sameName = state.captures.filter((c) => c.name === pub.name);
        const existingCandidate = sameName.length === 1 ? sameName[0] : undefined;
        const conflictingFullPaths = Boolean(
          existingCandidate?.key &&
          hasDirectoryComponent(existingCandidate.key) &&
          hasDirectoryComponent(pub.file) &&
          existingCandidate.key !== pub.file,
        );
        if (existingCandidate && !existingCandidate.url && !conflictingFullPaths) {
          existingCandidate.url = pub.url;
          if (!existingCandidate.caption && pub.caption) existingCandidate.caption = pub.caption;
          continue;
        }
        this.#upsertCapture(
          state,
          {
            key: pub.file,
            name: pub.name,
            ...(pub.caption ? { caption: pub.caption } : {}),
            url: pub.url,
          },
          now,
        );
      }
    } else if (result.isError && textBlock) {
      state.error = textBlock.text.trim().slice(0, 300);
    }
  }

  #upsertCapture(
    state: ProgressCardState,
    entry: { key?: string; name: string; caption?: string; url?: string; dataUrl?: string; mimeType?: string },
    now: number,
  ): void {
    const safeUrl = entry.url && isSafeHttpUrl(entry.url) ? entry.url : undefined;
    if (!safeUrl && !entry.dataUrl) return;
    const existing = entry.key !== undefined
      ? state.captures.find((c) => c.key === entry.key)
      : state.captures.find((c) => c.key === undefined && c.name === entry.name);
    if (existing) {
      if (safeUrl) existing.url = safeUrl;
      if (entry.dataUrl) existing.dataUrl = entry.dataUrl;
      if (entry.caption) existing.caption = entry.caption;
      if (entry.mimeType) existing.mimeType = entry.mimeType;
      return;
    }
    if (state.captures.length >= MAX_CAPTURES_PER_RUN) {
      state.captures.shift();
    }
    state.captures.push({
      ...(entry.key !== undefined ? { key: entry.key } : {}),
      name: entry.name,
      ...(entry.caption ? { caption: entry.caption } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(entry.dataUrl ? { dataUrl: entry.dataUrl } : {}),
      ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
      capturedAt: now,
    });
  }

  #snapshot(state: ProgressCardState): ProgressCardState {
    const elapsedMs = state.finishedAt !== undefined
      ? Math.max(0, state.finishedAt - state.startedAt)
      : Math.max(0, Date.now() - state.startedAt);
    let cost = state.cost ? { ...state.cost } : undefined;
    if (state.machineId && elapsedMs > 0 && (!cost || (cost.phoneHours === undefined && cost.machineMinutes === undefined))) {
      const minutes = elapsedMs / 60_000;
      const isPhone = state.tool.startsWith("agenthaul_phone_");
      cost = {
        ...(cost ?? {}),
        ...(state.provider ? { provider: state.provider } : {}),
        ...(isPhone
          ? { phoneHours: Number((minutes / 60).toFixed(4)) }
          : { machineMinutes: Number(minutes.toFixed(2)) }),
      };
    }
    return {
      ...state,
      elapsedMs,
      steps: state.steps.map((s) => ({ ...s })),
      captures: state.captures.map((c) => ({ ...c })),
      ...(cost ? { cost } : {}),
      links: state.links.map((l) => ({ ...l })),
    };
  }

  #prune(): void {
    const terminal: Array<{ id: string; finishedAt: number; seq: number }> = [];
    for (let i = 0; i < this.#order.length; i++) {
      const id = this.#order[i];
      if (!id) continue;
      const state = this.#runs.get(id);
      if (!state || state.status !== "running") {
        terminal.push({ id, finishedAt: state?.finishedAt ?? 0, seq: i });
      }
    }
    if (terminal.length <= MAX_RETAINED_RUNS) return;
    terminal.sort((a, b) => a.finishedAt - b.finishedAt || a.seq - b.seq);
    const evict = new Set(terminal.slice(0, terminal.length - MAX_RETAINED_RUNS).map((t) => t.id));
    for (const id of evict) {
      const state = this.#runs.get(id);
      if (state?.jobId) this.#byJobId.delete(state.jobId);
      this.#runs.delete(id);
      this.#lastFailure.delete(id);
    }
    for (let i = this.#order.length - 1; i >= 0; i--) {
      const id = this.#order[i];
      if (!id || evict.has(id)) this.#order.splice(i, 1);
    }
  }
}

export function registerUiResources(mcp: SdkServer): void {
  mcp.registerResource(
    "Agenthaul Live Progress Card",
    PROGRESS_CARD_URI,
    {
      description: "Interactive MCP Apps progress card showing live execution stages, screenshots, elapsed time, and cost.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: true,
        },
      },
    },
    () => ({
      contents: [
        {
          uri: PROGRESS_CARD_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: renderProgressCardHtml(),
        },
      ],
    }),
  );
}
