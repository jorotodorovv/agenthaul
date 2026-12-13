import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["*.test.ts"],
    fileParallelism: false,
    env: {
      AGENTHAUL_USAGE_LEDGER: join(tmpdir(), `agenthaul-conformance-usage-${process.pid}.jsonl`),
    },
  },
});
