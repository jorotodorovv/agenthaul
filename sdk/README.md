# @agenthaul/sdk

Keep typed project configuration in your repository and upgrade the Agenthaul CLI and MCP server independently.

```sh
npm install -g agenthaul
npm install -D @agenthaul/sdk zod@4
```

In `agenthaul.config.ts` at the repository root:

```ts
import { defineConfig, defineTool, fromEnv, instabox } from "@agenthaul/sdk";
import { z } from "zod";

export default defineConfig({
  check: {
    machine: { provider: instabox({ apiKey: fromEnv("INSTABOX_API_KEY") }) },
    steps: { test: "bun test" },
  },
  tools: {
    greet: defineTool({
      description: "Greet a teammate",
      input: z.object({ name: z.string() }),
      run: ({ name }, ctx) => ({ greeting: `Hello ${name}`, root: ctx.root }),
    }),
  },
});
```

Run `agenthaul check test` or `agenthaul tool greet --json '{"name":"Sam"}'`.
Use Node 22.18+ with type stripping or Bun for TypeScript configs. Use explicit extensions for relative imports under Node.

Import built-in factories from this package, including `freestyle`, `modal`, `codespaces`, `ssh`, `githubActions`, `codemagic`, `localSink`, `githubBranchSink`, `githubPrArtifactSink` and `s3Sink`. They describe the configuration. The runtime supplies the implementations. Custom tools can call `await ctx.phone.attach(id)` and should close the connection with `await phone.machine.close()` in a `finally` block.

`PhoneConfig` supports `quickBootTimeoutSeconds` (default `60`), `quickBootMinThroughputMBps` (pre-launch cold-storage gating threshold in MB/s, default `64`, or `false` to disable), `image.ramMb` (guest Android RAM in MiB, default `2048`), `image.validate` (fresh-VM snapshot validation before promotion, default `true`), `image.recovery` (automatic quarantine and bounded recovery rebuild limits), and `reuse` (bounded lifetime, idle timeout, max reuse count, and extra `clearPackages` for opt-in phone reuse via `--reuse-phone` / `reusePhone`).

Use `phone.matrix` with `agenthaul phone shard --matrix` on Agenthaul 0.4.10 or later. This example runs the first flow on four profiles. Set `full: true` to run every flow on every profile.

```ts
import type { PhoneConfig } from "@agenthaul/sdk";

const matrix = {
  screens: [
    { width: 720, height: 1280, density: 320 },
    { width: 1080, height: 2160, density: 420 },
  ],
  locales: ["en-US", "bg-BG"],
  fontScales: [1.15],
} satisfies PhoneConfig["matrix"];
```

The SDK exports `DeviceProfile` for custom capture callbacks. It also types `phone.logcatFilter`, top-level `env`, `forwardEnv` and `publish`, and machine lists for `check` and `run`.

The SDK emits config format 1. Upgrade the global runtime if it reports an unsupported format. Repositories using custom provider implementations or the programmatic runtime API can continue installing `agenthaul` locally.
