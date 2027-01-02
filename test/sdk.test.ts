import { expect, test } from "bun:test";
import { z } from "zod";
import { makeCtx, runCustomTool, validateConfig } from "../src/config.js";
import { normalizeMachineSpecs } from "../src/core/routing.js";
import { resolveSdk } from "../src/resolve-sdk.js";
import * as sdk from "../src/shared/sdk/index.js";
import { listTools } from "./helpers.js";
import { createMcpServer } from "../src/mcp/server.js";

test("SDK configs resolve built-ins and preserve callbacks and tool schemas", async () => {
  const definition = sdk.defineConfig({
    workspace: { machine: { provider: sdk.instabox(), persistent: { name: "dev" } } },
    check: { machine: { provider: sdk.instabox(), persistent: { name: "checks" } }, steps: { test: "bun test" } },
    run: { machine: { provider: sdk.ssh({ hosts: [{ host: "example.org" }] }) } },
    phone: {
      machine: { provider: sdk.freestyle() },
      expoGo: { sdk: ({ root }) => root },
      logcatFilter: "*:W",
      matrix: { locales: ["en-US", "bg-BG"], flows: ["smoke"], capture: async () => [] },
    },
    ios: { runner: sdk.githubActions(), runners: { mac: sdk.codemagic() } },
    sinks: {
      default: sdk.githubBranchSink(),
      artifacts: sdk.githubPrArtifactSink({ name: "Visual Evidence" }),
      files: sdk.localSink({ dir: "output" }),
    },
    publish: {
      allowOutsidePaths: ["../shared"],
      secretScan: { gitleaks: "never" },
    },
    evidence: {
      captures: [
        { name: "home", run: "bun run capture", viewport: { width: 1280, height: 720 }, device: "Desktop" },
      ],
      baseRef: "origin/main",
      sink: "artifacts",
    },
    tools: {
      echo: sdk.defineTool({
        description: "Echo a project value",
        input: z.object({ message: z.string() }),
        run: ({ message }, ctx) => [message.toUpperCase(), ctx.root, typeof ctx.phone.attach],
      }),
    },
  });
  const config = validateConfig(await resolveSdk(definition));
  expect(config.workspace?.machine.provider.suspend).toBeFunction();
  expect(normalizeMachineSpecs(config.check!.machine)[0]!.provider.name).toBe("instabox");
  expect(normalizeMachineSpecs(config.run!.machine)[0]!.provider.name).toBe("ssh");
  expect(config.phone?.machine.provider.name).toBe("freestyle");
  const ctx = makeCtx("/repo");
  expect(config.phone?.expoGo?.sdk(ctx)).toBe(ctx.root);
  expect(config.phone?.logcatFilter).toBe("*:W");
  expect(config.phone?.matrix).toEqual(definition.config.phone?.matrix);
  expect(config.ios?.runners?.mac?.name).toBe("codemagic");
  expect(config.sinks?.default?.put).toBeFunction();
  expect(config.sinks?.artifacts?.name).toBe("github-pr-artifact");
  expect(config.sinks?.artifacts?.publishPr).toBeFunction();
  expect(config.publish).toEqual({ allowOutsidePaths: ["../shared"], secretScan: { gitleaks: "never" } });
  expect(config.evidence).toEqual(definition.config.evidence);
  const tool = config.tools!.echo!;
  expect(await runCustomTool(tool, { message: "hi" }, ctx)).toEqual(["HI", "/repo", "function"]);
  await expect(runCustomTool(tool, {}, ctx)).rejects.toThrow("message");
  const tools = await listTools(createMcpServer(config, ctx));
  expect(tools.find(t => t.name === "agenthaul_tool_echo")?.inputSchema.properties).toHaveProperty("message");
});

test("old configs pass through and unsupported SDK formats fail before use", async () => {
  const legacy = { usage: {} };
  expect(await resolveSdk(legacy)).toBe(legacy);
  await expect(resolveSdk({ agenthaulSdk: 2, config: {} })).rejects.toThrow("Update the agenthaul runtime");
  const config = validateConfig(await resolveSdk(sdk.defineConfig({
    tools: { connect: sdk.defineTool({ description: "Connect", run: (_, ctx) => ctx.phone.attach("id") }) },
  })));
  await expect(runCustomTool(config.tools!.connect!, {}, makeCtx("."))).rejects.toThrow("Configure a phone");
});
