import { describe } from "vitest";
import { boat } from "../src/providers/boat.js";
import { codespaces } from "../src/providers/codespaces.js";
import { freestyle } from "../src/providers/freestyle.js";
import { instabox } from "../src/providers/instabox.js";
import { modal } from "../src/providers/modal.js";
import { providerSuite } from "./suite.js";

// The provider suite on the real clouds. Opt in with AGENTHAUL_LIVE=1 and the API keys / vars:
// creates short-lived Freestyle/Modal machines (deleted at the end, 20-minute hard lifetime),
// only uses (never deletes) the Instabox machine named by INSTABOX_MACHINE, and optionally runs
// against GitHub Codespaces (ephemeral with CODESPACES_REPO, or persistent with CODESPACES_NAME).
const live = process.env.AGENTHAUL_LIVE === "1";

describe.skipIf(!live || !process.env.FREESTYLE_API_KEY)("freestyle live", () => {
  providerSuite("freestyle provider", () => freestyle());
});

describe.skipIf(!live || !process.env.INSTABOX_API_KEY || !process.env.INSTABOX_MACHINE)("instabox live", () => {
  providerSuite("instabox provider, persistent machine", () => instabox(), {
    persistent: { ...(process.env.INSTABOX_MACHINE ? { name: process.env.INSTABOX_MACHINE } : {}) },
  });
});

describe.skipIf(!live || !process.env.MODAL_TOKEN_ID || !process.env.MODAL_TOKEN_SECRET)("modal live", () => {
  // Terminated Modal sandboxes drop out of list() immediately, while fromId().poll() reports
  // their exit code ("stopped") rather than not_found.
  providerSuite("modal provider", () => modal({ idleTimeoutMinutes: 10 }), { destroyRemoves: false });
});

describe.skipIf(!live || !process.env.CODESPACES_REPO || Boolean(process.env.CODESPACES_NAME))("codespaces live", () => {
  providerSuite("codespaces provider", () => codespaces({ repo: process.env.CODESPACES_REPO }));
});

describe.skipIf(!live || !process.env.CODESPACES_NAME)("codespaces live, persistent", () => {
  providerSuite("codespaces provider, persistent codespace", () => codespaces({ repo: process.env.CODESPACES_REPO }), {
    persistent: { ...(process.env.CODESPACES_NAME ? { name: process.env.CODESPACES_NAME } : {}) },
  });
});

describe.skipIf(!live || !process.env.BOAT_API_KEY)("boat live", () => {
  providerSuite("boat provider", () => boat());
});
