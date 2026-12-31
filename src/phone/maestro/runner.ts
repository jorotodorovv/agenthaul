import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { phoneProgress, startStage, timed } from "../timing/stages.js";
import { asUser } from "../defaults.js";
import { runLocal, quote, type Machine, type Ctx } from "../host.js";
import type { PhoneConfig } from "../config.js";
import type { PhoneMaestroOptions } from "../types.js";

interface MaestroTarget {
  machine: Machine;
  ctx: Ctx;
  config: Pick<PhoneConfig, "maestro">;
  user: string;
  appId: string;
  environment: string;
  beforeRun(): Promise<unknown>;
}

export async function runMaestro(
  phone: MaestroTarget,
  target: string | undefined,
  artifacts?: string,
  options?: PhoneMaestroOptions,
): Promise<{ code: number | null; files: string[] }> {
  const command = await timed("Maestro setup", async () => {
    const m = phone.config.maestro ?? {};
    const root = resolve(phone.ctx.root, m.dir ?? ".maestro");
    const local = resolve(phone.ctx.root, target ?? m.dir ?? ".maestro");
    const flows = packFlows(local, root);
    await phone.beforeRun();
    await phone.machine.write("/tmp/agenthaul-flows.tgz", flows.tar);
    const env: Record<string, string> = { APP_ID: m.appId ?? phone.appId };
    Object.assign(env, await m.env?.({ ...phone.ctx, flows: flows.text }));
    const vars = Object.entries(env)
      .filter(([, v]) => v !== "")
      .map(([k, v]) => `-e ${quote(`${k}=${v}`)}`)
      .join(" ");
    const version = m.version ?? "2.13.0";
    const script = `set -e
${phone.environment}
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
export PATH="$HOME/.maestro/bin:$PATH"
if [ ! -x "$HOME/.maestro/bin/maestro" ]; then curl -fsSL https://get.maestro.mobile.dev | MAESTRO_VERSION=${quote(version)} bash >&2; fi
rm -rf /tmp/agenthaul-flows /tmp/agenthaul-maestro-out && mkdir -p /tmp/agenthaul-flows /tmp/agenthaul-maestro-out
tar -xzf /tmp/agenthaul-flows.tgz -C /tmp/agenthaul-flows
cd /tmp/agenthaul-maestro-out
maestro test --test-output-dir /tmp/agenthaul-maestro-out ${vars} /tmp/agenthaul-flows/${quote(flows.entry)}`;
    await phone.machine.must("chmod 0644 /tmp/agenthaul-flows.tgz");
    return asUser(phone.user, script);
  });
  let end = startStage("Maestro startup");
  let running = false;
  const r = await phone.machine.job(command, {
    name: "maestro",
    timeoutMs: 20 * 60_000,
    onLine: (line) => {
      const cleaned = stripVTControlCharacters(line).trim();
      // Maestro 2.13 emits " > Flow <name>" just before command output.
      if (!running && /^(?:>\s*)?Flow[ :]/.test(cleaned)) {
        end();
        running = true;
        end = startStage("Maestro flow");
      }
      if (cleaned) {
        options?.onLine?.(cleaned);
        if (/^(?:>\s*)?Flow[ :]|(?:COMPLETED|FAILED|SKIPPED|PASSED)\b/.test(cleaned)) {
          const msg = `Maestro: ${cleaned.slice(0, 160)}`;
          options?.onProgress?.(msg);
          phoneProgress(msg);
        }
      }
      process.stderr.write(`${line}\n`);
    },
  }).catch((error: unknown) => {
    end({ failed: true });
    throw error;
  });
  end({ failed: r.code !== 0, ...(!running ? { reason: "no flow marker" as const } : {}) });
  const files: string[] = [];
  if (artifacts) {
    await timed("download", async () => {
      const out = resolve(artifacts);
      mkdirSync(out, { recursive: true });
      const tar = await phone.machine.sh(
        "tar -czf /tmp/agenthaul-maestro-out.tgz --exclude='*/device-logcat.txt' --exclude='device-logcat.txt' -C /tmp/agenthaul-maestro-out .",
      );
      if (tar.ok) {
        const bytes = await phone.machine.read("/tmp/agenthaul-maestro-out.tgz");
        const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
        if (x.code !== 0) throw new Error(`Could not unpack Maestro artifacts: ${x.stderr}`);
        files.push(...walk(out).filter((f) => f.endsWith(".png")));
      }
      return tar;
    }, (tar) => ({ failed: !tar.ok }));
  }
  return { code: r.code, files };
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  }).sort();
}

/**
 * Pack flows for the phone. Inside the flows root the whole root goes, so nested suites keep
 * `../subflows`; elsewhere a directory goes as is, and a single file takes a sibling `subflows/`.
 */
export function packFlows(target: string, root: string): { tar: Buffer; entry: string; text: string } {
  let base: string;
  let entries: string[];
  let entry: string;
  const inside = target === root || target.startsWith(root + sep);
  if (inside) {
    base = root;
    entries = ["."];
    entry = relative(root, target) || ".";
  } else if (statSync(target).isDirectory()) {
    base = target;
    entries = ["."];
    entry = ".";
  } else {
    base = dirname(target);
    entry = relative(base, target);
    entries = [entry];
    try {
      if (statSync(join(base, "subflows")).isDirectory()) entries.push("subflows");
    } catch {
      // No subflows next to the flow.
    }
  }
  const r = runLocal("tar", ["-czf", "-", "-C", base, ...entries]);
  if (r.code !== 0) throw new Error(`Could not pack Maestro flows: ${r.stderr}`);
  // The flows Maestro runs: a directory's top-level YAML files (nested suites run only when named).
  const files = statSync(target).isDirectory()
    ? readdirSync(target).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(target, f)).filter((f) => statSync(f).isFile())
    : [target];
  const text = files.map((f) => readFileSync(isAbsolute(f) ? f : join(base, f), "utf8")).join("\n");
  return { tar: r.stdout, entry, text };
}
