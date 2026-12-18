import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { discoverConfig } from "../config.js";
import { log } from "../core/log.js";
import { repoRoot } from "../core/proc.js";
import type { JsonRpcNotification, JsonRpcResponse } from "./server.js";

function trustFile(root: string): string {
  return join(homedir(), ".agenthaul", "trusted", createHash("sha256").update(root).digest("hex"));
}

/** Trust is local to this user's exact checkout, never read from the repository. */
export function setTrust(trusted: boolean): void {
  const root = realpathSync(repoRoot());
  const file = trustFile(root);
  if (trusted) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, root, { mode: 0o600 });
  } else {
    rmSync(file, { force: true });
  }
  log(`${trusted ? "Trusted" : "Removed trust for"} ${root}. Reconnect Agenthaul MCP to apply.`);
}

function trustedConfig(cwd: string) {
  try {
    const root = realpathSync(repoRoot(cwd));
    if (readFileSync(trustFile(root), "utf8") !== root) return;
    const file = discoverConfig(root);
    if (!file) return;
    const path = relative(root, realpathSync(file));
    if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return;
    return { root, file };
  } catch {
    // Missing checkout, missing trust grant, or an inaccessible path.
    return undefined;
  }
}

type Id = JsonRpcResponse["id"];
type Send = (message: JsonRpcNotification | JsonRpcResponse) => void;
const Roots = z.object({ roots: z.array(z.object({ uri: z.string() })).length(1) });
const noProject = (id: Id, method: string): JsonRpcResponse => method === "tools/list"
  ? { jsonrpc: "2.0", id, result: { tools: [] } }
  : { jsonrpc: "2.0", id, error: { code: -32602, message: "No single trusted Agenthaul project. Run agenthaul mcp trust in the checkout and reconnect." } };

/** A separate process keeps cwd, module caches, secrets, jobs and phone sessions scoped to one checkout. */
function startProject(root: string, file: string, send: Send) {
  const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../cli.ts" : "../cli.js", import.meta.url));
  const child = spawn(process.execPath, [cli, "--config", file, "mcp"], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Set<Id>();
  let closing = false;
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    try {
      const message = JSON.parse(line) as JsonRpcResponse | JsonRpcNotification;
      if (closing) return;
      if ("id" in message) pending.delete(message.id);
      send(message);
    } catch {
      log("Ignoring invalid MCP output from project.");
    }
  });
  const closed = new Promise<void>((done) => {
    child.once("close", () => {
      closing = true;
      for (const id of pending) send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Agenthaul project session ended." } });
      pending.clear();
      done();
    });
  });
  child.on("error", () => log("Could not start Agenthaul project session."));
  child.stdin.on("error", () => child.kill());
  return {
    file,
    forward(line: string, id: Id | undefined, cancel?: string | number) {
      if (closing || !child.stdin.writable) return false;
      if (id !== undefined) pending.add(id);
      if (cancel !== undefined) pending.delete(cancel);
      child.stdin.write(line + "\n");
      return true;
    },
    close(abort: boolean) {
      if (abort && !closing) {
        closing = true;
        child.kill("SIGTERM");
      } else {
        child.stdin.end();
      }
      return closed;
    },
  };
}

/** Global stdio mode. Only a client without roots support may fall back to cwd. */
export class Workspace {
  readonly #send: Send;
  #project: ReturnType<typeof startProject> | undefined;
  #request: { id: string; finish: () => void } | undefined;
  #ready = Promise.resolve();
  #generation = 0;
  #stopping = Promise.resolve();
  #roots = false;

  constructor(send: Send) {
    this.#send = send;
  }

  initialize(roots: boolean): void {
    this.#roots = roots;
    if (roots) this.refresh();
    else this.#select(process.cwd());
  }

  refresh(): void {
    if (!this.#roots) return;
    this.#request?.finish();
    const id = `agenthaul-roots-${++this.#generation}`;
    this.#ready = new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.receive({ id }), 5000);
      this.#request = { id, finish: () => { clearTimeout(timer); resolve(); } };
    });
    this.#send({ jsonrpc: "2.0", id, method: "roots/list" });
  }

  receive(message: { id?: unknown; result?: unknown }): boolean {
    if (typeof message.id !== "string" || !message.id.startsWith("agenthaul-roots-")) return false;
    const request = this.#request;
    if (!request || request.id !== message.id) return true;
    this.#request = undefined;
    const uri = Roots.safeParse(message.result).data?.roots[0]?.uri;
    let cwd: string | undefined;
    try {
      if (uri) cwd = fileURLToPath(uri);
    } catch { /* Non-local workspace. */ }
    this.#select(cwd);
    request.finish();
    return true;
  }

  #select(cwd?: string): void {
    const selected = cwd ? trustedConfig(cwd) : undefined;
    if (selected?.file === this.#project?.file) return;
    const previous = this.#project;
    this.#project = undefined;
    const generation = this.#generation;
    if (previous) this.#stopping = previous.close(true);
    this.#ready = this.#stopping.then(() => {
      if (generation !== this.#generation) return;
      if (selected) this.#project = startProject(selected.root, selected.file, this.#send);
      if (generation > 1) this.#send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    });
  }

  async forward(line: string, method: string, id: Id | undefined, cancel?: string | number): Promise<JsonRpcResponse | undefined> {
    const generation = this.#generation;
    if (method === "notifications/cancelled" && this.#request) {
      this.#project?.forward(line, id, cancel);
      return;
    }
    if (method === "tools/call" && this.#request) {
      return id === undefined ? undefined : noProject(id, method);
    }
    // Keep requests in wire order, including a cancellation in the same chunk as its call.
    // The roots response may replace the discovery promise while the previous worker shuts down.
    let ready: Promise<void>;
    do {
      ready = this.#ready;
      await ready;
    } while (ready !== this.#ready);
    if ((method === "tools/list" || generation === this.#generation) && this.#project?.forward(line, id, cancel)) return;
    return id === undefined ? undefined : noProject(id, method);
  }

  async close(abort: boolean): Promise<void> {
    this.#generation++;
    this.#request?.finish();
    this.#request = undefined;
    await this.#stopping;
    await this.#project?.close(abort);
  }
}
