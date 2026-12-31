import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DATASET_PATH = resolve(REPO_ROOT, "test/fixtures/skill-evals.json");

export const SkillEvalCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Case id must be kebab-case"),
  shouldTrigger: z.boolean(),
  category: z.string().min(2),
  prompt: z.string().min(20),
  rationale: z.string().min(15),
  expectedSections: z.array(z.string().min(1)).optional(),
  expectedGuidance: z.array(z.string().min(1)).optional(),
  boundaryNotes: z.string().min(10).optional(),
}).strict();

export const SkillEvalDatasetSchema = z.object({
  version: z.literal(1),
  skill: z.string().min(1),
  description: z.string().min(10),
  cases: z.array(SkillEvalCaseSchema).min(1),
}).strict();

export type SkillEvalCase = z.infer<typeof SkillEvalCaseSchema>;
export type SkillEvalDataset = z.infer<typeof SkillEvalDatasetSchema>;
type SkillDocument = ReturnType<typeof parseSkillDocument>;
type ValidationResult = ReturnType<typeof validateSkillAndDataset>;
type LiveProvider = "anthropic" | "openai" | "cmd";

export interface TriggerPrediction {
  readonly caseId: string;
  readonly shouldTrigger: boolean;
  readonly predictedTrigger: boolean;
  readonly reason: string;
  readonly score?: number;
  readonly payload?: ReturnType<typeof buildLiveTriggerPrompt>;
}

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

export interface CliDeps {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly repoRoot?: string;
}

const SECRET_RE = /\bsk-[A-Za-z0-9_-]{20,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const CORE_DOMAINS: readonly [string, RegExp][] = [
  ["remote-checks", /\bremote\s+checks?\b|\bbuilds?\b|\btests?\b/i],
  ["offload-heavy", /\boffload(?:ing)?\b|\bheavy\b/i],
  ["android-maestro", /\bandroid\b|\bmaestro\b/i],
  ["ios-simulator", /\bios\b|\bsimulators?\b/i],
  ["pr-screenshots", /\bscreenshots?\b|\bpull\s+request\b/i],
];

type Rule = readonly [id: string, weight: number, pattern: RegExp, support?: RegExp];
const POSITIVE_RULES: readonly Rule[] = [
  ["explicit-agenthaul", 4, /\bagenthaul(?:_[a-z0-9_]+)?\b/i],
  ["remote-check-or-build-offload", 3, /\b(?:offload|remote(?:ly)?|cloud\s+(?:check|machine|runner))\b[\s\S]*\b(?:typecheck|lint|test\s+suite|build|check|artifacts?|bundle)\b|\b(?:check|build)\b[\s\S]*\b(?:remotely|cloud\s+(?:check|machine|runner)|offload)\b/i, /\bagenthaul check\b|\bagenthaul run\b/i],
  ["async-mcp-job", 3, /\bmcp\b[\s\S]*\b(?:async|asynchronously|rpc\s+timeout|job)\b|\b(?:remote\s+check|cold-cache)\b[\s\S]*\bmcp\b/i, /\bagenthaul_job\b/i],
  ["cloud-android-phone", 3, /\bcloud\s+android\s+(?:emulator|phone)\b|\b(?:maestro|\.maestro\/)\b[\s\S]*\b(?:android|emulator|phone|vm)\b/i, /\bphone verify\b|\bAndroid phone\b/i],
  ["cloud-ios-simulator", 3, /\b(?:cloud\s+)?ios\s+simulator\b[\s\S]*\b(?:maestro|ci\s+runner|flow|screenshots?|report)\b/i, /\biOS Simulator\b|\bagenthaul ios run\b/i],
  ["pr-screenshot-publish", 3, /\b(?:screenshots?|before-and-after)\b[\s\S]*\b(?:pr\s*#?\d+|pull\s+request|comparison\s+table|markdown)\b/i, /\bagenthaul_publish\b|\bPublishing\b/i],
  ["reap-ephemeral-vms", 3, /\b(?:reap|expired|stale|leaking)\b[\s\S]*\b(?:ephemeral\s+)?(?:cloud\s+)?(?:vms?|machines?)\b/i, /\bagenthaul reap\b/i],
  ["usage-spend-budgets", 3, /\b(?:machine-minutes|phone-hours|free-tier\s+budgets?)\b|\bmonthly\s+cloud\b[\s\S]*\busage\b/i, /\bagenthaul usage\b/i],
  ["persistent-remote-workspace", 3, /\bpersistent\s+remote\s+workspace\b|\bworkspace\s+vm\b[\s\S]*\b(?:waking|suspend|status)\b/i, /\bPersistent workspaces\b|\bagenthaul_workspace\b/i],
  ["remote-cache-probe", 3, /\bremote\s+(?:turborepo\s+)?(?:build\s+)?cache\b[\s\S]*\b(?:reachable|probe|roundtrip|deploy)\b/i, /\bRemote Cache\b|\bagenthaul cache status\b/i],
  ["action-intent-bonus", 1, /^(?:offload|run|start|boot|open|sign\s+in|capture|list|check|verify|initialize|register)\b/i],
];
const NEGATIVE_RULES: readonly Rule[] = [
  ["pure-conceptual-question", 3, /^(?:what\s+is|explain\s+how|compare\s+)/i],
  ["explicit-local-scope", 3, /\b(?:on\s+this\s+machine|(?:script|tests?|command|build)\s+locally|debug(?:ging)?\s+locally|local\s+unit\s+test|local\s+postgresql|docker\s+compose|fix\s+the\s+typo)\b/i],
  ["text-only-review", 3, /\btext-only\s+review\s+comment\b|\breview\s+the\s+diff\b/i],
  ["local-code-or-git-edit", 2, /^(?:read\s+`[^`]+`|stage\s+my\s+changes|refactor\s+the|update\s+the\s+\w+\s+css)\b/i],
];

export function parseSkillDocument(markdown: string, skillPath: string) {
  const raw = markdown.replace(/\r\n/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  if (!fm) throw new Error(`Skill file ${skillPath} is missing valid YAML frontmatter delimited by ---`);
  const fields: Record<string, string> = {};
  for (const line of (fm[1] ?? "").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(t);
    if (!kv) throw new Error(`Invalid frontmatter line in ${skillPath}: ${line}`);
    const v = (kv[2] ?? "").trim();
    fields[kv[1] ?? ""] = /^(['"]).*\1$/.test(v) && v.length >= 2 ? v.slice(1, -1) : v;
  }
  const body = fm[2] ?? "";
  const prose = body.replace(/```[\s\S]*?```/g, "");
  return {
    path: skillPath,
    raw,
    body,
    frontmatter: { name: fields["name"] ?? "", description: fields["description"] ?? "", fields },
    sections: [...prose.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1]?.trim() ?? "").filter(Boolean),
    relativeLinks: [...new Set([...prose.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)].map((m) => (m[1]?.trim() ?? "").split(/[?#]/)[0] ?? "").filter((t) => t && !/^(?:https?:|mailto:|agenthaul:\/\/|#)/.test(t)))],
    mcpTools: [...new Set([...body.matchAll(/\b(agenthaul_[a-z][a-z0-9_]*)\b/g)].map((m) => m[1] ?? ""))].sort(),
    cliCommands: [...new Set([...body.matchAll(/\bagenthaul\s+([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)\b/g)].map((m) => `agenthaul ${(m[1] ?? "").trim()}`))].sort(),
  };
}

export function loadSkillEvalDataset(datasetPath = DEFAULT_DATASET_PATH): SkillEvalDataset {
  return SkillEvalDatasetSchema.parse(JSON.parse(readFileSync(datasetPath, "utf8")));
}

export function validateSkillAndDataset(skill: SkillDocument, dataset: SkillEvalDataset, repoRoot = REPO_ROOT) {
  const issues: { severity: "error" | "warning"; code: string; message: string }[] = [];
  const check = (ok: boolean, code: string, message: string) => { if (!ok) issues.push({ severity: "error", code, message }); };
  const skillDir = dirname(resolve(repoRoot, dataset.skill));
  const { name, description: desc } = skill.frontmatter;

  check(Boolean(name), "frontmatter.missing_name", "SKILL.md frontmatter is missing `name`.");
  if (name) {
    check(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name), "frontmatter.invalid_name", `SKILL.md name "${name}" must be lowercase kebab-case.`);
    check(name === basename(skillDir), "frontmatter.name_dir_mismatch", `SKILL.md name "${name}" does not match "${basename(skillDir)}".`);
  }
  check(Boolean(desc), "frontmatter.missing_description", "SKILL.md frontmatter is missing `description`.");
  if (desc) {
    check(desc.length >= 40, "frontmatter.description_too_short", `Description too short (${desc.length}; min 40).`);
    check(desc.length <= 1024, "frontmatter.description_too_long", `Description exceeds 1024 chars (${desc.length}).`);
    for (const [id, pat] of CORE_DOMAINS) check(pat.test(desc), `frontmatter.missing_domain_${id}`, `Description misses "${id}".`);
  }
  check(skill.raw.split("\n").length <= 500, "skill.too_many_lines", "SKILL.md exceeds 500 lines.");
  check(Buffer.byteLength(skill.raw, "utf8") <= 32 * 1024, "skill.too_large", "SKILL.md exceeds 32KB.");
  check(!SECRET_RE.test(skill.raw), "skill.secret_pattern", "SKILL.md matched a secret-like pattern.");

  const seenSections = new Set<string>();
  for (const sec of skill.sections) {
    check(!seenSections.has(sec), "skill.duplicate_section", `Duplicate ## section: "${sec}".`);
    seenSections.add(sec);
  }
  for (const rel of skill.relativeLinks) check(existsSync(resolve(skillDir, rel)), "skill.broken_link", `Broken relative link "${rel}".`);

  const seenIds = new Set<string>();
  const seenPrompts = new Set<string>();
  const covered = new Set<string>();
  let positiveCount = 0;
  let negativeCount = 0;
  for (const c of dataset.cases) {
    check(!seenIds.has(c.id), "dataset.duplicate_id", `Duplicate id "${c.id}".`);
    seenIds.add(c.id);
    const norm = c.prompt.trim().toLowerCase();
    check(!seenPrompts.has(norm), "dataset.duplicate_prompt", `Duplicate prompt in "${c.id}".`);
    seenPrompts.add(norm);
    check(!SECRET_RE.test(c.prompt), "dataset.secret_pattern", `Case "${c.id}" matched a secret-like pattern.`);
    if (c.shouldTrigger) {
      positiveCount += 1;
      check(c.id.startsWith("should-") && !c.id.startsWith("should-not-"), "dataset.positive_id_prefix", `"${c.id}" must start with "should-".`);
      check((c.expectedSections?.length ?? 0) > 0, "dataset.missing_expected_sections", `"${c.id}" missing expectedSections.`);
      for (const sec of c.expectedSections ?? []) {
        check(seenSections.has(sec), "dataset.unknown_section", `"${c.id}" references unknown section "${sec}".`);
        if (seenSections.has(sec)) covered.add(sec);
      }
      check((c.expectedGuidance?.length ?? 0) > 0, "dataset.missing_expected_guidance", `"${c.id}" missing expectedGuidance.`);
      for (const tok of c.expectedGuidance ?? []) check(skill.body.includes(tok), "dataset.missing_guidance_in_skill", `"${c.id}" guidance "${tok}" missing from SKILL.md.`);
    } else {
      negativeCount += 1;
      check(c.id.startsWith("should-not-"), "dataset.negative_id_prefix", `"${c.id}" must start with "should-not-".`);
      check((c.expectedSections?.length ?? 0) === 0, "dataset.negative_has_sections", `"${c.id}" must not declare expectedSections.`);
      check((c.expectedGuidance?.length ?? 0) === 0, "dataset.negative_has_guidance", `"${c.id}" must not declare expectedGuidance.`);
    }
  }
  check(positiveCount >= 10, "dataset.too_few_positives", `Need >= 10 positive cases (got ${positiveCount}).`);
  check(negativeCount >= 10, "dataset.too_few_negatives", `Need >= 10 negative cases (got ${negativeCount}).`);
  const uncoveredSections = skill.sections.filter((s) => !covered.has(s));
  for (const s of uncoveredSections) check(false, "coverage.uncovered_section", `Section "## ${s}" has no should-trigger eval case.`);
  return { ok: issues.every((i) => i.severity !== "error"), issues, coveredSections: [...covered], uncoveredSections, positiveCount, negativeCount };
}

export function classifyPromptDeterministically(skill: SkillDocument, prompt: string) {
  const skillText = `${skill.frontmatter.description}\n${skill.body}`;
  const matchedSignals: string[] = [];
  const negativeSignals: string[] = [];
  let score = 0;
  for (const [id, w, pat, support] of POSITIVE_RULES) if ((!support || support.test(skillText)) && pat.test(prompt)) { score += w; matchedSignals.push(id); }
  for (const [id, w, pat] of NEGATIVE_RULES) if (pat.test(prompt)) { score -= w; negativeSignals.push(id); }
  return { predictedTrigger: score >= 3, score, matchedSignals, negativeSignals };
}

export function scorePredictions(cases: readonly SkillEvalCase[], predictions: readonly TriggerPrediction[]) {
  const byId = new Map(predictions.map((p) => [p.caseId, p]));
  let tp = 0, tn = 0, fp = 0, fn = 0;
  const ordered: TriggerPrediction[] = [];
  const failures: TriggerPrediction[] = [];
  for (const c of cases) {
    const p = byId.get(c.id);
    if (!p) throw new Error(`Missing prediction for eval case "${c.id}"`);
    ordered.push(p);
    if (c.shouldTrigger && p.predictedTrigger) tp += 1;
    else if (!c.shouldTrigger && !p.predictedTrigger) tn += 1;
    else { if (p.predictedTrigger) fp += 1; else fn += 1; failures.push(p); }
  }
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { predictions: ordered, metrics: { total: cases.length, truePositives: tp, trueNegatives: tn, falsePositives: fp, falseNegatives: fn, precision, recall, f1, accuracy: cases.length === 0 ? 1 : (tp + tn) / cases.length }, failures };
}

const selectCases = (cases: readonly SkillEvalCase[], filter?: string) => {
  const selected = filter ? cases.filter((c) => c.id.includes(filter) || c.category.includes(filter)) : cases;
  if (selected.length === 0) {
    throw new Error(filter ? `No eval cases matched filter "${filter}"` : "Eval dataset contains no cases");
  }
  return selected;
};

export function evaluateStructuralBoundary(skill: SkillDocument, dataset: SkillEvalDataset, filter?: string) {
  const cases = selectCases(dataset.cases, filter);
  return scorePredictions(cases, cases.map((c) => {
    const d = classifyPromptDeterministically(skill, c.prompt);
    const reason = [d.matchedSignals.length ? `+${d.matchedSignals.join(",")}` : "", d.negativeSignals.length ? `-${d.negativeSignals.join(",")}` : ""].filter(Boolean).join(" ") || "no skill signals matched";
    return { caseId: c.id, shouldTrigger: c.shouldTrigger, predictedTrigger: d.predictedTrigger, reason, score: d.score };
  }));
}

export function buildLiveTriggerPrompt(skill: SkillDocument, evalCase: SkillEvalCase, includeHeadings = false) {
  const headings = includeHeadings ? `\nSkill sections: ${skill.sections.join(", ")}` : "";
  return {
    system: 'You are a coding-agent skill router. Trigger ONLY when the request genuinely benefits from the skill; skip local edits, file reads, generic git, single fast local tests, or conceptual questions. Respond with strict JSON only: {"trigger": true|false, "reason": "short explanation"}',
    prompt: `Skill name: ${skill.frontmatter.name}\nSkill description: ${skill.frontmatter.description}${headings}\n\nUser request: ${evalCase.prompt}`,
    skillName: skill.frontmatter.name,
    skillDescription: skill.frontmatter.description,
    caseId: evalCase.id,
    userPrompt: evalCase.prompt,
  };
}

export function parseLiveTriggerResponse(rawText: string) {
  const trimmed = rawText.trim();
  const candidate = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end < start) throw new Error(`Model response did not contain a JSON object: ${trimmed.slice(0, 160)}`);
  return z.object({ trigger: z.boolean(), reason: z.string().default("") }).parse(JSON.parse(candidate.slice(start, end + 1)));
}

async function queryLiveProvider(payload: ReturnType<typeof buildLiveTriggerPrompt>, options: LiveEvalOptions) {
  if (options.provider === "cmd") {
    if (!options.cmd) throw new Error("--cmd is required when using --provider cmd");
    const r = spawnSync("bash", ["-c", options.cmd], { input: JSON.stringify(payload), encoding: "utf8", timeout: 60_000 });
    if (r.error) throw new Error(`Live eval command failed: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`Live eval command exited ${String(r.status)}: ${(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
    return parseLiveTriggerResponse(r.stdout);
  }
  const isAnthropic = options.provider === "anthropic";
  const apiKey = options.apiKey ?? process.env[isAnthropic ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"];
  if (!apiKey) throw new Error(`${isAnthropic ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"} is required for --mode live --provider ${options.provider}`);
  const res = await (options.fetchImpl ?? fetch)(isAnthropic ? "https://api.anthropic.com/v1/messages" : "https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: isAnthropic ? { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(isAnthropic
      ? { model: options.model ?? "claude-haiku-4-5-20251001", max_tokens: 160, temperature: 0, system: payload.system, messages: [{ role: "user", content: payload.prompt }] }
      : { model: options.model ?? "gpt-4.1-mini", max_tokens: 160, temperature: 0, response_format: { type: "json_object" }, messages: [{ role: "system", content: payload.system }, { role: "user", content: payload.prompt }] }),
  });
  if (!res.ok) throw new Error(`${options.provider} API returned HTTP ${res.status}`);
  const json: unknown = await res.json();
  const text = isAnthropic
    ? z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) }).parse(json).content.find((b) => b.type === "text")?.text ?? ""
    : z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().nullable().optional() }) })) }).parse(json).choices[0]?.message.content ?? "";
  return parseLiveTriggerResponse(text);
}

export async function runLiveTriggerEval(skill: SkillDocument, dataset: SkillEvalDataset, options: LiveEvalOptions) {
  const cases = selectCases(dataset.cases, options.filter);
  const predictions: TriggerPrediction[] = [];
  for (const c of cases) {
    const payload = buildLiveTriggerPrompt(skill, c, options.includeHeadings ?? false);
    const d = options.dryRun
      ? { trigger: classifyPromptDeterministically(skill, c.prompt).predictedTrigger, reason: `dry-run (${payload.prompt.length} chars)` }
      : await queryLiveProvider(payload, options);
    predictions.push({
      caseId: c.id,
      shouldTrigger: c.shouldTrigger,
      predictedTrigger: d.trigger,
      reason: d.reason || "(no reason provided)",
      ...(options.dryRun ? { payload } : {}),
    });
  }
  return scorePredictions(cases, predictions);
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

export function formatSummaryReport(mode: "structural" | "live", summary: ReturnType<typeof scorePredictions> | undefined, validation?: ValidationResult): string {
  const lines = [`agenthaul skill eval (${mode})`];
  if (validation) {
    lines.push(`structural: ${validation.ok ? "PASS" : "FAIL"} (positives=${validation.positiveCount}, negatives=${validation.negativeCount}, sections=${validation.coveredSections.length}/${validation.coveredSections.length + validation.uncoveredSections.length})`);
    for (const i of validation.issues) lines.push(`  [${i.severity}] ${i.code}: ${i.message}`);
  }
  if (!summary) {
    lines.push("live evaluation skipped due to structural/dataset validation errors");
    return `${lines.join("\n")}\n`;
  }
  const m = summary.metrics;
  lines.push(`trigger metrics: total=${m.total} tp=${m.truePositives} tn=${m.trueNegatives} fp=${m.falsePositives} fn=${m.falseNegatives} precision=${pct(m.precision)} recall=${pct(m.recall)} f1=${pct(m.f1)} accuracy=${pct(m.accuracy)}`);
  if (summary.failures.length > 0) {
    lines.push("misclassified cases:", ...summary.failures.map((f) => `  - ${f.caseId}: expected=${String(f.shouldTrigger)} predicted=${String(f.predictedTrigger)} (${f.reason})`));
  }
  return `${lines.join("\n")}\n`;
}

const HELP_TEXT = "Usage: bun run eval:skill -- [--mode structural|live] [--dataset <path>] [--filter <str>] [--provider anthropic|openai|cmd] [--model <name>] [--cmd <sh>] [--with-headings] [--dry-run] [--min-precision <0..1>] [--min-recall <0..1>] [--json] [--help]\n";
const parseRatio = (flag: string, raw: string | undefined, fallback: number) => {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${flag} must be between 0 and 1`);
  return n;
};

export function parseCliArgs(argv: readonly string[]) {
  const { values } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    strict: true,
    options: {
      mode: { type: "string", default: "structural" }, dataset: { type: "string" }, filter: { type: "string" },
      provider: { type: "string", default: "anthropic" }, model: { type: "string" }, cmd: { type: "string" },
      "with-headings": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false },
      "min-precision": { type: "string" }, "min-recall": { type: "string" }, json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.mode !== "structural" && values.mode !== "live") throw new Error(`Invalid --mode "${values.mode}"`);
  if (values.provider !== "anthropic" && values.provider !== "openai" && values.provider !== "cmd") throw new Error(`Invalid --provider "${values.provider}"`);
  const threshold = values.mode === "live" ? 0.9 : 1;
  return {
    mode: values.mode as "structural" | "live",
    datasetPath: values.dataset ? resolve(values.dataset) : DEFAULT_DATASET_PATH,
    json: values.json,
    ...(values.filter !== undefined ? { filter: values.filter } : {}),
    provider: values.provider as LiveProvider,
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values.cmd !== undefined ? { cmd: values.cmd } : {}),
    includeHeadings: values["with-headings"],
    dryRun: values["dry-run"],
    minPrecision: parseRatio("--min-precision", values["min-precision"], threshold),
    minRecall: parseRatio("--min-recall", values["min-recall"], threshold),
    help: values.help,
  };
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s));
  const env = deps.env ?? process.env;
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  let opts: ReturnType<typeof parseCliArgs>;
  try { opts = parseCliArgs(argv); } catch (e) { stderr(`${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  if (opts.help) { stdout(HELP_TEXT); return 0; }

  const dataset = loadSkillEvalDataset(opts.datasetPath);
  const skillPath = resolve(repoRoot, dataset.skill);
  const skill = parseSkillDocument(readFileSync(skillPath, "utf8"), skillPath);
  const validation = validateSkillAndDataset(skill, dataset, repoRoot);

  let summary: ReturnType<typeof scorePredictions>;
  if (opts.mode === "live") {
    if (!opts.dryRun && !validation.ok) {
      stdout(
        opts.json
          ? `${JSON.stringify({ ok: false, mode: opts.mode, skill: dataset.skill, validation, failures: [], predictions: [] }, null, 2)}\n`
          : formatSummaryReport(opts.mode, undefined, validation),
      );
      return 1;
    }
    const apiKey = opts.provider === "anthropic" ? env["ANTHROPIC_API_KEY"] : opts.provider === "openai" ? env["OPENAI_API_KEY"] : undefined;
    try {
      summary = await runLiveTriggerEval(skill, dataset, {
        provider: opts.provider, ...(opts.model !== undefined ? { model: opts.model } : {}), ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}), includeHeadings: opts.includeHeadings, dryRun: opts.dryRun,
        ...(opts.filter !== undefined ? { filter: opts.filter } : {}), ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      });
    } catch (e) { stderr(`${e instanceof Error ? e.message : String(e)}\n`); return 1; }
  } else {
    try {
      summary = evaluateStructuralBoundary(skill, dataset, opts.filter);
    } catch (e) { stderr(`${e instanceof Error ? e.message : String(e)}\n`); return 1; }
  }
  const ok = validation.ok && summary.metrics.precision >= opts.minPrecision && summary.metrics.recall >= opts.minRecall;
  stdout(opts.json ? `${JSON.stringify({ ok, mode: opts.mode, skill: dataset.skill, validation, metrics: summary.metrics, failures: summary.failures, predictions: summary.predictions }, null, 2)}\n` : formatSummaryReport(opts.mode, summary, validation));
  return ok ? 0 : 1;
}

if (import.meta.main) runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
