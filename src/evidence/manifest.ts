import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { contentTypeOf } from "../sinks/types.js";

/** Current schema version for serialized evidence manifests. */
export const EVIDENCE_MANIFEST_SCHEMA_VERSION = 1 as const;

/** Structured viewport dimensions for a capture. */
export interface EvidenceViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

/** Optional generic cost estimate attached to a capture or manifest. */
export interface EvidenceCostEstimate {
  /** Estimated monetary cost in USD, if known. */
  usd?: number;
  /** Optional unit-based resource estimate (for example `1.5` with `unit: "machineMinutes"`). */
  amount?: number;
  /** Unit name for `amount` (for example `"machineMinutes"`, `"vcpuHours"`, `"phoneHours"`). */
  unit?: string;
  /** Optional short billing or pricing note. */
  note?: string;
}

/** A single uploaded or local artifact produced by a capture. */
export interface EvidenceArtifact {
  /** Relative filename or logical artifact name. */
  name: string;
  /** Uploaded URL, if published to a sink. */
  url?: string;
  /** Local file path, if retained locally. */
  path?: string;
  /** Optional role label (for example `"base"`, `"head"`). */
  role?: string;
  /** Optional MIME content type. */
  contentType?: string;
}

/** A single paired artifact after uploading to a sink. */
export interface PublishedEvidencePair {
  /** Relative filename. */
  name: string;
  /** Uploaded URL for the base ref file, if present. */
  baseUrl?: string;
  /** Uploaded URL for the head ref file, if present. */
  headUrl?: string;
}

/** Published result for one capture unit. */
export interface PublishedEvidenceCapture {
  name: string;
  pairs: PublishedEvidencePair[];
}

/** Structured manifest entry for a single capture unit. */
export interface EvidenceManifestCapture {
  /** Capture unit name. */
  captureName: string;
  /** Git commit SHA captured. */
  commitSha: string;
  /** Optional device label (for example `"Pixel 7"`, `"iPhone 16"`). */
  device?: string;
  /** Optional viewport specification (for example `"1280x720"` or `{ width: 1280, height: 720 }`). */
  viewport?: string | EvidenceViewport;
  /** Shell command executed to produce this capture. */
  command: string;
  /** Execution duration in milliseconds. */
  durationMs: number;
  /** Optional cost estimate for this capture. */
  costEstimate?: EvidenceCostEstimate;
  /** Consumer-supplied notes describing what was not checked for this capture. */
  notChecked: string[];
  /** Individual uploaded or local artifacts produced by this capture. */
  artifacts: EvidenceArtifact[];
  /** Paired base/head artifacts, when produced by a paired capture. */
  pairs: PublishedEvidencePair[];
}

/** Generic structured evidence manifest supporting JSON serialization and PR markdown rendering. */
export interface EvidenceManifest {
  /** Schema version for forward-compatible JSON consumers. */
  schemaVersion: typeof EVIDENCE_MANIFEST_SCHEMA_VERSION;
  /** ISO-8601 timestamp when the manifest was created. */
  createdAt: string;
  /** Primary git commit SHA (head commit) recorded for this run. */
  commitSha: string;
  /** True when the live head working tree had uncommitted changes during capture. */
  dirty?: boolean;
  /** Optional base git ref (for paired runs). */
  baseRef?: string;
  /** Optional base git commit SHA (for paired runs). */
  baseCommitSha?: string;
  /** Optional head git ref (for paired runs). */
  headRef?: string;
  /** Single-capture convenience field, set when `captures.length === 1`. */
  captureName?: string;
  /** Single-capture convenience field, set when `captures.length === 1` and defined. */
  device?: string;
  /** Single-capture convenience field, set when `captures.length === 1` and defined. */
  viewport?: string | EvidenceViewport;
  /** Single-capture convenience field, set when `captures.length === 1`. */
  command?: string;
  /** Total execution duration across all captures in milliseconds. */
  durationMs: number;
  /** Optional aggregated or explicit cost estimate for the run. */
  costEstimate?: EvidenceCostEstimate;
  /** Consumer-supplied notes describing what was not checked. */
  notChecked: string[];
  /** Flattened list of all artifacts across captures. */
  artifacts: EvidenceArtifact[];
  /** Per-capture structured manifest entries. */
  captures: EvidenceManifestCapture[];
}

export const EvidenceViewportSchema = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  deviceScaleFactor: z.number().positive().exactOptional(),
});

export const EvidenceViewportInputSchema = z.union([z.string().trim().min(1), EvidenceViewportSchema]);

export const EvidenceCostEstimateSchema = z
  .strictObject({
    usd: z.number().finite().nonnegative().exactOptional(),
    amount: z.number().finite().nonnegative().exactOptional(),
    unit: z.string().trim().min(1).exactOptional(),
    note: z.string().trim().min(1).exactOptional(),
  })
  .refine(
    (v) => v.usd !== undefined || v.amount !== undefined || v.note !== undefined,
    "costEstimate requires at least one of usd, amount, or note",
  )
  .refine(
    (v) => v.amount === undefined || v.unit !== undefined,
    "costEstimate.amount requires costEstimate.unit",
  );

export const EvidenceArtifactSchema = z.strictObject({
  name: z.string().min(1),
  url: z.string().min(1).exactOptional(),
  path: z.string().min(1).exactOptional(),
  role: z.string().min(1).exactOptional(),
  contentType: z.string().min(1).exactOptional(),
});

export const PublishedEvidencePairSchema = z.strictObject({
  name: z.string().min(1),
  baseUrl: z.string().min(1).exactOptional(),
  headUrl: z.string().min(1).exactOptional(),
});

export const EvidenceManifestCaptureSchema = z.strictObject({
  captureName: z.string().min(1),
  commitSha: z.string().min(1),
  device: z.string().min(1).exactOptional(),
  viewport: EvidenceViewportInputSchema.exactOptional(),
  command: z.string().min(1),
  durationMs: z.number().finite().nonnegative(),
  costEstimate: EvidenceCostEstimateSchema.exactOptional(),
  notChecked: z.array(z.string().min(1)),
  artifacts: z.array(EvidenceArtifactSchema),
  pairs: z.array(PublishedEvidencePairSchema),
});

export const EvidenceManifestSchema = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_MANIFEST_SCHEMA_VERSION),
  createdAt: z.string().min(1),
  commitSha: z.string().min(1),
  dirty: z.boolean().exactOptional(),
  baseRef: z.string().min(1).exactOptional(),
  baseCommitSha: z.string().min(1).exactOptional(),
  headRef: z.string().min(1).exactOptional(),
  captureName: z.string().min(1).exactOptional(),
  device: z.string().min(1).exactOptional(),
  viewport: EvidenceViewportInputSchema.exactOptional(),
  command: z.string().min(1).exactOptional(),
  durationMs: z.number().finite().nonnegative(),
  costEstimate: EvidenceCostEstimateSchema.exactOptional(),
  notChecked: z.array(z.string().min(1)),
  artifacts: z.array(EvidenceArtifactSchema),
  captures: z.array(EvidenceManifestCaptureSchema).min(1),
});

/** Input for a single capture entry when building an `EvidenceManifest`. */
export interface EvidenceManifestCaptureInput {
  captureName: string;
  commitSha?: string;
  device?: string;
  viewport?: string | EvidenceViewport;
  command: string;
  durationMs: number;
  costEstimate?: EvidenceCostEstimate;
  notChecked?: readonly string[];
  artifacts?: readonly EvidenceArtifact[];
  pairs?: readonly PublishedEvidencePair[];
}

/** Input accepted by `createEvidenceManifest` for a single capture. */
export interface SingleCaptureManifestInput extends EvidenceManifestCaptureInput {
  commitSha: string;
  dirty?: boolean;
  baseRef?: string;
  baseCommitSha?: string;
  headRef?: string;
  createdAt?: string;
  captures?: never;
}

/** Input accepted by `createEvidenceManifest` for one or more captures. */
export interface MultiCaptureManifestInput {
  commitSha: string;
  dirty?: boolean;
  baseRef?: string;
  baseCommitSha?: string;
  headRef?: string;
  createdAt?: string;
  costEstimate?: EvidenceCostEstimate;
  notChecked?: readonly string[];
  captures: readonly EvidenceManifestCaptureInput[];
}

export type CreateEvidenceManifestInput = SingleCaptureManifestInput | MultiCaptureManifestInput;

export interface EvidenceManifestMarkdownOptions {
  /** Heading title (default `"Evidence"`). */
  title?: string;
  /** Include per-capture paired/single artifact tables beneath the manifest summary table (default `true`). */
  includeArtifacts?: boolean;
}

function normalizeNotes(notes?: readonly string[]): string[] {
  if (!notes?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of notes) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeViewport(viewport?: string | EvidenceViewport): string | EvidenceViewport | undefined {
  if (viewport === undefined) return undefined;
  if (typeof viewport === "string") {
    const trimmed = viewport.trim();
    return trimmed || undefined;
  }
  return {
    width: viewport.width,
    height: viewport.height,
    ...(viewport.deviceScaleFactor !== undefined ? { deviceScaleFactor: viewport.deviceScaleFactor } : {}),
  };
}

function normalizeCostEstimate(cost?: EvidenceCostEstimate): EvidenceCostEstimate | undefined {
  if (!cost) return undefined;
  const note = cost.note?.trim();
  const unit = cost.unit?.trim();
  return {
    ...(cost.usd !== undefined ? { usd: cost.usd } : {}),
    ...(cost.amount !== undefined ? { amount: cost.amount } : {}),
    ...(unit ? { unit } : {}),
    ...(note ? { note } : {}),
  };
}

function artifactsFromPairs(pairs: readonly PublishedEvidencePair[]): EvidenceArtifact[] {
  const out: EvidenceArtifact[] = [];
  for (const pair of pairs) {
    const contentType = contentTypeOf(pair.name);
    if (pair.baseUrl) {
      out.push({ name: pair.name, url: pair.baseUrl, role: "base", contentType });
    }
    if (pair.headUrl) {
      out.push({ name: pair.name, url: pair.headUrl, role: "head", contentType });
    }
  }
  return out;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function aggregateCostEstimates(captures: readonly EvidenceManifestCapture[]): EvidenceCostEstimate | undefined {
  const costs = captures.map((c) => c.costEstimate).filter((c): c is EvidenceCostEstimate => c !== undefined);
  if (!captures.length || costs.length !== captures.length) return undefined;
  if (costs.length === 1 && captures.length === 1) return costs[0];

  const usdValues = costs.map((c) => c.usd).filter((v): v is number => v !== undefined);
  const totalUsd = usdValues.length === costs.length && usdValues.length > 0
    ? roundCost(usdValues.reduce((sum, v) => sum + v, 0))
    : undefined;

  const units = new Set(costs.map((c) => c.unit).filter((u): u is string => u !== undefined));
  const amounts = costs.map((c) => c.amount).filter((v): v is number => v !== undefined);
  const sharedUnit = units.size === 1 ? [...units][0] : undefined;
  const totalAmount =
    sharedUnit && amounts.length === costs.length
      ? roundCost(amounts.reduce((sum, v) => sum + v, 0))
      : undefined;

  if (totalUsd === undefined && totalAmount === undefined) return undefined;
  return {
    ...(totalUsd !== undefined ? { usd: totalUsd } : {}),
    ...(totalAmount !== undefined && sharedUnit ? { amount: totalAmount, unit: sharedUnit } : {}),
  };
}

function normalizeCapture(
  input: EvidenceManifestCaptureInput,
  defaultCommitSha: string,
): EvidenceManifestCapture {
  const pairs: PublishedEvidencePair[] = (input.pairs ?? []).map((p) => ({
    name: p.name,
    ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
    ...(p.headUrl !== undefined ? { headUrl: p.headUrl } : {}),
  }));
  const artifacts: EvidenceArtifact[] =
    input.artifacts !== undefined
      ? input.artifacts.map((a) => ({
          name: a.name,
          ...(a.url !== undefined ? { url: a.url } : {}),
          ...(a.path !== undefined ? { path: a.path } : {}),
          ...(a.role !== undefined ? { role: a.role } : {}),
          ...(a.contentType !== undefined ? { contentType: a.contentType } : {}),
        }))
      : artifactsFromPairs(pairs);

  const device = input.device?.trim();
  const viewport = normalizeViewport(input.viewport);
  const costEstimate = normalizeCostEstimate(input.costEstimate);

  return {
    captureName: input.captureName.trim(),
    commitSha: (input.commitSha ?? defaultCommitSha).trim(),
    ...(device ? { device } : {}),
    ...(viewport !== undefined ? { viewport } : {}),
    command: input.command,
    durationMs: input.durationMs,
    ...(costEstimate !== undefined ? { costEstimate } : {}),
    notChecked: normalizeNotes(input.notChecked),
    artifacts,
    pairs,
  };
}

function isMultiCaptureInput(input: CreateEvidenceManifestInput): input is MultiCaptureManifestInput {
  return Array.isArray(input.captures);
}

/** Build and validate a generic structured `EvidenceManifest` from one or more captures. */
export function createEvidenceManifest(input: CreateEvidenceManifestInput): EvidenceManifest {
  const isMulti = isMultiCaptureInput(input);
  const rawCaptures: readonly EvidenceManifestCaptureInput[] = isMulti
    ? input.captures
    : [input];

  if (!rawCaptures.length) {
    throw new Error("Evidence manifest requires at least one capture.");
  }

  const commitSha = input.commitSha.trim();
  const captures = rawCaptures.map((c) => normalizeCapture(c, commitSha));
  const durationMs = captures.reduce((sum, c) => sum + c.durationMs, 0);
  const artifacts = captures.flatMap((c) => c.artifacts);
  const first = captures[0];
  const topNotChecked = isMulti
    ? normalizeNotes(input.notChecked)
    : (first?.notChecked ?? []);
  const costEstimate = isMulti
    ? (normalizeCostEstimate(input.costEstimate) ?? aggregateCostEstimates(captures))
    : first?.costEstimate;

  const single = captures.length === 1 ? captures[0] : undefined;
  const manifest: EvidenceManifest = {
    schemaVersion: EVIDENCE_MANIFEST_SCHEMA_VERSION,
    createdAt: input.createdAt ?? new Date().toISOString(),
    commitSha,
    ...(input.dirty ? { dirty: true } : {}),
    ...(input.baseRef?.trim() ? { baseRef: input.baseRef.trim() } : {}),
    ...(input.baseCommitSha?.trim() ? { baseCommitSha: input.baseCommitSha.trim() } : {}),
    ...(input.headRef?.trim() ? { headRef: input.headRef.trim() } : {}),
    ...(single ? { captureName: single.captureName } : {}),
    ...(single?.device !== undefined ? { device: single.device } : {}),
    ...(single?.viewport !== undefined ? { viewport: single.viewport } : {}),
    ...(single ? { command: single.command } : {}),
    durationMs,
    ...(costEstimate !== undefined ? { costEstimate } : {}),
    notChecked: topNotChecked,
    artifacts,
    captures,
  };

  return EvidenceManifestSchema.parse(manifest) as EvidenceManifest;
}

/** Serialize a validated `EvidenceManifest` to JSON. */
export function serializeEvidenceManifest(
  manifest: EvidenceManifest,
  options: { pretty?: boolean } = {},
): string {
  const validated = EvidenceManifestSchema.parse(manifest);
  return JSON.stringify(validated, null, options.pretty === false ? undefined : 2);
}

/** Parse and validate an `EvidenceManifest` from JSON text. */
export function parseEvidenceManifest(json: string): EvidenceManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `Invalid evidence manifest JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return EvidenceManifestSchema.parse(parsed) as EvidenceManifest;
}

/** Write a validated `EvidenceManifest` as formatted JSON to `filePath` and return its resolved path. */
export function writeEvidenceManifest(filePath: string, manifest: EvidenceManifest): string {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${serializeEvidenceManifest(manifest, { pretty: true })}\n`, "utf8");
  return target;
}

const escapeCell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
const escapeLinkLabel = (text: string): string => escapeCell(text).replace(/[[\]\\]/g, "\\$&");

function inlineCode(text: string): string {
  const escaped = escapeCell(text);
  const runs = escaped.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(maxRun + 1);
  const pad = escaped.startsWith("`") || escaped.endsWith("`") ? " " : "";
  return `${fence}${pad}${escaped}${pad}${fence}`;
}

function renderMediaCell(name: string, url: string | undefined): string {
  if (!url) return "_missing_";
  const ct = contentTypeOf(name);
  if (ct.startsWith("image/")) {
    return `<img src="${url}" width="260">`;
  }
  return `[${escapeLinkLabel(name)}](${url})`;
}

/** Append one capture's paired Base/Head comparison section to `lines`. */
export function appendPairedCaptureSection(
  lines: string[],
  capture: PublishedEvidenceCapture,
  options: { baseRef?: string; headRef?: string } = {},
): void {
  const baseHeader = options.baseRef ? `Base (\`${escapeCell(options.baseRef)}\`)` : "Base";
  const headHeader = options.headRef ? `Head (\`${escapeCell(options.headRef)}\`)` : "Head";

  lines.push(`#### ${escapeCell(capture.name)}`, "");
  if (!capture.pairs.length) {
    lines.push("_No media files collected._", "");
    return;
  }
  lines.push(`| File | ${baseHeader} | ${headHeader} |`, "| :--- | :--- | :--- |");
  const videos: Array<{ label: string; url: string }> = [];
  for (const pair of capture.pairs) {
    lines.push(
      `| ${inlineCode(pair.name)} | ${renderMediaCell(pair.name, pair.baseUrl)} | ${renderMediaCell(pair.name, pair.headUrl)} |`,
    );
    if (contentTypeOf(pair.name).startsWith("video/")) {
      if (pair.baseUrl) videos.push({ label: `${pair.name} (base)`, url: pair.baseUrl });
      if (pair.headUrl) videos.push({ label: `${pair.name} (head)`, url: pair.headUrl });
    }
  }
  lines.push("");
  for (const video of videos) {
    lines.push(`**${escapeCell(video.label)}**`, "", video.url, "");
  }
}

function formatCommitSha(sha: string, dirty?: boolean): string {
  const dirtyMatch = /^([0-9a-f]{12,40})-dirty$/i.exec(sha);
  if (dirtyMatch?.[1]) return `${dirtyMatch[1].slice(0, 7)}-dirty`;
  const base = /^[0-9a-f]{12,40}$/i.test(sha) ? sha.slice(0, 7) : sha;
  if (dirty && !base.endsWith("-dirty")) return `${base}-dirty`;
  return base;
}

function formatDurationMs(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const totalSeconds = durationMs / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  return seconds === 60 ? `${minutes + 1}m 0s` : `${minutes}m ${seconds}s`;
}

function formatViewport(viewport: string | EvidenceViewport): string {
  if (typeof viewport === "string") return viewport;
  const scale = viewport.deviceScaleFactor !== undefined ? ` @${viewport.deviceScaleFactor}x` : "";
  return `${viewport.width}x${viewport.height}${scale}`;
}

function formatDeviceViewport(device?: string, viewport?: string | EvidenceViewport): string {
  if (device && viewport !== undefined) return `${device} (${formatViewport(viewport)})`;
  if (device) return device;
  if (viewport !== undefined) return formatViewport(viewport);
  return "—";
}

function formatCostEstimate(cost?: EvidenceCostEstimate): string {
  if (!cost) return "—";
  const parts: string[] = [];
  if (cost.usd !== undefined) {
    parts.push(cost.usd === 0 ? "$0.00" : cost.usd < 1 ? `$${cost.usd.toFixed(4)}` : `$${cost.usd.toFixed(2)}`);
  }
  if (cost.amount !== undefined && cost.unit) {
    parts.push(`${cost.amount} ${cost.unit}`);
  }
  if (cost.note) {
    parts.push(cost.note);
  }
  return parts.length ? parts.join(" · ") : "—";
}

function formatArtifactCount(capture: EvidenceManifestCapture): string {
  if (capture.pairs.length > 0) {
    return `${capture.pairs.length} paired`;
  }
  if (capture.artifacts.length > 0) {
    return `${capture.artifacts.length} ${capture.artifacts.length === 1 ? "artifact" : "artifacts"}`;
  }
  return "0";
}

function appendArtifactTableSection(lines: string[], capture: EvidenceManifestCapture): void {
  lines.push(`#### ${escapeCell(capture.captureName)}`, "");
  const hasRoles = capture.artifacts.some((a) => a.role !== undefined);
  if (hasRoles) {
    lines.push("| Artifact | Role | Preview |", "| :--- | :--- | :--- |");
  } else {
    lines.push("| Artifact | Preview |", "| :--- | :--- |");
  }
  const videos: Array<{ label: string; url: string }> = [];
  for (const artifact of capture.artifacts) {
    const preview = artifact.url
      ? renderMediaCell(artifact.name, artifact.url)
      : artifact.path
        ? inlineCode(artifact.path)
        : "_unattached_";
    if (hasRoles) {
      lines.push(`| ${inlineCode(artifact.name)} | ${artifact.role ? escapeCell(artifact.role) : "—"} | ${preview} |`);
    } else {
      lines.push(`| ${inlineCode(artifact.name)} | ${preview} |`);
    }
    const ct = artifact.contentType ?? contentTypeOf(artifact.name);
    if (artifact.url && ct.startsWith("video/")) {
      const label = artifact.role ? `${artifact.name} (${artifact.role})` : artifact.name;
      videos.push({ label, url: artifact.url });
    }
  }
  lines.push("");
  for (const video of videos) {
    lines.push(`**${escapeCell(video.label)}**`, "", video.url, "");
  }
}

function collectMarkdownNotChecked(manifest: EvidenceManifest): string[] {
  const seen = new Set<string>();
  const bullets: string[] = [];
  for (const note of manifest.notChecked) {
    const clean = note.replace(/\r?\n+/g, " ").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    bullets.push(clean);
  }
  const multi = manifest.captures.length > 1;
  for (const capture of manifest.captures) {
    for (const note of capture.notChecked) {
      const clean = note.replace(/\r?\n+/g, " ").trim();
      if (!clean || seen.has(clean)) continue;
      const entry = multi ? `${inlineCode(capture.captureName)}: ${clean}` : clean;
      if (seen.has(entry)) continue;
      seen.add(entry);
      bullets.push(entry);
    }
  }
  return bullets;
}

/** Render an `EvidenceManifest` as a generic PR Markdown report with a manifest summary table, artifacts/pairs, and `notChecked` notes. */
export function formatEvidenceManifestMarkdown(
  manifest: EvidenceManifest,
  options: EvidenceManifestMarkdownOptions = {},
): string {
  const validated = EvidenceManifestSchema.parse(manifest) as EvidenceManifest;
  const title = options.title ?? "Evidence";
  const includeArtifacts = options.includeArtifacts !== false;

  const hasDeviceOrViewport = validated.captures.some((c) => c.device !== undefined || c.viewport !== undefined);
  const hasCost =
    validated.costEstimate !== undefined || validated.captures.some((c) => c.costEstimate !== undefined);

  const headers = [
    "Capture",
    "Commit",
    ...(hasDeviceOrViewport ? ["Device / Viewport"] : []),
    "Command",
    "Duration",
    ...(hasCost ? ["Cost"] : []),
    "Artifacts",
  ];
  const aligns = headers.map(() => ":---");

  const lines: string[] = [
    `### ${escapeCell(title)}`,
    "",
    ...(validated.dirty
      ? ["_Includes uncommitted working-tree changes (not attributed to a clean commit)._", ""]
      : []),
    `| ${headers.join(" | ")} |`,
    `| ${aligns.join(" | ")} |`,
  ];

  for (const capture of validated.captures) {
    const effectiveCost =
      capture.costEstimate ?? (validated.captures.length === 1 ? validated.costEstimate : undefined);
    const cells = [
      inlineCode(capture.captureName),
      inlineCode(formatCommitSha(capture.commitSha, validated.dirty)),
      ...(hasDeviceOrViewport ? [escapeCell(formatDeviceViewport(capture.device, capture.viewport))] : []),
      inlineCode(capture.command),
      formatDurationMs(capture.durationMs),
      ...(hasCost ? [escapeCell(formatCostEstimate(effectiveCost))] : []),
      formatArtifactCount(capture),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push("");

  if (validated.captures.length > 1) {
    const summaryParts = [`Total duration: ${formatDurationMs(validated.durationMs)}`];
    if (validated.costEstimate) {
      summaryParts.push(`Estimated cost: ${escapeCell(formatCostEstimate(validated.costEstimate))}`);
    }
    lines.push(summaryParts.join(" · "), "");
  }

  if (includeArtifacts) {
    const headRefLabel =
      validated.headRef !== undefined && validated.dirty && !validated.headRef.includes("dirty")
        ? `${validated.headRef} (dirty)`
        : validated.headRef;
    for (const capture of validated.captures) {
      if (capture.pairs.length > 0) {
        appendPairedCaptureSection(
          lines,
          { name: capture.captureName, pairs: capture.pairs },
          {
            ...(validated.baseRef !== undefined ? { baseRef: validated.baseRef } : {}),
            ...(headRefLabel !== undefined ? { headRef: headRefLabel } : {}),
          },
        );
      } else if (capture.artifacts.length > 0) {
        appendArtifactTableSection(lines, capture);
      }
    }
  }

  const notChecked = collectMarkdownNotChecked(validated);
  if (notChecked.length > 0) {
    lines.push("#### Not checked", "");
    for (const note of notChecked) {
      lines.push(`- ${note}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
