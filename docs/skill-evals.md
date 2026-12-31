# Agent Skill Evaluations

`agenthaul` ships an agent skill at [`skills/agenthaul/SKILL.md`](../skills/agenthaul/SKILL.md). To prevent silent regressions in skill metadata, broken relative links, documentation drift, or over/under-triggering, the repository maintains a deterministic and live-capable evaluation suite.

## Dataset

The machine-readable eval dataset lives at [`test/fixtures/skill-evals.json`](../test/fixtures/skill-evals.json) and is validated against strict Zod schemas in [`test/skill-evals-runner.ts`](../test/skill-evals-runner.ts).

- **Should-trigger cases (14):** Cover every `##` section of `skills/agenthaul/SKILL.md` — remote checks and builds, async MCP jobs, cloud Android phone verification/debugging/secret entry, cloud iOS Simulator runs, paired screenshot/PR evidence capture, reaping stale ephemeral VMs, checking cloud usage/budgets, persistent remote workspaces, remote cache probing, non-interactive `init`, and custom MCP tools.
- **Should-not-trigger cases (12):** Cover routine local work (typo edits, reading a local file, generic git commits, single fast local unit tests, pure documentation questions, local refactoring, CSS edits) as well as boundary near-misses (text-only PR code reviews, local Docker Compose commands, conceptual Android `adb logcat` questions, GitHub Actions YAML syntax questions, and general cloud storage pricing comparisons).

Keep all prompts generic and repository-agnostic (no product-specific or proprietary vocabulary, and no secrets).

## Running Deterministic Structural & Boundary Checks

The deterministic suite runs automatically as part of `bun test` and `bun run verify`, or standalone via:

```sh
bun run test:skill-evals
```

To invoke the CLI runner directly for human-readable or JSON output:

```sh
bun run eval:skill
bun run eval:skill -- --json
bun run eval:skill -- --filter android-phone
```

What deterministic mode validates:

1. **Frontmatter integrity:** `name` is lowercase kebab-case matching `skills/agenthaul/`, `description` is non-empty and within length bounds (40–1024 chars), and core trigger domains are present.
2. **Skill hygiene:** No duplicate `##` headings, bounded file size/line count, zero secret-like patterns, and every relative Markdown link (such as `references/pr-comment.md`) resolves to an existing file.
3. **Trigger & guidance coverage:** Every `##` section in `SKILL.md` is covered by at least one `shouldTrigger: true` case, and every `expectedGuidance` command, flag, or MCP tool name appears verbatim in `SKILL.md`.
4. **Boundary classification:** Scores positive and negative prompts deterministically and enforces precision/recall thresholds (default `1.0` in structural mode).

### Documented Deterministic Run

```text
$ bun run eval:skill
agenthaul skill eval (structural)
structural: PASS (positives=14, negatives=12, sections=9/9)
trigger metrics: total=26 tp=14 tn=12 fp=0 fn=0 precision=100.0% recall=100.0% f1=100.0% accuracy=100.0%
```

## Running Live LLM Trigger Evals

To measure real-world skill-router triggering against `SKILL.md` frontmatter (and optionally `##` headings with `--with-headings`), run `--mode live` against an LLM API or any local agent CLI wrapper.

Run a network-free dry-run smoke check first, or pass `--json` to inspect the exact router payloads that would be sent:

```sh
bun run eval:skill -- --mode live --dry-run
bun run eval:skill -- --mode live --dry-run --json
```

Run against the Anthropic Messages API (uses `ANTHROPIC_API_KEY`, never logged):

```sh
ANTHROPIC_API_KEY=... bun run eval:skill -- --mode live --provider anthropic --model claude-haiku-4-5-20251001
```

Run against the OpenAI Chat Completions API (uses `OPENAI_API_KEY`, never logged):

```sh
OPENAI_API_KEY=... bun run eval:skill -- --mode live --provider openai --model gpt-4.1-mini
```

Run through any custom local CLI/agent harness via `--provider cmd` (receives `{ system, prompt, skillName, skillDescription, caseId, userPrompt }` on stdin and prints `{"trigger": true|false, "reason": "..."}` to stdout):

```sh
bun run eval:skill -- --mode live --provider cmd --cmd './my-router-wrapper.sh'
```

Useful live flags:

- `--with-headings`: Include `SKILL.md` `##` headings alongside `name` and `description` in the router prompt.
- `--filter <substring>`: Run a subset of cases by `id` or `category` while iterating on the skill description.
- `--min-precision <0..1>` / `--min-recall <0..1>`: Override pass/fail thresholds (default `0.9` in live mode).
- `--json`: Emit machine-readable JSON with per-case predictions, reasons, and confusion metrics.

## Updating Evals When Editing `SKILL.md`

When adding a new section, CLI subcommand, or MCP tool to `skills/agenthaul/SKILL.md`:

1. Add at least one realistic `shouldTrigger: true` case in `test/fixtures/skill-evals.json` referencing the new `expectedSections` and verbatim `expectedGuidance`.
2. Add a corresponding `shouldTrigger: false` near-miss boundary case if the new capability introduces ambiguous vocabulary.
3. Run `bun run test:skill-evals`, `bun run eval:skill`, and `bun run verify`.
4. If you edited the frontmatter `description`, run a live trigger eval (`--mode live`) to confirm precision and recall remain within budget.
