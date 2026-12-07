import { describe } from "vitest";
import { ssh } from "../src/providers/ssh.js";
import { hosts } from "./hosts.js";
import { providerSuite } from "./suite.js";

// The provider suite against local Docker sshd hosts (conformance/hosts.sh up).
describe.skipIf(hosts.length === 0)("ssh", () => {
  providerSuite("ssh provider, claimed host", () => ssh({ hosts, hostKeyChecking: "no" }), { destroyRemoves: false });
});
