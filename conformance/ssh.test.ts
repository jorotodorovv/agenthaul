import { describe } from "vitest";
import { runConformance } from "agenthaul-providers/testing";
import { ssh } from "../src/providers/ssh.js";
import { hosts } from "./hosts.js";

// provider-layer's provider-independent suite, against the SSH driver.
describe.skipIf(hosts.length === 0)("ssh driver", () => {
  runConformance(() => ssh({ hosts, hostKeyChecking: "no" }), {
    live: true,
    timeoutMs: 120_000,
    unsupported: {
      previews: "static SSH hosts expose no preview URLs",
      httpProbe: "no preview URLs",
    },
  });
});
