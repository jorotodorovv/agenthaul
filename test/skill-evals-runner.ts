import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DATASET_PATH = resolve(REPO_ROOT, "test/fixtures/skill-evals.json");

const MIN_DESCRIPTION_CHARS = 40;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_SKILL_LINES = 500;
const MAX_SKILL_BYTES = 32 * 1024;
const MIN_POSITIVE_CASES = 10;
const MIN_NEGATIVE_CASES = 10;

export const SkillEvalCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Case id must be kebab-case"),
    shouldTrigger: z.boolean(),
    category: z.string().min(2),
    prompt: z.string().min(20),
    rationale: z.string().min(15),
    expectedSections: z.array(z.string().min(1)).optional(),
    expectedGuidance: z.array(z.string().min(1)).optional(),
    boundaryNotes: z.string().min(10).optional(),
  })
  .strict();

export const SkillEvalDatasetSchema = z
  .object({
    version: z.literal(1),
    skill: z.string().min(1),
    description: z.string().min(10),
    cases: z.array(SkillEvalCaseSchema).min(1),
  })
  .strict();

export type SkillEvalCase = z.infer<typeof SkillEvalCaseSchema>;
export type SkillEvalDataset = z.infer<typeof SkillEvalDatasetSchema>;

export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface SkillDocument {
  readonly path: string;
  readonly raw: string;
  readonly body: string;
  readonly frontmatter: SkillFrontmatter;
  readonly sections: readonly string[];
  readonly relativeLinks: readonly string[];
  readonly mcpTools: readonly string[];
  readonly cliCommands: readonly string[];
}

export interface StructuralCheckIssue {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
}

export interface StructuralValidationResult {
  readonly ok: boolean;
  readonly issues: readonly StructuralCheckIssue[];
  readonly coveredSections: readonly string[];
  readonly uncoveredSections: readonly string[];
  readonly positiveCount: number;
  readonly negativeCount: number;
}

export interface DeterministicDecision {
  readonly predictedTrigger: boolean;
  readonly score: number;
  readonly matchedSignals: readonly string[];
  readonly negativeSignals: readonly string[];
}

export interface TriggerPrediction {
  readonly caseId: string;
  readonly shouldTrigger: boolean;
  readonly predictedTrigger: boolean;
  readonly reason: string;
  readonly score?: number;
}

export interface ConfusionMetrics {
  readonly total: number;
  readonly truePositives: number;
  readonly trueNegatives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly accuracy: number;
}

export interface EvalSummary {
  readonly predictions: readonly TriggerPrediction[];
  readonly metrics: ConfusionMetrics;
  readonly failures: readonly TriggerPrediction[];
}

export interface LivePromptPayload {
  readonly system: string;
  readonly prompt: string;
  readonly skillName: string;
  readonly skillDescription: string;
  readonly caseId: string;
  readonly userPrompt: string;
}

export type LiveProvider = "anthropic" | "openai" | "cmd";

export interface LiveEvalOptions {
  readonly provider: LiveProvider;
  readonly model?: string;
  readonly cmd?: string;
  readonly apiKey?: string;
  readonly includeHeadings?: boolean;
  readonly dryRun?: boolean;
  readonly filter?: string;
  readonly fetchImpl?: typeof fetch;
}

interface CliOptions {
  readonly mode: "structural" | "live";
  readonly datasetPath: string;
  readonly json: boolean;
  readonly filter?: string;
  readonly provider: LiveProvider;
  readonly model?: string;
  readonly cmd?: string;
  readonly includeHeadings: boolean;
  readonly dryRun: boolean;
  readonly minPrecision: number;
  readonly minRecall: number;
  readonly help: boolean;
}

export interface CliDeps {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly repoRoot?: string;
}

const SECRET_LIKE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "");
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSkillDocument(markdown: string, skillPath: string): SkillDocument {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!fmMatch) {
    throw new Error(`Skill file ${skillPath} is missing valid YAML frontmatter delimited by ---`);
  }

  const rawFrontmatter = fmMatch[1] ?? "";
  const body = fmMatch[2] ?? "";
  const fields: Record<string, string> = {};

  for (const line of rawFrontmatter.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
    if (!kv) {
      throw new Error(`Invalid frontmatter line in ${skillPath}: ${line}`);
    }
    const key = kv[1] ?? "";
    const value = kv[2] ?? "";
    fields[key] = unquoteYamlScalar(value);
  }

  const name = fields["name"] ?? "";
  const description = fields["description"] ?? "";

  const prose = stripCodeBlocks(body);
  const sections: string[] = [];
  for (const match of prose.matchAll(/^##\s+(.+?)\s*$/gm)) {
    const heading = match[1]?.trim();
    if (heading) sections.push(heading);
  }

  const relativeLinks = new Set<string>();
  for (const match of prose.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    const target = match[1]?.trim();
    if (!target) continue;
    if (/^(?:https?:|mailto:|agenthaul:\/\/|#)/.test(target)) continue;
    const cleanTarget = target.split("#")[0]?.split("?")[0] ?? "";
    if (cleanTarget) relativeLinks.add(cleanTarget);
  }

  const mcpTools = new Set<string>();
  for (const match of body.matchAll(/\b(agenthaul_[a-z][a-z0-9_]*)\b/g)) {
    const tool = match[1];
    if (tool) mcpTools.add(tool);
  }

  const cliCommands = new Set<string>();
  for (const match of body.matchAll(/\bagenthaul\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)\b/g)) {
    const sub = match[1]?.trim();
    if (sub) cliCommands.add(`agenthaul ${sub}`);
  }

  return {
    path: skillPath,
    raw: normalized,
    body,
    frontmatter: { name, description, fields },
    sections,
    relativeLinks: [...relativeLinks],
    mcpTools: [...mcpTools].sort(),
    cliCommands: [...cliCommands].sort(),
  };
}

export function loadSkillEvalDataset(datasetPath = DEFAULT_DATASET_PATH): SkillEvalDataset {
  const raw = readFileSync(datasetPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  return SkillEvalDatasetSchema.parse(parsed);
}

const DESCRIPTION_CORE_DOMAINS: readonly { readonly id: string; readonly pattern: RegExp }[] = [
  { id: "remote-checks", pattern: /\bremote\s+checks?\b|\bbuilds?\b|\btests?\b/i },
  { id: "offload-heavy", pattern: /\boffload(?:ing)?\b|\bheavy\b/i },
  { id: "android-maestro", pattern: /\bandroid\b|\bmaestro\b/i },
  { id: "ios-simulator", pattern: /\bios\b|\bsimulators?\b/i },
  { id: "pr-screenshots", pattern: /\bscreenshots?\b|\bpull\s+request\b/i },
];

export function validateSkillAndDataset(
  skill: SkillDocument,
  dataset: SkillEvalDataset,
  repoRoot = REPO_ROOT,
): StructuralValidationResult {
  const issues: StructuralCheckIssue[] = [];
  const addError = (code: string, message: string) => issues.push({ severity: "error", code, message });

  const expectedDirName = basename(dirname(resolve(repoRoot, dataset.skill)));
  if (!skill.frontmatter.name) {
    addError("frontmatter.missing_name", "SKILL.md frontmatter is missing `name`.");
  } else {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.frontmatter.name)) {
      addError("frontmatter.invalid_name", `SKILL.md name "${skill.frontmatter.name}" must be lowercase kebab-case.`);
    }
    if (skill.frontmatter.name !== expectedDirName) {
      addError(
        "frontmatter.name_dir_mismatch",
        `SKILL.md name "${skill.frontmatter.name}" does not match parent directory "${expectedDirName}".`,
      );
    }
  }

  const desc = skill.frontmatter.description;
  if (!desc) {
    addError("frontmatter.missing_description", "SKILL.md frontmatter is missing `description`.");
  } else {
    if (desc.length < MIN_DESCRIPTION_CHARS) {
      addError(
        "frontmatter.description_too_short",
        `SKILL.md description is too short (${desc.length} chars; minimum ${MIN_DESCRIPTION_CHARS}).`,
      );
    }
    if (desc.length > MAX_DESCRIPTION_CHARS) {
      addError(
        "frontmatter.description_too_long",
        `SKILL.md description exceeds ${MAX_DESCRIPTION_CHARS} chars (${desc.length}).`,
      );
    }
    for (const domain of DESCRIPTION_CORE_DOMAINS) {
      if (!domain.pattern.test(desc)) {
        addError(
          `frontmatter.missing_domain_${domain.id}`,
          `SKILL.md frontmatter description does not mention core trigger domain "${domain.id}".`,
        );
      }
    }
  }

  const lineCount = skill.raw.split("\n").length;
  const byteLength = Buffer.byteLength(skill.raw, "utf8");
  if (lineCount > MAX_SKILL_LINES) {
    addError("skill.too_many_lines", `SKILL.md has ${lineCount} lines (limit ${MAX_SKILL_LINES}).`);
  }
  if (byteLength > MAX_SKILL_BYTES) {
    addError("skill.too_large", `SKILL.md is ${byteLength} bytes (limit ${MAX_SKILL_BYTES}).`);
  }

  for (const pattern of SECRET_LIKE_PATTERNS) {
    if (pattern.test(skill.raw)) {
      addError("skill.secret_pattern", `SKILL.md matched secret-like pattern ${pattern.source}.`);
    }
  }

  const seenSections = new Set<string>();
  for (const section of skill.sections) {
    if (seenSections.has(section)) {
      addError("skill.duplicate_section", `Duplicate ## section heading in SKILL.md: "${section}".`);
    }
    seenSections.add(section);
  }

  const skillDir = dirname(resolve(repoRoot, dataset.skill));
  for (const rel of skill.relativeLinks) {
    const resolvedLink = resolve(skillDir, rel);
    if (!existsSync(resolvedLink)) {
      addError("skill.broken_link", `Relative link "${rel}" in SKILL.md does not exist at ${resolvedLink}.`);
    }
  }

  const seenIds = new Set<string>();
  const seenPrompts = new Set<string>();
  const coveredSections = new Set<string>();
  let positiveCount = 0;
  let negativeCount = 0;

  for (const evalCase of dataset.cases) {
    if (seenIds.has(evalCase.id)) {
      addError("dataset.duplicate_id", `Duplicate eval case id: "${evalCase.id}".`);
    }
    seenIds.add(evalCase.id);

    const normalizedPrompt = evalCase.prompt.trim().toLowerCase();
    if (seenPrompts.has(normalizedPrompt)) {
      addError("dataset.duplicate_prompt", `Duplicate eval prompt in case "${evalCase.id}".`);
    }
    seenPrompts.add(normalizedPrompt);

    for (const pattern of SECRET_LIKE_PATTERNS) {
      if (pattern.test(evalCase.prompt)) {
        addError("dataset.secret_pattern", `Eval case "${evalCase.id}" matched secret-like pattern ${pattern.source}.`);
      }
    }

    if (evalCase.shouldTrigger) {
      positiveCount += 1;
      if (!evalCase.id.startsWith("should-") || evalCase.id.startsWith("should-not-")) {
        addError("dataset.positive_id_prefix", `Positive case "${evalCase.id}" should start with "should-".`);
      }
      const expectedSections = evalCase.expectedSections ?? [];
      if (expectedSections.length === 0) {
        addError("dataset.missing_expected_sections", `Positive case "${evalCase.id}" must declare expectedSections.`);
      }
      for (const sec of expectedSections) {
        if (!seenSections.has(sec)) {
          addError(
            "dataset.unknown_section",
            `Case "${evalCase.id}" references section "${sec}" which does not exist in SKILL.md.`,
          );
        } else {
          coveredSections.add(sec);
        }
      }

      const expectedGuidance = evalCase.expectedGuidance ?? [];
      if (expectedGuidance.length === 0) {
        addError("dataset.missing_expected_guidance", `Positive case "${evalCase.id}" must declare expectedGuidance.`);
      }
      for (const token of expectedGuidance) {
        if (!skill.body.includes(token)) {
          addError(
            "dataset.missing_guidance_in_skill",
            `Case "${evalCase.id}" expects guidance "${token}", which was not found verbatim in SKILL.md.`,
          );
        }
      }
    } else {
      negativeCount += 1;
      if (!evalCase.id.startsWith("should-not-")) {
        addError("dataset.negative_id_prefix", `Negative case "${evalCase.id}" should start with "should-not-".`);
      }
      if ((evalCase.expectedSections?.length ?? 0) > 0) {
        addError("dataset.negative_has_sections", `Negative case "${evalCase.id}" should not declare expectedSections.`);
      }
      if ((evalCase.expectedGuidance?.length ?? 0) > 0) {
        addError("dataset.negative_has_guidance", `Negative case "${evalCase.id}" should not declare expectedGuidance.`);
      }
    }
  }

  if (positiveCount < MIN_POSITIVE_CASES) {
    addError(
      "dataset.too_few_positives",
      `Dataset has ${positiveCount} should-trigger cases (minimum ${MIN_POSITIVE_CASES}).`,
    );
  }
  if (negativeCount < MIN_NEGATIVE_CASES) {
    addError(
      "dataset.too_few_negatives",
      `Dataset has ${negativeCount} should-not-trigger cases (minimum ${MIN_NEGATIVE_CASES}).`,
    );
  }

  const uncoveredSections = skill.sections.filter((section) => !coveredSections.has(section));
  for (const section of uncoveredSections) {
    addError(
      "coverage.uncovered_section",
      `SKILL.md section "## ${section}" is not covered by any should-trigger eval case.`,
    );
  }

  return {
    ok: issues.every((issue) => issue.severity !== "error"),
    issues,
    coveredSections: [...coveredSections],
    uncoveredSections,
    positiveCount,
    negativeCount,
  };
}

interface WeightedRule {
  readonly id: string;
  readonly weight: number;
  readonly pattern: RegExp;
  readonly requiresSkillSupport?: RegExp;
}

const POSITIVE_RULES: readonly WeightedRule[] = [
  {
    id: "explicit-agenthaul",
    weight: 4,
    pattern: /\bagenthaul(?:_[a-z0-9_]+)?\b/i,
  },
  {
    id: "remote-check-or-build-offload",
    weight: 3,
    pattern:
      /\b(?:offload|remote(?:ly)?|cloud\s+(?:check|machine|runner))\b[\s\S]*\b(?:typecheck|lint|test\s+suite|build|check|artifacts?|bundle)\b|\b(?:check|build)\b[\s\S]*\b(?:remotely|cloud\s+(?:check|machine|runner)|offload)\b/i,
    requiresSkillSupport: /\bagenthaul check\b|\bagenthaul run\b/i,
  },
  {
    id: "async-mcp-job",
    weight: 3,
    pattern: /\bmcp\b[\s\S]*\b(?:async|asynchronously|rpc\s+timeout|job)\b|\b(?:remote\s+check|cold-cache)\b[\s\S]*\bmcp\b/i,
    requiresSkillSupport: /\bagenthaul_job\b/i,
  },
  {
    id: "cloud-android-phone",
    weight: 3,
    pattern:
      /\bcloud\s+android\s+(?:emulator|phone)\b|\b(?:maestro|\.maestro\/)\b[\s\S]*\b(?:android|emulator|phone|vm)\b/i,
    requiresSkillSupport: /\bphone verify\b|\bAndroid phone\b/i,
  },
  {
    id: "cloud-ios-simulator",
    weight: 3,
    pattern: /\b(?:cloud\s+)?ios\s+simulator\b[\s\S]*\b(?:maestro|ci\s+runner|flow|screenshots?|report)\b/i,
    requiresSkillSupport: /\biOS Simulator\b|\bagenthaul ios run\b/i,
  },
  {
    id: "pr-screenshot-publish",
    weight: 3,
    pattern:
      /\b(?:screenshots?|before-and-after)\b[\s\S]*\b(?:pr\s*#?\d+|pull\s+request|comparison\s+table|markdown)\b/i,
    requiresSkillSupport: /\bagenthaul_publish\b|\bPublishing\b/i,
  },
  {
    id: "reap-ephemeral-vms",
    weight: 3,
    pattern: /\b(?:reap|expired|stale|leaking)\b[\s\S]*\b(?:ephemeral\s+)?(?:cloud\s+)?(?:vms?|machines?)\b/i,
    requiresSkillSupport: /\bagenthaul reap\b/i,
  },
  {
    id: "usage-spend-budgets",
    weight: 3,
    pattern: /\b(?:machine-minutes|phone-hours|free-tier\s+budgets?)\b|\bmonthly\s+cloud\b[\s\S]*\busage\b/i,
    requiresSkillSupport: /\bagenthaul usage\b/i,
  },
  {
    id: "persistent-remote-workspace",
    weight: 3,
    pattern: /\bpersistent\s+remote\s+workspace\b|\bworkspace\s+vm\b[\s\S]*\b(?:waking|suspend|status)\b/i,
    requiresSkillSupport: /\bPersistent workspaces\b|\bagenthaul_workspace\b/i,
  },
  {
    id: "remote-cache-probe",
    weight: 3,
    pattern: /\bremote\s+(?:turborepo\s+)?(?:build\s+)?cache\b[\s\S]*\b(?:reachable|probe|roundtrip|deploy)\b/i,
    requiresSkillSupport: /\bRemote Cache\b|\bagenthaul cache status\b/i,
  },
  {
    id: "action-intent-bonus",
    weight: 1,
    pattern: /^(?:offload|run|start|boot|open|sign\s+in|capture|list|check|verify|initialize|register)\b/i,
  },
];

const NEGATIVE_RULES: readonly WeightedRule[] = [
  {
    id: "pure-conceptual-question",
    weight: 3,
    pattern: /^(?:what\s+is|explain\s+how|compare\s+)/i,
  },
  {
    id: "explicit-local-scope",
    weight: 3,
    pattern:
      /\b(?:on\s+this\s+machine|(?:script|tests?|command|build)\s+locally|debug(?:ging)?\s+locally|local\s+unit\s+test|local\s+postgresql|docker\s+compose|fix\s+the\s+typo)\b/i,
  },
  {
    id: "text-only-review",
    weight: 3,
    pattern: /\btext-only\s+review\s+comment\b|\breview\s+the\s+diff\b/i,
  },
  {
    id: "local-code-or-git-edit",
    weight: 2,
    pattern:
      /^(?:read\s+`[^`]+`|stage\s+my\s+changes|refactor\s+the|update\s+the\s+\w+\s+css)\b/i,
  },
];

const TRIGGER_THRESHOLD = 3;

export function classifyPromptDeterministically(skill: SkillDocument, prompt: string): DeterministicDecision {
  const skillText = `${skill.frontmatter.description}\n${skill.body}`;
  const matchedSignals: string[] = [];
  const negativeSignals: string[] = [];
  let score = 0;

  for (const rule of POSITIVE_RULES) {
    if (rule.requiresSkillSupport && !rule.requiresSkillSupport.test(skillText)) continue;
    if (rule.pattern.test(prompt)) {
      score += rule.weight;
      matchedSignals.push(rule.id);
    }
  }

  for (const rule of NEGATIVE_RULES) {
    if (rule.pattern.test(prompt)) {
      score -= rule.weight;
      negativeSignals.push(rule.id);
    }
  }

  return {
    predictedTrigger: score >= TRIGGER_THRESHOLD,
    score,
    matchedSignals,
    negativeSignals,
  };
}

export function scorePredictions(
  cases: readonly SkillEvalCase[],
  predictions: readonly TriggerPrediction[],
): EvalSummary {
  const byId = new Map(predictions.map((prediction) => [prediction.caseId, prediction]));
  let truePositives = 0;
  let trueNegatives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  const ordered: TriggerPrediction[] = [];
  const failures: TriggerPrediction[] = [];

  for (const evalCase of cases) {
    const pred = byId.get(evalCase.id);
    if (!pred) {
      throw new Error(`Missing prediction for eval case "${evalCase.id}"`);
    }
    ordered.push(pred);
    if (evalCase.shouldTrigger && pred.predictedTrigger) {
      truePositives += 1;
    } else if (!evalCase.shouldTrigger && !pred.predictedTrigger) {
      trueNegatives += 1;
    } else if (!evalCase.shouldTrigger && pred.predictedTrigger) {
      falsePositives += 1;
      failures.push(pred);
    } else {
      falseNegatives += 1;
      failures.push(pred);
    }
  }

  const total = cases.length;
  const precision = truePositives + falsePositives === 0 ? 1 : truePositives / (truePositives + falsePositives);
  const recall = truePositives + falseNegatives === 0 ? 1 : truePositives / (truePositives + falseNegatives);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const accuracy = total === 0 ? 1 : (truePositives + trueNegatives) / total;

  return {
    predictions: ordered,
    metrics: {
      total,
      truePositives,
      trueNegatives,
      falsePositives,
      falseNegatives,
      precision,
      recall,
      f1,
      accuracy,
    },
    failures,
  };
}

export function evaluateStructuralBoundary(
  skill: SkillDocument,
  dataset: SkillEvalDataset,
  filter?: string,
): EvalSummary {
  const cases = filter
    ? dataset.cases.filter((c) => c.id.includes(filter) || c.category.includes(filter))
    : dataset.cases;

  const predictions: TriggerPrediction[] = cases.map((evalCase) => {
    const decision = classifyPromptDeterministically(skill, evalCase.prompt);
    const parts: string[] = [];
    if (decision.matchedSignals.length > 0) parts.push(`+${decision.matchedSignals.join(",")}`);
    if (decision.negativeSignals.length > 0) parts.push(`-${decision.negativeSignals.join(",")}`);
    const reason = parts.length > 0 ? parts.join(" ") : "no skill signals matched";
    return {
      caseId: evalCase.id,
      shouldTrigger: evalCase.shouldTrigger,
      predictedTrigger: decision.predictedTrigger,
      reason,
      score: decision.score,
    };
  });

  return scorePredictions(cases, predictions);
}

export function buildLiveTriggerPrompt(
  skill: SkillDocument,
  evalCase: SkillEvalCase,
  includeHeadings = false,
): LivePromptPayload {
  const system = [
    "You are a coding-agent skill router.",
    "Decide whether the agent should load the candidate skill before acting on the user's request.",
    "Trigger ONLY when the request genuinely benefits from the skill's capabilities.",
    "Do NOT trigger for local edits, local file reads, generic git operations, single fast local tests, or pure conceptual questions.",
    'Respond with strict JSON only: {"trigger": true|false, "reason": "short explanation"}',
  ].join("\n");

  const headingsLine = includeHeadings ? `\nSkill sections: ${skill.sections.join(", ")}` : "";
  const prompt = [
    `Skill name: ${skill.frontmatter.name}`,
    `Skill description: ${skill.frontmatter.description}${headingsLine}`,
    "",
    `User request: ${evalCase.prompt}`,
  ].join("\n");

  return {
    system,
    prompt,
    skillName: skill.frontmatter.name,
    skillDescription: skill.frontmatter.description,
    caseId: evalCase.id,
    userPrompt: evalCase.prompt,
  };
}

const LiveDecisionSchema = z.object({
  trigger: z.boolean(),
  reason: z.string().default(""),
});

export function parseLiveTriggerResponse(rawText: string): { trigger: boolean; reason: string } {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Model response did not contain a JSON object: ${trimmed.slice(0, 160)}`);
  }
  const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
  return LiveDecisionSchema.parse(parsed);
}

const AnthropicResponseSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

const OpenAIResponseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable().optional() }) })),
});

async function queryLiveProvider(
  payload: LivePromptPayload,
  options: LiveEvalOptions,
): Promise<{ trigger: boolean; reason: string }> {
  const fetchFn = options.fetchImpl ?? fetch;

  if (options.provider === "cmd") {
    if (!options.cmd) {
      throw new Error("--cmd is required when using --provider cmd");
    }
    const result = spawnSync("bash", ["-c", options.cmd], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 60_000,
    });
    if (result.error) {
      throw new Error(`Live eval command failed to spawn: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const errDetail = (result.stderr || result.stdout || "").trim().slice(0, 200);
      throw new Error(`Live eval command exited with status ${String(result.status)}: ${errDetail}`);
    }
    return parseLiveTriggerResponse(result.stdout);
  }

  if (options.provider === "anthropic") {
    const apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"];
    if (!apiKey) {
      throw new Error("ANTHROPIC_API_KEY is required for --mode live --provider anthropic");
    }
    const model = options.model ?? "claude-haiku-4-5-20251001";
    const response = await fetchFn("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 160,
        temperature: 0,
        system: payload.system,
        messages: [{ role: "user", content: payload.prompt }],
      }),
    });
    if (!response.ok) {
      throw new Error(`Anthropic API returned HTTP ${response.status}`);
    }
    const data = AnthropicResponseSchema.parse(await response.json());
    const text = data.content.find((block) => block.type === "text")?.text ?? "";
    return parseLiveTriggerResponse(text);
  }

  const apiKey = options.apiKey ?? process.env["OPENAI_API_KEY"];
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required for --mode live --provider openai");
  }
  const model = options.model ?? "gpt-4.1-mini";
  const response = await fetchFn("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 160,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: payload.system },
        { role: "user", content: payload.prompt },
      ],
    }),
  });
  if (!response.ok) {
    throw new Error(`OpenAI API returned HTTP ${response.status}`);
  }
  const data = OpenAIResponseSchema.parse(await response.json());
  const text = data.choices[0]?.message.content ?? "";
  return parseLiveTriggerResponse(text);
}

export async function runLiveTriggerEval(
  skill: SkillDocument,
  dataset: SkillEvalDataset,
  options: LiveEvalOptions,
): Promise<EvalSummary> {
  const cases = options.filter
    ? dataset.cases.filter((c) => c.id.includes(options.filter ?? "") || c.category.includes(options.filter ?? ""))
    : dataset.cases;

  const predictions: TriggerPrediction[] = [];
  for (const evalCase of cases) {
    const payload = buildLiveTriggerPrompt(skill, evalCase, options.includeHeadings ?? false);
    if (options.dryRun) {
      const deterministic = classifyPromptDeterministically(skill, evalCase.prompt);
      predictions.push({
        caseId: evalCase.id,
        shouldTrigger: evalCase.shouldTrigger,
        predictedTrigger: deterministic.predictedTrigger,
        reason: `dry-run (${payload.prompt.length} chars)`,
      });
      continue;
    }
    const decision = await queryLiveProvider(payload, options);
    predictions.push({
      caseId: evalCase.id,
      shouldTrigger: evalCase.shouldTrigger,
      predictedTrigger: decision.trigger,
      reason: decision.reason || "(no reason provided)",
    });
  }

  return scorePredictions(cases, predictions);
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function formatSummaryReport(
  mode: "structural" | "live",
  summary: EvalSummary,
  validation?: StructuralValidationResult,
): string {
  const lines: string[] = [];
  lines.push(`agenthaul skill eval (${mode})`);

  if (validation) {
    lines.push(
      `structural: ${validation.ok ? "PASS" : "FAIL"} ` +
        `(positives=${validation.positiveCount}, negatives=${validation.negativeCount}, ` +
        `sections=${validation.coveredSections.length}/${validation.coveredSections.length + validation.uncoveredSections.length})`,
    );
    for (const issue of validation.issues) {
      lines.push(`  [${issue.severity}] ${issue.code}: ${issue.message}`);
    }
  }

  const m = summary.metrics;
  lines.push(
    `trigger metrics: total=${m.total} tp=${m.truePositives} tn=${m.trueNegatives} ` +
      `fp=${m.falsePositives} fn=${m.falseNegatives} ` +
      `precision=${pct(m.precision)} recall=${pct(m.recall)} f1=${pct(m.f1)} accuracy=${pct(m.accuracy)}`,
  );

  if (summary.failures.length > 0) {
    lines.push("misclassified cases:");
    for (const fail of summary.failures) {
      lines.push(
        `  - ${fail.caseId}: expected=${String(fail.shouldTrigger)} predicted=${String(fail.predictedTrigger)} (${fail.reason})`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

const HELP_TEXT = `Usage: bun run eval:skill -- [options]

Options:
  --mode <structural|live>       Eval mode (default: structural)
  --dataset <path>               Path to eval dataset JSON
  --filter <substring>           Run only cases whose id or category contains <substring>
  --provider <anthropic|openai|cmd>  Live mode provider (default: anthropic)
  --model <name>                 Model override for anthropic/openai live runs
  --cmd <shell command>          Command receiving JSON on stdin for --provider cmd
  --with-headings                Include SKILL.md ## headings in live router prompt
  --dry-run                      In live mode, build prompts without calling the provider
  --min-precision <0..1>         Minimum precision threshold (default: 1.0 structural, 0.9 live)
  --min-recall <0..1>            Minimum recall threshold (default: 1.0 structural, 0.9 live)
  --json                         Print machine-readable JSON output
  --help                         Show this help message
`;

function parseThreshold(flag: string, raw: string | undefined): number {
  const num = Number(raw);
  if (raw === undefined || !Number.isFinite(num) || num < 0 || num > 1) {
    throw new Error(`${flag} must be a number between 0 and 1`);
  }
  return num;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let mode: "structural" | "live" = "structural";
  let datasetPath = DEFAULT_DATASET_PATH;
  let json = false;
  let filter: string | undefined;
  let provider: LiveProvider = "anthropic";
  let model: string | undefined;
  let cmd: string | undefined;
  let includeHeadings = false;
  let dryRun = false;
  let minPrecision: number | undefined;
  let minRecall: number | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--with-headings") {
      includeHeadings = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--mode") {
      const value = argv[++i];
      if (value !== "structural" && value !== "live") {
        throw new Error(`Invalid --mode "${String(value)}": expected structural or live`);
      }
      mode = value;
    } else if (arg === "--dataset") {
      const value = argv[++i];
      if (!value) throw new Error("--dataset requires a file path");
      datasetPath = resolve(value);
    } else if (arg === "--filter") {
      const value = argv[++i];
      if (!value) throw new Error("--filter requires a value");
      filter = value;
    } else if (arg === "--provider") {
      const value = argv[++i];
      if (value !== "anthropic" && value !== "openai" && value !== "cmd") {
        throw new Error(`Invalid --provider "${String(value)}": expected anthropic, openai, or cmd`);
      }
      provider = value;
    } else if (arg === "--model") {
      const value = argv[++i];
      if (!value) throw new Error("--model requires a value");
      model = value;
    } else if (arg === "--cmd") {
      const value = argv[++i];
      if (!value) throw new Error("--cmd requires a shell command");
      cmd = value;
    } else if (arg === "--min-precision") {
      minPrecision = parseThreshold("--min-precision", argv[++i]);
    } else if (arg === "--min-recall") {
      minRecall = parseThreshold("--min-recall", argv[++i]);
    } else if (arg !== "--") {
      throw new Error(`Unknown option: ${String(arg)}`);
    }
  }

  const defaultThreshold = mode === "live" ? 0.9 : 1;
  return {
    mode,
    datasetPath,
    json,
    ...(filter !== undefined ? { filter } : {}),
    provider,
    ...(model !== undefined ? { model } : {}),
    ...(cmd !== undefined ? { cmd } : {}),
    includeHeadings,
    dryRun,
    minPrecision: minPrecision ?? defaultThreshold,
    minRecall: minRecall ?? defaultThreshold,
    help,
  };
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = deps.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const env = deps.env ?? process.env;
  const repoRoot = deps.repoRoot ?? REPO_ROOT;

  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (opts.help) {
    stdout(HELP_TEXT);
    return 0;
  }

  const dataset = loadSkillEvalDataset(opts.datasetPath);
  const skillPath = resolve(repoRoot, dataset.skill);
  const skill = parseSkillDocument(readFileSync(skillPath, "utf8"), skillPath);
  const validation = validateSkillAndDataset(skill, dataset, repoRoot);

  let summary: EvalSummary;
  if (opts.mode === "live") {
    const apiKey =
      opts.provider === "anthropic"
        ? env["ANTHROPIC_API_KEY"]
        : opts.provider === "openai"
          ? env["OPENAI_API_KEY"]
          : undefined;
    try {
      summary = await runLiveTriggerEval(skill, dataset, {
        provider: opts.provider,
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        includeHeadings: opts.includeHeadings,
        dryRun: opts.dryRun,
        ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      });
    } catch (error) {
      stderr(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  } else {
    summary = evaluateStructuralBoundary(skill, dataset, opts.filter);
  }

  const meetsThresholds =
    summary.metrics.precision >= opts.minPrecision && summary.metrics.recall >= opts.minRecall;
  const ok = validation.ok && meetsThresholds;

  if (opts.json) {
    stdout(
      `${JSON.stringify(
        {
          ok,
          mode: opts.mode,
          skill: dataset.skill,
          validation,
          metrics: summary.metrics,
          failures: summary.failures,
          predictions: summary.predictions,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout(formatSummaryReport(opts.mode, summary, validation));
  }

  return ok ? 0 : 1;
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
