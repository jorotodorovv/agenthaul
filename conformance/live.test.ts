import { describe } from "vitest";
import { freestyle } from "../src/providers/freestyle.js";
import { instabox } from "../src/providers/instabox.js";
import { providerSuite } from "./suite.js";

// The provider suite on the real clouds. Opt in with AGENTHAUL_LIVE=1 and the API keys; it
// creates one short-lived Freestyle VM (deleted at the end, 20-minute hard lifetime) and only
// uses (never deletes) the Instabox machine named by INSTABOX_MACHINE.
const live = process.env.AGENTHAUL_LIVE === "1";

describe.skipIf(!live || !process.env.FREESTYLE_API_KEY)("freestyle live", () => {
  providerSuite("freestyle provider", () => freestyle());
});

describe.skipIf(!live || !process.env.INSTABOX_API_KEY || !process.env.INSTABOX_MACHINE)("instabox live", () => {
  providerSuite("instabox provider, persistent machine", () => instabox(), { persistent: { name: process.env.INSTABOX_MACHINE } });
});
