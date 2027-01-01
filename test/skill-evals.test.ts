import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_DATASET_PATH,
  SkillEvalCaseSchema,
  SkillEvalDatasetSchema,
  buildLiveTriggerPrompt,
  classifyPromptDeterministically,
  evaluateStructuralBoundary,
  formatSummaryReport,
  loadSkillEvalDataset,
  parseCliArgs,
  parseLiveTriggerResponse,
  parseSkillDocument,
  runCli,
  runLiveTriggerEval,
  scorePredictions,
  validateSkillAndDataset,
  type SkillEvalDataset,
} from "./skill-evals-runner.js";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SKILL_PATH = resolve(REPO_ROOT, "skills/agenthaul/SKILL.md");

describe("agenthaul skill evals", () => {
  const dataset = loadSkillEvalDataset(DEFAULT_DATASET_PATH);
  const skill = parseSkillDocument(readFileSync(SKILL_PATH, "utf8"), SKILL_PATH);

  test("validates SKILL.md frontmatter, links, and section coverage against eval dataset", () => {
    expect(SkillEvalDatasetSchema.safeParse(dataset).success).toBe(true);
    for (const evalCase of dataset.cases) {
      expect(SkillEvalCaseSchema.safeParse(evalCase).success).toBe(true);
    }

    const validation = validateSkillAndDataset(skill, dataset, REPO_ROOT);
    expect(validation.issues).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.positiveCount).toBeGreaterThanOrEqual(10);
    expect(validation.negativeCount).toBeGreaterThanOrEqual(10);
    expect(validation.uncoveredSections).toEqual([]);
    expect(skill.frontmatter.name).toBe("agenthaul");
    expect(skill.relativeLinks).toContain("references/pr-comment.md");
    expect(skill.mcpTools).toContain("agenthaul_check");
    expect(skill.cliCommands).toContain("agenthaul check");
  });

  test("deterministic boundary classifier separates all should-trigger and should-not-trigger tasks", () => {
    const summary = evaluateStructuralBoundary(skill, dataset);
    const expectedPositives = dataset.cases.filter((c) => c.shouldTrigger).length;
    const expectedNegatives = dataset.cases.filter((c) => !c.shouldTrigger).length;
    expect(summary.failures).toEqual([]);
    expect(summary.metrics.precision).toBe(1);
    expect(summary.metrics.recall).toBe(1);
    expect(summary.metrics.f1).toBe(1);
    expect(summary.metrics.accuracy).toBe(1);
    expect(summary.metrics.truePositives).toBe(expectedPositives);
    expect(summary.metrics.trueNegatives).toBe(expectedNegatives);
  });

  test("deterministic classifier flips when a local prompt becomes a remote offload task", () => {
    const local = classifyPromptDeterministically(
      skill,
      "Run the single fast local unit test file `bun test test/parser.test.ts` on this machine.",
    );
    const remote = classifyPromptDeterministically(
      skill,
      "Offload the full monorepo test suite to our cloud check runner.",
    );
    expect(local.predictedTrigger).toBe(false);
    expect(remote.predictedTrigger).toBe(true);
    expect(remote.score).toBeGreaterThan(local.score);
  });

  test("detects broken frontmatter, uncovered sections, and missing guidance regressions", () => {
    expect(() => parseSkillDocument("# No frontmatter here\n", "broken.md")).toThrow(/missing valid YAML frontmatter/i);

    const brokenSkill = parseSkillDocument(
      [
        "---",
        "name: wrong-name",
        "description: Too short.",
        "---",
        "",
        "# Broken",
        "",
        "## Checks",
        "See [missing](references/does-not-exist.md).",
        "",
        "## Uncovered Section",
        "Nothing references this section.",
      ].join("\n"),
      SKILL_PATH,
    );

    const validation = validateSkillAndDataset(brokenSkill, dataset, REPO_ROOT);
    expect(validation.ok).toBe(false);
    const codes = new Set(validation.issues.map((issue) => issue.code));
    expect(codes.has("frontmatter.name_dir_mismatch")).toBe(true);
    expect(codes.has("frontmatter.description_too_short")).toBe(true);
    expect(codes.has("skill.broken_link")).toBe(true);
    expect(codes.has("coverage.uncovered_section")).toBe(true);
    expect(codes.has("dataset.missing_guidance_in_skill")).toBe(true);
  });

  test("scores confusion matrix accurately when predictions contain false positives and false negatives", () => {
    const subset = dataset.cases.slice(0, 2).concat(dataset.cases.slice(-2));
    const summary = scorePredictions(subset, [
      { caseId: subset[0]!.id, shouldTrigger: true, predictedTrigger: true, reason: "tp" },
      { caseId: subset[1]!.id, shouldTrigger: true, predictedTrigger: false, reason: "fn" },
      { caseId: subset[2]!.id, shouldTrigger: false, predictedTrigger: true, reason: "fp" },
      { caseId: subset[3]!.id, shouldTrigger: false, predictedTrigger: false, reason: "tn" },
    ]);
    expect(summary.metrics.truePositives).toBe(1);
    expect(summary.metrics.falseNegatives).toBe(1);
    expect(summary.metrics.falsePositives).toBe(1);
    expect(summary.metrics.trueNegatives).toBe(1);
    expect(summary.metrics.precision).toBe(0.5);
    expect(summary.metrics.recall).toBe(0.5);
    expect(summary.metrics.f1).toBe(0.5);
    expect(summary.metrics.accuracy).toBe(0.5);
    expect(summary.failures).toHaveLength(2);

    const report = formatSummaryReport("live", summary);
    expect(report).toContain("misclassified cases:");
    expect(report).toContain("precision=50.0%");
  });

  test("builds live router prompts and parses fenced or raw JSON decisions", () => {
    const sample = dataset.cases[0]!;
    const withoutHeadings = buildLiveTriggerPrompt(skill, sample, false);
    const withHeadings = buildLiveTriggerPrompt(skill, sample, true);

    expect(withoutHeadings.skillName).toBe("agenthaul");
    expect(withoutHeadings.prompt).toContain(skill.frontmatter.description);
    expect(withoutHeadings.prompt).not.toContain("Skill sections:");
    expect(withHeadings.prompt).toContain("Skill sections:");

    expect(parseLiveTriggerResponse('{"trigger": true, "reason": "remote checks"}')).toEqual({
      trigger: true,
      reason: "remote checks",
    });
    expect(parseLiveTriggerResponse('```json\n{"trigger": false, "reason": "local edit"}\n```')).toEqual({
      trigger: false,
      reason: "local edit",
    });
    expect(() => parseLiveTriggerResponse("not json")).toThrow(/did not contain a JSON object/i);
  });

  test("runs live trigger eval with dry-run, mocked HTTP fetch, and custom cmd provider", async () => {
    const drySummary = await runLiveTriggerEval(skill, dataset, {
      provider: "anthropic",
      dryRun: true,
      filter: "should-remote-checks",
    });
    expect(drySummary.metrics.total).toBe(1);
    expect(drySummary.metrics.truePositives).toBe(1);
    expect(drySummary.predictions[0]?.payload?.caseId).toBe("should-remote-checks");
    expect(drySummary.predictions[0]?.payload?.prompt).toContain(skill.frontmatter.description);

    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: '{"trigger": true, "reason": "matches remote checks"}' }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const anthropicSummary = await runLiveTriggerEval(skill, dataset, {
      provider: "anthropic",
      apiKey: "test-key-not-logged",
      filter: "should-remote-checks",
      fetchImpl: mockFetch,
    });
    expect(anthropicSummary.metrics.truePositives).toBe(1);

    const cmdSummary = await runLiveTriggerEval(skill, dataset, {
      provider: "cmd",
      cmd: 'node -e \'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(JSON.stringify({ trigger: d.caseId.startsWith("should-") && !d.caseId.startsWith("should-not-"), reason: "cmd harness" }));\'',
      filter: "should-not-local-typo-edit",
    });
    expect(cmdSummary.metrics.total).toBe(1);
    expect(cmdSummary.metrics.trueNegatives).toBe(1);
  });

  test("CLI parser and runner support structural, json, help, and error paths", async () => {
    const parsed = parseCliArgs(["--mode", "live", "--provider", "openai", "--min-precision", "0.95", "--json"]);
    expect(parsed.mode).toBe("live");
    expect(parsed.provider).toBe("openai");
    expect(parsed.minPrecision).toBe(0.95);
    expect(parsed.json).toBe(true);

    let out = "";
    let err = "";
    const code = await runCli(["--json"], {
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: (chunk) => {
        err += chunk;
      },
    });
    expect(code).toBe(0);
    expect(err).toBe("");
    const jsonOutput = JSON.parse(out) as { ok: boolean; metrics: { total: number; accuracy: number } };
    expect(jsonOutput.ok).toBe(true);
    expect(jsonOutput.metrics.total).toBe(dataset.cases.length);
    expect(jsonOutput.metrics.accuracy).toBe(1);

    let helpOut = "";
    expect(
      await runCli(["--help"], {
        stdout: (chunk) => {
          helpOut += chunk;
        },
      }),
    ).toBe(0);
    expect(helpOut).toContain("Usage: bun run eval:skill");

    let badErr = "";
    expect(
      await runCli(["--unknown-flag"], {
        stderr: (chunk) => {
          badErr += chunk;
        },
      }),
    ).toBe(2);
    expect(badErr).toContain("Unknown option");
  });

  test("dataset rejects invalid negative case with expectedSections", () => {
    const invalidDataset: SkillEvalDataset = {
      ...dataset,
      cases: [
        ...dataset.cases,
        {
          id: "should-not-bad-case",
          shouldTrigger: false,
          category: "local-edit",
          prompt: "Fix a spelling mistake in a local comment inside `src/index.ts`.",
          rationale: "Negative case should not expect skill sections.",
          expectedSections: ["Checks"],
        },
      ],
    };
    const result = validateSkillAndDataset(skill, invalidDataset, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "dataset.negative_has_sections")).toBe(true);
  });

  test("rejects filters that select no cases while preserving negative-only subsets", async () => {
    expect(() => evaluateStructuralBoundary(skill, dataset, "no-such-eval-case")).toThrow(/No eval cases matched filter/);
    await expect(
      runLiveTriggerEval(skill, dataset, { provider: "anthropic", dryRun: true, filter: "no-such-eval-case" }),
    ).rejects.toThrow(/No eval cases matched filter/);

    let structuralErr = "";
    expect(
      await runCli(["--filter", "no-such-eval-case"], {
        stderr: (chunk) => {
          structuralErr += chunk;
        },
      }),
    ).toBe(1);
    expect(structuralErr).toContain("No eval cases matched filter");

    let liveErr = "";
    expect(
      await runCli(["--mode", "live", "--dry-run", "--filter", "no-such-eval-case"], {
        stderr: (chunk) => {
          liveErr += chunk;
        },
      }),
    ).toBe(1);
    expect(liveErr).toContain("No eval cases matched filter");

    // Negative-only subset still succeeds cleanly.
    const negOnly = evaluateStructuralBoundary(skill, dataset, "should-not-local-typo-edit");
    expect(negOnly.metrics.total).toBe(1);
    expect(negOnly.metrics.trueNegatives).toBe(1);
    expect(negOnly.failures).toEqual([]);
  });

  test("live mode aborts before calling provider when dataset validation fails, while dry-run still runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agenthaul-skill-eval-secret-"));
    const badDatasetPath = join(dir, "skill-evals.json");
    const secretDataset: SkillEvalDataset = {
      ...dataset,
      cases: [
        ...dataset.cases,
        {
          id: "should-not-secret-leak",
          shouldTrigger: false,
          category: "local-edit",
          prompt: `Inspect why ${["sk", "1234567890abcdefghijklmno"].join("-")} appears in a local test fixture.`,
          rationale: "Contains a secret-like token that must never be sent to an external provider.",
        },
      ],
    };
    writeFileSync(badDatasetPath, JSON.stringify(secretDataset, null, 2));

    let fetchCalls = 0;
    const guardedFetch = (async () => {
      fetchCalls += 1;
      throw new Error("Provider fetch must not be called when validation fails");
    }) as unknown as typeof fetch;

    try {
      let jsonOut = "";
      const jsonCode = await runCli(
        ["--mode", "live", "--provider", "anthropic", "--dataset", badDatasetPath, "--json"],
        {
          env: { ANTHROPIC_API_KEY: "test-key" },
          fetchImpl: guardedFetch,
          stdout: (chunk) => {
            jsonOut += chunk;
          },
        },
      );
      expect(jsonCode).toBe(1);
      expect(fetchCalls).toBe(0);
      const parsed = JSON.parse(jsonOut) as { ok: boolean; validation: { ok: boolean; issues: { code: string }[] } };
      expect(parsed.ok).toBe(false);
      expect(parsed.validation.ok).toBe(false);
      expect(parsed.validation.issues.some((i) => i.code === "dataset.secret_pattern")).toBe(true);

      let textOut = "";
      const textCode = await runCli(
        ["--mode", "live", "--provider", "anthropic", "--dataset", badDatasetPath],
        {
          env: { ANTHROPIC_API_KEY: "test-key" },
          fetchImpl: guardedFetch,
          stdout: (chunk) => {
            textOut += chunk;
          },
        },
      );
      expect(textCode).toBe(1);
      expect(fetchCalls).toBe(0);
      expect(textOut).toContain("dataset.secret_pattern");

      // Dry-run still executes locally (no network calls) and reports payloads in --json mode.
      let dryOut = "";
      const dryCode = await runCli(
        ["--mode", "live", "--dry-run", "--dataset", badDatasetPath, "--filter", "should-remote-checks", "--json"],
        {
          fetchImpl: guardedFetch,
          stdout: (chunk) => {
            dryOut += chunk;
          },
        },
      );
      expect(dryCode).toBe(1);
      expect(fetchCalls).toBe(0);
      const dryParsed = JSON.parse(dryOut) as { predictions: { payload?: { prompt: string } }[] };
      expect(dryParsed.predictions[0]?.payload?.prompt).toContain("User request:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
