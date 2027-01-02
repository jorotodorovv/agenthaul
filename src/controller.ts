import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

const template = new URL("../assets/cloudflare-workspace/", import.meta.url);

function scaffold(destination: string) {
  const dir = resolve(destination);
  // Never copy a developer's .dev.vars, local Durable Object state or dependencies.
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir);
  mkdirSync(join(dir, "src", "providers"), { recursive: true });
  for (const file of ["README.md", "wrangler.jsonc", "tsconfig.json", "package.json",
    "smoke.ts", "src/index.ts", "src/policy.ts", "src/providers/instabox.ts"]) {
    copyFileSync(new URL(file, template), join(dir, file));
  }
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n.wrangler/\n.dev.vars*\n.env*\n");
  return { dir };
}

const usage = "Usage: agenthaul controller init [dir] | <status|up|hold|cancel> <name> | schedule <name> <ISO-time> | report <name> <busy|idle|unknown>";

export async function controllerCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<unknown> {
  const [action, name, value] = args;
  if (action === "init" && args.length <= 2) return scaffold(name ?? "workspace-controller");
  if (!action || !["status", "up", "hold", "cancel", "schedule", "report"].includes(action)
    || !name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)
    || args.length !== (action === "schedule" || action === "report" ? 3 : 2)) throw new Error(usage);

  let body: string | undefined;
  if (action === "schedule") {
    const at = z.iso.datetime({ offset: true }).safeParse(value);
    if (!at.success) throw new Error("Specify an ISO timestamp with an explicit time zone.");
    body = JSON.stringify({ at: Date.parse(at.data) });
  }
  if (action === "report") {
    if (!value || !["busy", "idle", "unknown"].includes(value)) throw new Error(usage);
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    body = JSON.stringify({ bootId, activity: value });
  }

  // Never pair a shell credential with an endpoint discovered in an untrusted checkout.
  const url = URL.parse(env.AGENTHAUL_CONTROLLER_URL ?? "");
  if (!url || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Set AGENTHAUL_CONTROLLER_URL to an HTTPS origin (HTTP allowed on loopback).");
  }
  const key = action === "report" ? "AGENTHAUL_REPORT_TOKEN" : "AGENTHAUL_CONTROLLER_TOKEN";
  const token = env[key];
  if (!token || token.length < 32) throw new Error(`Set ${key} to a token of at least 32 characters.`);
  url.pathname = `/v1/workspaces/${name}/${action}`;
  const response = await send(url, {
    method: action === "status" ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(action !== "report" && action !== "status" && { "Idempotency-Key": randomUUID() }),
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const hint = response.status === 409 ? " Check status for a hold or pending wake and verify the schedule time." : "";
    throw new Error(`Controller returned HTTP ${response.status}.${hint}`);
  }
  return response.json();
}
