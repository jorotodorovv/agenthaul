// Dogfood config for agenthaul itself (non-mobile checks on a persistent Instabox machine).
// Keys come from env or .env.local (this checkout, then the main checkout).
import { defineConfig, fromEnv } from "./dist/index.js";
import { instabox } from "./dist/providers/instabox.js";

export default defineConfig({
  check: {
    machine: {
      provider: instabox({ apiKey: fromEnv("INSTABOX_API_KEY") }),
      persistent: { name: fromEnv("INSTABOX_MACHINE") ?? "agenthaul" },
    },
    setup: "bun install --frozen-lockfile",
    steps: {
      typecheck: "bun run typecheck",
      lint: "bun run lint",
      knip: "bun run knip",
      test: "bun test test/",
      build: "bun run build",
      publint: "bun run publint",
    },
    env: { DO_NOT_TRACK: "1" },
    timeoutMinutes: Number(process.env.VM_CHECK_MINUTES ?? 30),
  },
});
