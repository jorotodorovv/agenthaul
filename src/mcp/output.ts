import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PROGRESS_STATE_TOOL_NAME } from "./progress-card.js";
import type { McpToolResult } from "./tools.js";

export const MCP_TOOLSET_PROFILES = ["full", "core", "phone"] as const;
export type McpToolsetProfile = (typeof MCP_TOOLSET_PROFILES)[number];

export const MCP_TOOLSET_ENV = "AGENTHAUL_MCP_TOOLSET";

export const DEFAULT_MAX_LOG_LINES = 100;
export const DEFAULT_MAX_LOG_BYTES = 16 * 1024;
export const DEFAULT_MAX_LOG_HITS = 50;
export const DEFAULT_MAX_INLINE_IMAGES = 4;
export const DEFAULT_MAX_INLINE_IMAGE_BYTES = 512 * 1024;
const MAX_TRACKED_MEDIA_HASHES = 256;

export interface McpOutputBudgetOptions {
  /** Maximum lines kept in an inline log tail (default 100). */
  maxLogLines?: number;
  /** Maximum UTF-8 bytes kept in an inline log tail (default 16384). */
  maxLogBytes?: number;
  /** Maximum matching logcat hit lines returned inline (default 50). */
  maxLogHits?: number;
  /** Maximum inline PNG image blocks per tool response when `includeImages: true` (default 4). */
  maxInlineImages?: number;
  /** Maximum cumulative raw image bytes attached inline per response when `includeImages: true` (default 524288). */
  maxInlineImageBytes?: number;
}

export interface CappedLogTail {
  /** Tail text, capped to at most `maxLogLines` lines and `maxLogBytes` UTF-8 bytes. */
  text: string;
  /** True when leading lines or bytes were omitted to stay within the output budget. */
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  shownLines: number;
  shownBytes: number;
  omittedLines: number;
  omittedBytes: number;
}

export interface CappedLogFile extends CappedLogTail {
  logFile: string;
  /** True when writing to `logFile` failed mid-run; the in-memory capped tail is still preserved. */
  logIncomplete?: boolean;
  /** Underlying write error message when `logIncomplete` is true. */
  logWriteError?: string;
}

export interface MediaSummary {
  path: string;
  caption?: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  sha256: string;
  inline?: boolean;
  inlineOmittedReason?: "duplicate" | "budget_exceeded";
}

export interface ToolSizeMetric {
  name: string;
  jsonChars: number;
  jsonBytes: number;
  estimatedTokens: number;
}

export interface ToolListMetrics {
  toolCount: number;
  jsonChars: number;
  jsonBytes: number;
  /** Rough character-based token estimate (`Math.ceil(jsonChars / 4)`). */
  estimatedTokens: number;
  tools: ToolSizeMetric[];
}

export function parseToolsetProfile(raw: string, source = "--toolset"): McpToolsetProfile {
  const normalized = raw.trim().toLowerCase();
  if ((MCP_TOOLSET_PROFILES as readonly string[]).includes(normalized)) {
    return normalized as McpToolsetProfile;
  }
  throw new Error(`Invalid ${source} "${raw}". Expected one of: ${MCP_TOOLSET_PROFILES.join(", ")}.`);
}

export function resolveToolsetProfile(explicit?: McpToolsetProfile): McpToolsetProfile {
  if (explicit !== undefined) return parseToolsetProfile(explicit, "toolset");
  const fromEnv = process.env[MCP_TOOLSET_ENV]?.trim();
  if (fromEnv) return parseToolsetProfile(fromEnv, MCP_TOOLSET_ENV);
  return "full";
}

/** Check whether an MCP tool name belongs to the selected toolset profile. */
export function isToolInProfile(name: string, profile: McpToolsetProfile): boolean {
  if (profile === "full" || name === PROGRESS_STATE_TOOL_NAME) return true;
  if (profile === "core") {
    return (
      name === "agenthaul_check" ||
      name === "agenthaul_run" ||
      name === "agenthaul_job" ||
      name === "agenthaul_workspace" ||
      name.startsWith("agenthaul_tool_")
    );
  }
  return (
    name.startsWith("agenthaul_phone_") ||
    name === "agenthaul_ios_run" ||
    name === "agenthaul_job" ||
    name === "agenthaul_publish" ||
    name.startsWith("agenthaul_tool_")
  );
}

function positiveInt(value: number | undefined, envName: string, fallback: number): number {
  if (value !== undefined) {
    if (Number.isSafeInteger(value) && value > 0) return value;
    throw new Error(`Invalid MCP output budget option: expected a positive integer, got ${String(value)}.`);
  }
  const raw = process.env[envName]?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function resolveOutputBudget(options: McpOutputBudgetOptions = {}): Required<McpOutputBudgetOptions> {
  return {
    maxLogLines: positiveInt(options.maxLogLines, "AGENTHAUL_MCP_MAX_LOG_LINES", DEFAULT_MAX_LOG_LINES),
    maxLogBytes: positiveInt(options.maxLogBytes, "AGENTHAUL_MCP_MAX_LOG_BYTES", DEFAULT_MAX_LOG_BYTES),
    maxLogHits: positiveInt(options.maxLogHits, "AGENTHAUL_MCP_MAX_LOG_HITS", DEFAULT_MAX_LOG_HITS),
    maxInlineImages: positiveInt(options.maxInlineImages, "AGENTHAUL_MCP_MAX_INLINE_IMAGES", DEFAULT_MAX_INLINE_IMAGES),
    maxInlineImageBytes: positiveInt(
      options.maxInlineImageBytes,
      "AGENTHAUL_MCP_MAX_INLINE_IMAGE_BYTES",
      DEFAULT_MAX_INLINE_IMAGE_BYTES,
    ),
  };
}

/** Slice the trailing `maxBytes` UTF-8 bytes of `text` without splitting multi-byte code points. */
function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) so we land on a character boundary.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (!trimmed) return [""];
  return trimmed.split("\n");
}

function capLogLines(
  lines: readonly string[],
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes"> = {},
): CappedLogTail {
  const maxLines = budget.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const maxBytes = budget.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const joined = lines.join("\n");
  const totalBytes = Buffer.byteLength(joined, "utf8");
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      text: joined,
      truncated: false,
      totalLines,
      totalBytes,
      shownLines: totalLines,
      shownBytes: totalBytes,
      omittedLines: 0,
      omittedBytes: 0,
    };
  }

  const candidate = lines.slice(-maxLines);
  const kept: string[] = [];
  let bytes = 0;
  for (let i = candidate.length - 1; i >= 0; i--) {
    const line = candidate[i] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const extra = kept.length > 0 ? lineBytes + 1 : lineBytes;
    if (bytes + extra <= maxBytes) {
      kept.push(line);
      bytes += extra;
    } else if (kept.length === 0) {
      const sliced = sliceUtf8Tail(line, maxBytes);
      kept.push(sliced);
      bytes = Buffer.byteLength(sliced, "utf8");
      break;
    } else {
      break;
    }
  }
  kept.reverse();

  const tailText = kept.join("\n");
  const shownBytes = Buffer.byteLength(tailText, "utf8");
  const shownLines = kept.length;
  return {
    text: tailText,
    truncated: true,
    totalLines,
    totalBytes,
    shownLines,
    shownBytes,
    omittedLines: Math.max(0, totalLines - shownLines),
    omittedBytes: Math.max(0, totalBytes - shownBytes),
  };
}

/** Cap arbitrary log text to its trailing lines within both line and UTF-8 byte budgets. */
export function capLogTail(
  text: string,
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes"> = {},
): CappedLogTail {
  const maxLines = budget.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const maxBytes = budget.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = splitLines(text);
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      text,
      truncated: false,
      totalLines,
      totalBytes,
      shownLines: totalLines,
      shownBytes: totalBytes,
      omittedLines: 0,
      omittedBytes: 0,
    };
  }

  const capped = capLogLines(lines, { maxLogLines: maxLines, maxLogBytes: maxBytes });
  return {
    text: capped.text,
    truncated: true,
    totalLines,
    totalBytes,
    shownLines: capped.shownLines,
    shownBytes: capped.shownBytes,
    omittedLines: Math.max(0, totalLines - capped.shownLines),
    omittedBytes: Math.max(0, totalBytes - capped.shownBytes),
  };
}

/** Read a local log file and return its capped tail along with the file path pointer. */
export function capLogFile(
  logFile: string,
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes"> = {},
): CappedLogFile {
  const content = readFileSync(logFile, "utf8");
  return { logFile, ...capLogTail(content, budget) };
}

/** Write full text to a local file and return its capped tail + path pointer. */
export function writeAndCapLog(
  logFile: string,
  text: string,
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes"> = {},
): CappedLogFile {
  mkdirSync(dirname(logFile), { recursive: true });
  writeFileSync(logFile, text, "utf8");
  return { logFile, ...capLogTail(text, budget) };
}

/**
 * Stream lines to a local log file while retaining only a bounded rolling tail in memory.
 * Prevents large remote command outputs from exhausting worker memory or LLM context.
 */
export function createLogCapture(
  logFile: string,
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes"> = {},
) {
  const maxLines = budget.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const maxBytes = budget.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  mkdirSync(dirname(logFile), { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const ring: string[] = [];
  let totalLines = 0;
  let totalBytes = 0;
  let logWriteFailed = false;
  let logWriteError: string | undefined;

  return {
    logFile,
    push(line: string): void {
      if (!logWriteFailed) {
        try {
          appendFileSync(logFile, `${line}\n`, "utf8");
        } catch (err) {
          logWriteFailed = true;
          logWriteError = err instanceof Error ? err.message : String(err);
        }
      }
      const lineBytes = Buffer.byteLength(line, "utf8");
      totalBytes += totalLines === 0 ? lineBytes : lineBytes + 1;
      totalLines++;
      ring.push(line);
      if (ring.length > maxLines) ring.shift();
    },
    finish(): CappedLogFile {
      const capped = capLogLines(ring, { maxLogLines: maxLines, maxLogBytes: maxBytes });
      const truncated = totalLines > capped.shownLines || totalBytes > capped.shownBytes;
      return {
        logFile,
        text: capped.text,
        truncated,
        totalLines,
        totalBytes,
        shownLines: capped.shownLines,
        shownBytes: capped.shownBytes,
        omittedLines: Math.max(0, totalLines - capped.shownLines),
        omittedBytes: Math.max(0, totalBytes - capped.shownBytes),
        ...(logWriteFailed ? { logIncomplete: true, ...(logWriteError ? { logWriteError } : {}) } : {}),
      };
    },
  };
}

export interface CappedActOutputs {
  outputs?: string[];
  outputsFile?: string;
  outputsTruncated?: boolean;
  totalOutputs?: number;
  omittedOutputs?: number;
  totalLines?: number;
  totalBytes?: number;
  omittedLines?: number;
  omittedBytes?: number;
}

/**
 * Cap an array of `adb` step outputs with cumulative UTF-8 byte and line budgets.
 * When the combined outputs exceed the budget, persists all full outputs to `allocateFile()`
 * and returns the capped trailing outputs along with the file pointer and truncation metadata.
 */
export function capActOutputs(
  outputs: readonly string[] | undefined,
  allocateFile: () => string,
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes"> = {},
): CappedActOutputs {
  if (outputs === undefined) return {};
  if (outputs.length === 0) return { outputs: [] };

  const maxLines = budget.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const maxBytes = budget.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;

  let totalLines = 0;
  let totalBytes = 0;
  const entryMeta = outputs.map((entry) => {
    const lines = Math.max(1, splitLines(entry).length);
    const bytes = Buffer.byteLength(entry, "utf8");
    totalLines += lines;
    totalBytes += bytes;
    return { entry, lines, bytes };
  });

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { outputs: [...outputs] };
  }

  const outputsFile = allocateFile();
  mkdirSync(dirname(outputsFile), { recursive: true });
  const fullText =
    outputs.length === 1
      ? (outputs[0] ?? "")
      : outputs.map((out, i) => `=== adb output ${i + 1} ===\n${out.endsWith("\n") ? out : `${out}\n`}`).join("\n");
  writeFileSync(outputsFile, fullText, "utf8");

  let remainingLines = maxLines;
  let remainingBytes = maxBytes;
  let shownLines = 0;
  let shownBytes = 0;
  const kept: string[] = [];

  for (let i = entryMeta.length - 1; i >= 0; i--) {
    if (remainingLines <= 0 || remainingBytes <= 0) break;
    const item = entryMeta[i];
    if (!item) continue;
    if (item.lines <= remainingLines && item.bytes <= remainingBytes) {
      kept.push(item.entry);
      remainingLines -= item.lines;
      remainingBytes -= item.bytes;
      shownLines += item.lines;
      shownBytes += item.bytes;
    } else if (kept.length === 0) {
      const capped = capLogTail(item.entry, { maxLogLines: remainingLines, maxLogBytes: remainingBytes });
      kept.push(capped.text);
      shownLines = capped.shownLines;
      shownBytes = capped.shownBytes;
      break;
    } else {
      break;
    }
  }
  kept.reverse();

  return {
    outputs: kept,
    outputsFile,
    outputsTruncated: true,
    totalOutputs: outputs.length,
    omittedOutputs: Math.max(0, outputs.length - kept.length),
    totalLines,
    totalBytes,
    omittedLines: Math.max(0, totalLines - shownLines),
    omittedBytes: Math.max(0, totalBytes - shownBytes),
  };
}

/** Persist full logcat to disk and return a budget-capped summary for MCP responses. */
export function capLogcatResult(
  logcat: { text: string; hits: string[] },
  logFile: string,
  budget: Pick<McpOutputBudgetOptions, "maxLogLines" | "maxLogBytes" | "maxLogHits"> = {},
) {
  const capped = writeAndCapLog(logFile, logcat.text, budget);
  const maxHits = budget.maxLogHits ?? DEFAULT_MAX_LOG_HITS;
  const maxHitBytes = budget.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const candidateHits = logcat.hits.length > maxHits ? logcat.hits.slice(-maxHits) : logcat.hits;
  const keptHits: string[] = [];
  let hitBytes = 0;
  let hitLineTruncated = false;
  for (let i = candidateHits.length - 1; i >= 0; i--) {
    const line = candidateHits[i] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const extra = keptHits.length > 0 ? lineBytes + 1 : lineBytes;
    if (hitBytes + extra <= maxHitBytes) {
      keptHits.push(line);
      hitBytes += extra;
    } else if (keptHits.length === 0) {
      const sliced = sliceUtf8Tail(line, maxHitBytes);
      keptHits.push(sliced);
      hitBytes = Buffer.byteLength(sliced, "utf8");
      hitLineTruncated = true;
      break;
    } else {
      break;
    }
  }
  keptHits.reverse();
  const omittedHits = Math.max(0, logcat.hits.length - keptHits.length);
  const hitsTruncated = omittedHits > 0 || hitLineTruncated;
  return {
    text: capped.text,
    hits: keptHits,
    logFile: capped.logFile,
    ...(capped.truncated
      ? {
          truncated: true,
          totalLines: capped.totalLines,
          totalBytes: capped.totalBytes,
          omittedLines: capped.omittedLines,
          omittedBytes: capped.omittedBytes,
        }
      : {}),
    ...(hitsTruncated
      ? {
          hitsTruncated: true,
          totalHits: logcat.hits.length,
          ...(omittedHits > 0 ? { omittedHits } : {}),
        }
      : {}),
  };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Parse PNG width and height from the 24-byte header + IHDR chunk (zero dependencies). */
export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 24) return undefined;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return undefined;
  }
  // Bytes 12..15 must be ASCII "IHDR".
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return undefined;
  return { width, height };
}

/**
 * Formats screenshot/media metadata with local file paths and enforces per-response
 * inline byte/count caps plus cross-call deduplication when `includeImages: true`.
 */
export class InlineMediaTracker {
  readonly #sentHashes = new Set<string>();
  readonly #crossCallDedup: boolean;

  constructor(options: { crossCallDedup?: boolean } = {}) {
    this.#crossCallDedup = options.crossCallDedup ?? true;
  }

  #remember(hash: string): void {
    this.#sentHashes.add(hash);
    if (this.#sentHashes.size > MAX_TRACKED_MEDIA_HASHES) {
      const oldest = this.#sentHashes.values().next().value;
      if (oldest !== undefined) this.#sentHashes.delete(oldest);
    }
  }

  formatMedia(
    shots: readonly { path: string; bytes: Uint8Array; caption?: string }[],
    options: { includeImages: boolean; budget: Required<McpOutputBudgetOptions> },
  ): { metadata: MediaSummary[]; blocks: Array<{ type: "image"; data: string; mimeType: string }> } {
    const metadata: MediaSummary[] = [];
    const blocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
    const seenInResponse = new Set<string>();
    let inlineBytes = 0;

    for (const shot of shots) {
      const fullHash = createHash("sha256").update(shot.bytes).digest("hex");
      const dims = parsePngDimensions(shot.bytes);
      const base: MediaSummary = {
        path: shot.path,
        ...(shot.caption !== undefined ? { caption: shot.caption } : {}),
        mimeType: "image/png",
        bytes: shot.bytes.byteLength,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        sha256: fullHash.slice(0, 12),
      };

      if (!options.includeImages) {
        metadata.push(base);
        continue;
      }

      if (seenInResponse.has(fullHash) || (this.#crossCallDedup && this.#sentHashes.has(fullHash))) {
        metadata.push({ ...base, inline: false, inlineOmittedReason: "duplicate" });
        continue;
      }

      if (
        blocks.length >= options.budget.maxInlineImages ||
        inlineBytes + shot.bytes.byteLength > options.budget.maxInlineImageBytes
      ) {
        metadata.push({ ...base, inline: false, inlineOmittedReason: "budget_exceeded" });
        continue;
      }

      seenInResponse.add(fullHash);
      if (this.#crossCallDedup) this.#remember(fullHash);
      inlineBytes += shot.bytes.byteLength;
      blocks.push({
        type: "image",
        data: Buffer.from(shot.bytes).toString("base64"),
        mimeType: "image/png",
      });
      metadata.push({ ...base, inline: true });
    }

    return { metadata, blocks };
  }
}

/** Return a copy of an MCP tool result with inline image blocks removed (for repeated job polls). */
export function stripInlineImages(result: McpToolResult): McpToolResult {
  const hasImages = result.content.some((block) => block.type === "image");
  if (!hasImages) return result;
  return {
    ...result,
    content: result.content.filter((block) => block.type !== "image"),
  };
}

/** Measure exact JSON size and rough token estimate (`chars / 4`) for an MCP `tools/list` response. */
export function measureToolList(
  tools: readonly { name: string; description?: string | undefined; inputSchema?: unknown }[],
): ToolListMetrics {
  const fullJson = JSON.stringify(tools);
  const perTool: ToolSizeMetric[] = tools.map((tool) => {
    const json = JSON.stringify(tool);
    return {
      name: tool.name,
      jsonChars: json.length,
      jsonBytes: Buffer.byteLength(json, "utf8"),
      estimatedTokens: Math.ceil(json.length / 4),
    };
  });
  return {
    toolCount: tools.length,
    jsonChars: fullJson.length,
    jsonBytes: Buffer.byteLength(fullJson, "utf8"),
    estimatedTokens: Math.ceil(fullJson.length / 4),
    tools: perTool,
  };
}
