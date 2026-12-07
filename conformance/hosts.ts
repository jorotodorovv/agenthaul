import { existsSync, readFileSync } from "node:fs";
import type { SshHost } from "../src/providers/ssh.js";

const file = new URL("./.hosts.json", import.meta.url);

/** Hosts from `conformance/hosts.sh up`; empty when they are not running (the suites then skip). */
export const hosts: SshHost[] = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SshHost[]) : [];
