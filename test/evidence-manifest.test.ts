import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EVIDENCE_MANIFEST_SCHEMA_VERSION,
  createEvidenceManifest,
  defineConfig,
  formatEvidenceManifestMarkdown,
  localSink,
  makeCtx,
  parseEvidenceManifest,
  runEvidence,
  serializeEvidenceManifest,
  writeEvidenceManifest,
} from "../src/index.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "agenthaul-evidence-manifest-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("evidence manifest primitive", () => {
  test("creates a single-capture manifest with generic fields and derives artifacts from paired captures", () => {
    const manifest = createEvidenceManifest({
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      baseRef: "origin/main",
      baseCommitSha: "fedcba9876543210fedcba9876543210fedcba98",
      headRef: "HEAD",
      createdAt: "2026-12-30T00:00:00.000Z",
      captureName: "home-screen",
      device: "Pixel 7",
      viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
      command: "bun run capture:home",
      durationMs: 4250,
      costEstimate: { usd: 0.0125, amount: 0.5, unit: "machineMinutes", note: "ephemeral VM" },
      notChecked: ["  Offline state not exercised  ", "", "Landscape layout skipped", "Offline state not exercised"],
      pairs: [
        {
          name: "01-home.png",
          baseUrl: "https://example.test/base/01-home.png",
          headUrl: "https://example.test/head/01-home.png",
        },
        {
          name: "02-transition.mp4",
          headUrl: "https://example.test/head/02-transition.mp4",
        },
      ],
    });

    expect(manifest.schemaVersion).toBe(EVIDENCE_MANIFEST_SCHEMA_VERSION);
    expect(manifest.createdAt).toBe("2026-12-30T00:00:00.000Z");
    expect(manifest.commitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(manifest.captureName).toBe("home-screen");
    expect(manifest.device).toBe("Pixel 7");
    expect(manifest.viewport).toEqual({ width: 412, height: 915, deviceScaleFactor: 2.625 });
    expect(manifest.command).toBe("bun run capture:home");
    expect(manifest.durationMs).toBe(4250);
    expect(manifest.costEstimate).toEqual({
      usd: 0.0125,
      amount: 0.5,
      unit: "machineMinutes",
      note: "ephemeral VM",
    });
    expect(manifest.notChecked).toEqual(["Offline state not exercised", "Landscape layout skipped"]);
    expect(manifest.artifacts).toEqual([
      { name: "01-home.png", url: "https://example.test/base/01-home.png", role: "base", contentType: "image/png" },
      { name: "01-home.png", url: "https://example.test/head/01-home.png", role: "head", contentType: "image/png" },
      { name: "02-transition.mp4", url: "https://example.test/head/02-transition.mp4", role: "head", contentType: "video/mp4" },
    ]);
    expect(manifest.captures).toHaveLength(1);
    expect(manifest.captures[0]!.pairs).toHaveLength(2);
  });

  test("creates a multi-capture manifest, sums duration and cost estimates, and omits single-capture shortcuts", () => {
    const manifest = createEvidenceManifest({
      commitSha: "abc1234",
      baseRef: "main",
      headRef: "HEAD",
      createdAt: "2026-12-30T00:00:00.000Z",
      notChecked: ["Dark theme not captured"],
      captures: [
        {
          captureName: "desktop",
          device: "Desktop",
          viewport: "1280x720",
          command: "bun run cap:desktop",
          durationMs: 1200,
          costEstimate: { usd: 0.01, amount: 0.25, unit: "machineMinutes" },
          notChecked: ["Print styles skipped"],
          artifacts: [{ name: "desktop.png", url: "https://example.test/desktop.png" }],
        },
        {
          captureName: "mobile",
          device: "Mobile",
          viewport: { width: 390, height: 844 },
          command: "bun run cap:mobile",
          durationMs: 65000,
          costEstimate: { usd: 0.02, amount: 0.75, unit: "machineMinutes" },
          artifacts: [{ name: "mobile.png", path: "out/mobile.png", role: "head" }],
        },
      ],
    });

    expect(manifest.captureName).toBeUndefined();
    expect(manifest.command).toBeUndefined();
    expect(manifest.device).toBeUndefined();
    expect(manifest.viewport).toBeUndefined();
    expect(manifest.durationMs).toBe(66200);
    expect(manifest.costEstimate).toEqual({ usd: 0.03, amount: 1, unit: "machineMinutes" });
    expect(manifest.notChecked).toEqual(["Dark theme not captured"]);
    expect(manifest.captures[0]!.notChecked).toEqual(["Print styles skipped"]);
    expect(manifest.artifacts).toEqual([
      { name: "desktop.png", url: "https://example.test/desktop.png" },
      { name: "mobile.png", path: "out/mobile.png", role: "head" },
    ]);
  });

  test("omits run-level costEstimate when any capture lacks a costEstimate", () => {
    const manifest = createEvidenceManifest({
      commitSha: "abc1234",
      createdAt: "2026-12-30T00:00:00.000Z",
      captures: [
        {
          captureName: "priced",
          command: "echo priced",
          durationMs: 1000,
          costEstimate: { usd: 0.01 },
          artifacts: [{ name: "a.png", url: "https://example.test/a.png" }],
        },
        {
          captureName: "unpriced",
          command: "echo unpriced",
          durationMs: 2000,
          artifacts: [{ name: "b.png", url: "https://example.test/b.png" }],
        },
      ],
    });

    expect(manifest.costEstimate).toBeUndefined();
    const md = formatEvidenceManifestMarkdown(manifest);
    expect(md).toContain("| `priced` | `abc1234` | `echo priced` | 1.0s | $0.0100 | 1 artifact |");
    expect(md).toContain("| `unpriced` | `abc1234` | `echo unpriced` | 2.0s | — | 1 artifact |");
    expect(md).not.toContain("Estimated cost:");
  });

  test("serializes, parses, and writes structured JSON manifests with strict schema validation", async () => {
    const manifest = createEvidenceManifest({
      commitSha: "deadbeef1234",
      createdAt: "2026-12-30T00:00:00.000Z",
      captureName: "smoke",
      viewport: "1440x900",
      command: "echo ok",
      durationMs: 850,
      notChecked: ["Slow network profile not tested"],
      artifacts: [{ name: "shot.png", url: "https://example.test/shot.png", contentType: "image/png" }],
    });

    const prettyJson = serializeEvidenceManifest(manifest);
    const compactJson = serializeEvidenceManifest(manifest, { pretty: false });
    expect(prettyJson).toContain("\n");
    expect(compactJson).not.toContain("\n");
    expect(parseEvidenceManifest(prettyJson)).toEqual(manifest);
    expect(parseEvidenceManifest(compactJson)).toEqual(manifest);

    await withTempDir((dir) => {
      const target = join(dir, "nested", "manifest.json");
      const writtenPath = writeEvidenceManifest(target, manifest);
      expect(writtenPath).toBe(target);
      const diskJson = readFileSync(writtenPath, "utf8");
      expect(parseEvidenceManifest(diskJson)).toEqual(manifest);
    });

    expect(() => parseEvidenceManifest("{not-json")).toThrow(/Invalid evidence manifest JSON/);
    expect(() =>
      parseEvidenceManifest(JSON.stringify({ ...manifest, unexpectedField: true })),
    ).toThrow(/unexpectedField/);
    expect(() =>
      createEvidenceManifest({
        commitSha: "abc1234",
        captures: [],
      }),
    ).toThrow(/at least one capture/);
    expect(() =>
      createEvidenceManifest({
        commitSha: "abc1234",
        captureName: "bad",
        command: "true",
        durationMs: -1,
      }),
    ).toThrow();
    expect(() =>
      createEvidenceManifest({
        commitSha: "abc1234",
        captureName: "bad-cost",
        command: "true",
        durationMs: 100,
        costEstimate: { amount: 2 },
      }),
    ).toThrow(/unit/);
  });

  test("renders generic PR markdown table with optional columns, paired media, and deduplicated notChecked notes", () => {
    const manifest = createEvidenceManifest({
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      baseRef: "origin/main",
      headRef: "HEAD",
      createdAt: "2026-12-30T00:00:00.000Z",
      captureName: "home-screen",
      device: "Pixel 7",
      viewport: { width: 412, height: 915, deviceScaleFactor: 2 },
      command: "bun run capture:home",
      durationMs: 4200,
      costEstimate: { usd: 0.0125, note: "ephemeral" },
      notChecked: ["Offline mode not checked", "High-contrast mode skipped"],
      pairs: [
        {
          name: "01-home.png",
          baseUrl: "https://example.test/base/01-home.png",
          headUrl: "https://example.test/head/01-home.png",
        },
        {
          name: "02-scroll.mp4",
          baseUrl: "https://example.test/base/02-scroll.mp4",
          headUrl: "https://example.test/head/02-scroll.mp4",
        },
      ],
    });

    const md = formatEvidenceManifestMarkdown(manifest, { title: "Visual Evidence" });
    expect(md).toContain("### Visual Evidence");
    expect(md).toContain("| Capture | Commit | Device / Viewport | Command | Duration | Cost | Artifacts |");
    expect(md).toContain(
      "| `home-screen` | `0123456` | Pixel 7 (412x915 @2x) | `bun run capture:home` | 4.2s | $0.0125 · ephemeral | 2 paired |",
    );
    expect(md).toContain("#### home-screen");
    expect(md).toContain("| File | Base (`origin/main`) | Head (`HEAD`) |");
    expect(md).toContain('<img src="https://example.test/base/01-home.png" width="260">');
    expect(md).toContain('<img src="https://example.test/head/01-home.png" width="260">');
    expect(md).toContain("**02-scroll.mp4 (head)**");
    expect(md).toContain("#### Not checked");
    expect(md).toContain("- Offline mode not checked");
    expect(md).toContain("- High-contrast mode skipped");
    // Single-capture notes must not be duplicated between manifest.notChecked and capture.notChecked.
    expect(md.match(/- Offline mode not checked/g)).toHaveLength(1);
  });

  test("omits optional columns and Not checked section when absent, and supports standalone artifacts and multi-capture notes", () => {
    const minimal = createEvidenceManifest({
      commitSha: "abc1234",
      createdAt: "2026-12-30T00:00:00.000Z",
      captureName: "minimal",
      command: "echo hi | cat",
      durationMs: 450,
      artifacts: [{ name: "a`b.png", url: "https://example.test/ab.png" }],
    });

    const minimalMd = formatEvidenceManifestMarkdown(minimal);
    expect(minimalMd).toContain("| Capture | Commit | Command | Duration | Artifacts |");
    expect(minimalMd).not.toContain("Device / Viewport");
    expect(minimalMd).not.toContain("| Cost |");
    expect(minimalMd).not.toContain("#### Not checked");
    expect(minimalMd).toContain("| `minimal` | `abc1234` | `echo hi \\| cat` | 450ms | 1 artifact |");
    expect(minimalMd).toContain("| Artifact | Preview |");
    expect(minimalMd).toContain("| ``a`b.png`` | <img src=\"https://example.test/ab.png\" width=\"260\"> |");

    const summaryOnly = formatEvidenceManifestMarkdown(minimal, { includeArtifacts: false });
    expect(summaryOnly).not.toContain("| Artifact | Preview |");

    const multi = createEvidenceManifest({
      commitSha: "abc1234",
      createdAt: "2026-12-30T00:00:00.000Z",
      notChecked: ["Shared note"],
      captures: [
        {
          captureName: "cap-a",
          command: "cmd-a",
          durationMs: 1000,
          costEstimate: { usd: 0.05 },
          notChecked: ["Shared note", "Only A skipped"],
          artifacts: [{ name: "a.png", path: "tmp/a.png", role: "head" }],
        },
        {
          captureName: "cap-b",
          command: "cmd-b",
          durationMs: 65000,
          costEstimate: { usd: 1.25 },
          notChecked: ["Only B\nskipped"],
          artifacts: [],
        },
      ],
    });
    const multiMd = formatEvidenceManifestMarkdown(multi);
    expect(multiMd).toContain("Total duration: 1m 6s · Estimated cost: $1.30");
    expect(multiMd).toContain("| Artifact | Role | Preview |");
    expect(multiMd).toContain("| `a.png` | head | `tmp/a.png` |");
    expect(multiMd).toContain("- Shared note");
    expect(multiMd).toContain("- `cap-a`: Only A skipped");
    expect(multiMd).toContain("- `cap-b`: Only B skipped");
    expect(multiMd.match(/Shared note/g)).toHaveLength(1);
  });

  test("runEvidence populates manifest, writes manifestOut JSON, renders notChecked in PR markdown, and secret-scans markdown", async () => {
    await withTempDir(async (dir) => {
      const sinkDir = join(dir, "published");
      const comments: Array<{ id: number; body: string }> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/issues/42/comments")) {
          return new Response(JSON.stringify(comments), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/issues/42/comments")) {
          const parsed = JSON.parse(String(init?.body)) as { body: string };
          comments.push({ id: 1, body: parsed.body });
          return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/42#issuecomment-1" }), {
            status: 201,
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const config = defineConfig({
        sinks: { default: localSink({ dir: sinkDir }) },
        evidence: {
          baseRef: "main",
          captures: [
            {
              name: "layout-check",
              run: "echo capture-layout",
              device: "Desktop Chrome",
              viewport: { width: 1280, height: 720 },
            },
          ],
        },
      });

      const result = await runEvidence(config, makeCtx(dir), {
        pr: 42,
        costEstimate: { usd: 0.005, note: "local" },
        notChecked: ["Mobile breakpoint not captured"],
        manifestOut: "artifacts/evidence-manifest.json",
        github: { repo: "o/r", token: "tok", fetch: mockFetch },
        commandRunner: ({ outDir, refRole }) => {
          writeFileSync(join(outDir, "page.png"), `png-${refRole}`);
        },
        onProgress: () => {},
      });

      expect(result.manifest.schemaVersion).toBe(1);
      expect(result.manifest.captureName).toBe("layout-check");
      expect(result.manifest.device).toBe("Desktop Chrome");
      expect(result.manifest.viewport).toEqual({ width: 1280, height: 720 });
      expect(result.manifest.command).toBe("echo capture-layout");
      expect(result.manifest.durationMs).toBeGreaterThanOrEqual(0);
      expect(result.manifest.costEstimate).toEqual({ usd: 0.005, note: "local" });
      expect(result.manifest.notChecked).toEqual(["Mobile breakpoint not captured"]);
      expect(result.manifest.artifacts).toHaveLength(2);
      expect(result.manifestPath).toBe(join(dir, "artifacts", "evidence-manifest.json"));

      const persisted = parseEvidenceManifest(readFileSync(result.manifestPath!, "utf8"));
      expect(persisted).toEqual(result.manifest);

      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("| Capture | Commit | Device / Viewport | Command | Duration | Cost | Artifacts |");
      expect(comments[0]!.body).toContain("Desktop Chrome (1280x720)");
      expect(comments[0]!.body).toContain("#### Not checked");
      expect(comments[0]!.body).toContain("- Mobile breakpoint not captured");
      expect(comments[0]!.body).toContain("<!-- agenthaul:evidence -->");

      // Secret scanning blocks posting PR comments that contain credential-shaped strings in notChecked.
      const fakeGithubToken = ["ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"].join("");
      await expect(
        runEvidence(config, makeCtx(dir), {
          pr: 42,
          notChecked: [`leaked ${fakeGithubToken}`],
          github: { repo: "o/r", token: "tok", fetch: mockFetch },
          commandRunner: ({ outDir, refRole }) => {
            writeFileSync(join(outDir, "page.png"), `png-${refRole}`);
          },
          onProgress: () => {},
        }),
      ).rejects.toThrow(/secret/i);

      // Secret scanning also runs before writing GITHUB_STEP_SUMMARY when pr is unset.
      const summaryPath = join(dir, "step-summary.md");
      const prevSummary = process.env.GITHUB_STEP_SUMMARY;
      process.env.GITHUB_STEP_SUMMARY = summaryPath;
      try {
        await expect(
          runEvidence(config, makeCtx(dir), {
            notChecked: [`leaked ${fakeGithubToken}`],
            commandRunner: ({ outDir, refRole }) => {
              writeFileSync(join(outDir, "page.png"), `png-${refRole}`);
            },
            onProgress: () => {},
          }),
        ).rejects.toThrow(/secret/i);
        expect(() => readFileSync(summaryPath, "utf8")).toThrow();
      } finally {
        if (prevSummary === undefined) {
          delete process.env.GITHUB_STEP_SUMMARY;
        } else {
          process.env.GITHUB_STEP_SUMMARY = prevSummary;
        }
      }
    });
  });
});
