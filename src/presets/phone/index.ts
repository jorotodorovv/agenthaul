import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { Ctx, PhoneConfig } from "../../config.js";
import { raceAbort, raceResource, throwIfAborted } from "../../core/abort.js";
import { errorMessage } from "../../core/json.js";
import { acquire, attach, isPersistent, type Machine } from "../../core/machine.js";
import { runLocal } from "../../core/proc.js";
import { join as joinArgv, quote } from "../../core/shell.js";
import { log, sleep } from "../../core/log.js";
import { anrButton, findNode, formatNodes, parseUiDump, splitAt, type UiNode } from "./ui.js";
import { bootOutcome, waitScript } from "./boot.js";
import { startStage, timed } from "./timing.js";
import { ensureImage } from "./image.js";

const EXPO_GO = "host.exp.exponent";

export const PhoneActStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("open"),
    url: z.string().min(1),
    browser: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("tap"),
    label: z.string().min(1),
    nth: z.number().int().positive().optional(),
    retries: z.number().int().positive().optional(),
    delayMs: z.number().int().positive().optional(),
  }),
  z.object({
    action: z.literal("type"),
    text: z.string(),
  }),
  z.object({
    action: z.literal("typeEnv"),
    name: z.string().min(1),
  }),
  z.object({
    action: z.literal("wait"),
    ms: z.number().int().min(0).max(300_000),
  }),
  z.object({
    action: z.literal("adb"),
    args: z.array(z.string()).min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.object({
    action: z.literal("ui"),
  }),
  z.object({
    action: z.literal("shot"),
    path: z.string().min(1).optional(),
    caption: z.string().optional(),
  }),
]);

export type PhoneActStep =
  | { action: "open"; url: string; browser?: boolean | undefined }
  | { action: "tap"; label: string; nth?: number | undefined; retries?: number | undefined; delayMs?: number | undefined }
  | { action: "type"; text: string }
  | { action: "typeEnv"; name: string }
  | { action: "wait"; ms: number }
  | { action: "adb"; args: string[]; timeoutMs?: number | undefined }
  | { action: "ui" }
  | { action: "shot"; path?: string | undefined; caption?: string | undefined };

export interface PhoneShot {
  path: string;
  bytes: Uint8Array;
  caption?: string;
}

export interface PhoneActOptions {
  /** Directory used for relative or unnamed screenshot paths. Defaults to a temp directory when unnamed. */
  outDir?: string;
}

export interface PhoneActResult {
  ok: boolean;
  completed: number;
  ui?: string;
  shots: PhoneShot[];
  error?: string;
}

export interface PhoneUpOptions {
  /** Skip `config.prepare` even if configured. Default false. */
  skipPrepare?: boolean;
  /** Optional key-value arguments passed to `config.prepare(phone, { ...ctx, args })`. */
  args?: Record<string, string>;
  /** Abort startup early and destroy any acquired VM. */
  signal?: AbortSignal;
  /** Called as soon as an ephemeral machine is acquired (including any image-builder VM), so callers can clean it up on shutdown. */
  onMachine?: (machine: Machine) => void;
}

export function phoneDefaults(config: PhoneConfig) {
  return {
    avd: config.avd ?? "agenthaul_pixel",
    sdk: config.sdkDir ?? "/home/ubuntu/Android/Sdk",
    user: config.user ?? "ubuntu",
    quickBoot: config.quickBoot === false ? (false as const) : (config.quickBoot ?? "ready"),
    quickBootTimeoutSeconds: config.quickBootTimeoutSeconds ?? 90,
    bootTimeoutSeconds: config.bootTimeoutSeconds ?? 300,
  };
}

/**
 * Run a script as the phone's Linux user (the AVD, Maestro and Expo Go cache live in its home),
 * starting in that user's home, since the caller's directory may be unreadable to it.
 */
export function asUser(user: string, script: string): string {
  const inHome = `cd "$HOME" 2>/dev/null || cd /; ${script}`;
  return `if [ "$(id -un)" = ${quote(user)} ]; then bash -c ${quote(inHome)}; else sudo -n -u ${quote(user)} -H bash -c ${quote(inHome)}; fi`;
}

/** A cloud Android phone: an emulator on a KVM-capable machine. */
export class Phone {
  readonly d: ReturnType<typeof phoneDefaults>;

  constructor(
    readonly machine: Machine,
    readonly config: PhoneConfig,
    readonly ctx: Ctx,
  ) {
    this.d = phoneDefaults(config);
  }

  get adb(): string {
    return `${this.d.sdk}/platform-tools/adb`;
  }

  /** Run adb on the phone with an argument vector; returns stdout. */
  async adbRun(args: readonly string[], timeoutMs = 120_000): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; output: string }> {
    const r = await this.machine.sh(`${quote(this.adb)} ${joinArgv(args)}`, { timeoutMs });
    return { ok: r.ok, code: r.code, stdout: r.stdout, stderr: r.stderr, output: r.output };
  }

  /** Collect `adb devices` and emulator log tail for boot failure diagnostics. */
  async #bootDiagnostics(): Promise<string> {
    const script = `a=${quote(this.adb)}
printf '=== adb devices ===\\n'
timeout 10 "$a" devices -l 2>&1 || true
printf '=== emulator log ===\\n'
log_out=""
if command -v journalctl >/dev/null && [ -d /run/systemd/system ]; then
  log_out="$(sudo -n journalctl -u agenthaul-emulator -n 40 --no-pager 2>&1 || journalctl -u agenthaul-emulator -n 40 --no-pager 2>&1 || true)"
fi
if [ -n "$log_out" ]; then
  printf '%s\\n' "$log_out"
elif [ -f /tmp/agenthaul-emulator.log ]; then
  tail -n 40 /tmp/agenthaul-emulator.log 2>&1 || true
else
  printf '(no emulator log found)\\n'
fi`;
    try {
      const r = await this.machine.sh(script, { timeoutMs: 20_000 });
      return r.output.trim();
    } catch (error) {
      return `(could not collect boot diagnostics: ${errorMessage(error)})`;
    }
  }

  /** Dismiss any visible Android ANR ("isn't responding" / "keeps stopping") dialog(s). Returns how many were dismissed. */
  async dismissAnr(options: { attempts?: number; delayMs?: number } = {}): Promise<number> {
    const attempts = options.attempts ?? 3;
    const delayMs = options.delayMs ?? 1_000;
    let dismissed = 0;
    for (let i = 0; i < attempts; i++) {
      let nodes: UiNode[];
      try {
        nodes = await this.nodes();
      } catch {
        break;
      }
      const anr = anrButton(nodes);
      if (!anr) break;
      log(`Dismissing Android ANR dialog ("${anr.label}").`);
      await this.adbRun(["shell", "input", "tap", String(anr.x), String(anr.y)]);
      dismissed += 1;
      if (i + 1 < attempts) await sleep(delayMs);
    }
    return dismissed;
  }

  /** Start the emulator (Quick Boot snapshot first unless `quickBoot: false`) and wait until it is booted and online. */
  async boot(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    const { avd, sdk, user, quickBoot, quickBootTimeoutSeconds, bootTimeoutSeconds } = this.d;
    await raceAbort(
      timed("first exec (KVM)", () => this.machine.must(
        "test -e /dev/kvm || { echo 'No /dev/kvm on this machine: the emulator needs KVM (nested virtualization).' >&2; exit 1; }",
      )),
      signal,
    );
    const avdDirExpr = `"$(getent passwd ${quote(user)} | cut -d: -f6)/.android/avd/"${quote(`${avd}.avd`)}`;
    const clearLocks = async () => {
      await this.machine.sh(
        `avd_dir=${avdDirExpr}; if ! pgrep -f '[q]emu-system' >/dev/null 2>&1; then sudo -n rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || true; fi`,
      );
    };
    const stopEmulatorAndCleanLocks = async () => {
      await this.machine.sh(
        `a=${quote(this.adb)}
avd_dir=${avdDirExpr}
sudo -n systemctl stop agenthaul-emulator >/dev/null 2>&1 || true
sudo -n pkill -TERM -f '[q]emu-system' >/dev/null 2>&1 || pkill -TERM -f '[q]emu-system' >/dev/null 2>&1 || true
end=$((SECONDS + 15))
while pgrep -f '[q]emu-system' >/dev/null 2>&1; do
  [ "$SECONDS" -lt "$end" ] || break
  sleep 1
done
if pgrep -f '[q]emu-system' >/dev/null 2>&1; then
  sudo -n pkill -9 -f '[q]emu-system' >/dev/null 2>&1 || pkill -9 -f '[q]emu-system' >/dev/null 2>&1 || true
  end=$((SECONDS + 15))
  while pgrep -f '[q]emu-system' >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || break
    sleep 1
  done
fi
timeout 10 "$a" kill-server >/dev/null 2>&1 || true
sudo -n rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || true`,
        { timeoutMs: 60_000 },
      );
    };
    const start = async (flags: string[]) => {
      const cmd = `${quote(`${sdk}/emulator/emulator`)} -avd ${quote(avd)} -no-window -no-audio -no-boot-anim ${joinArgv(flags)} -gpu swangle_indirect`;
      await this.machine.must(
        "if command -v systemd-run >/dev/null && [ -d /run/systemd/system ]; then " +
          `sudo -n systemctl reset-failed agenthaul-emulator >/dev/null 2>&1 || true; ` +
          `sudo -n systemd-run --quiet --unit=agenthaul-emulator -p User=${quote(user)} -E HOME="$(getent passwd ${quote(user)} | cut -d: -f6)" ${cmd}; ` +
          `else ${asUser(user, `nohup ${cmd} >/tmp/agenthaul-emulator.log 2>&1 &`)}; fi`,
      );
    };
    const attempt = async (flags: string[], limit: number, maxLimit = limit) => {
      throwIfAborted(signal);
      await raceAbort(start(flags), signal);
      const effectiveMax = Math.max(limit, maxLimit);
      return raceAbort(
        this.machine.sh(waitScript(this.adb, limit, { maxLimit: effectiveMax }), { timeoutMs: (effectiveMax + 30) * 1000 }),
        signal,
      );
    };
    const hasSnapshot = await raceAbort(
      timed("snapshot lookup", async () => {
        if (quickBoot === false) return false;
        const snapshot = `${avdDirExpr}/snapshots/${quote(quickBoot)}/snapshot.pb`;
        return (await this.machine.sh(`test -f ${snapshot}`)).ok;
      }, (found) => found ? {} : { reason: quickBoot === false ? "disabled" : "missing" }),
      signal,
    );

    await raceAbort(timed("AVD locks", clearLocks), signal);
    if (quickBoot !== false && hasSnapshot) {
      const qb = await timed("Quick Boot", () =>
        attempt(["-snapshot", quickBoot, "-no-snapshot-save"], quickBootTimeoutSeconds, bootTimeoutSeconds), bootOutcome);
      throwIfAborted(signal);
      if (qb.ok) {
        await raceAbort(timed("boot UI", () => this.dismissAnr()), signal);
        return;
      }
      log(`Quick Boot failed (${bootOutcome(qb).reason}). Cold booting.`);
      await raceAbort(timed("emulator stop", stopEmulatorAndCleanLocks), signal);
    } else {
      log(quickBoot === false ? "Quick Boot disabled. Cold booting." : "No Quick Boot snapshot. Cold booting.");
    }
    const cold = await timed("cold boot", () => attempt(["-no-snapshot"], bootTimeoutSeconds), bootOutcome);
    throwIfAborted(signal);
    if (!cold.ok) {
      const why = cold.stderr.trim() || (cold.timedOut ? `timed out after ${bootTimeoutSeconds}s` : `exit ${cold.code}`);
      const diag = await this.#bootDiagnostics();
      throw new Error(diag ? `Phone did not boot: ${why}\n${diag}` : `Phone did not boot: ${why}`);
    }
    await raceAbort(timed("boot UI", () => this.dismissAnr()), signal);
  }

  /** Install the Expo Go that matches the app's Expo SDK when the phone has another one. */
  async ensureExpoGo(): Promise<void> {
    const want = this.config.expoGo?.sdk(this.ctx);
    if (!want) return;
    const dump = await timed("Expo Go check", () => this.adbRun(["shell", "dumpsys", "package", EXPO_GO]));
    const have = dump.stdout.match(/versionName=(\d+)/)?.[1];
    if (have === want) return;
    log(`Installing Expo Go for SDK ${want} (the phone has ${have ?? "none"}).`);
    await timed("Expo Go install", () => this.machine.must(
      `set -e; a=${quote(this.adb)}
url="$(curl -fsSL https://api.expo.dev/v2/versions/latest | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['sdkVersions']['${want}.0.0']['androidClientUrl'])")"
curl -fsSL -o /tmp/expo-go.apk "$url"
"$a" install -r -d /tmp/expo-go.apk >/dev/null || { "$a" uninstall ${EXPO_GO} >/dev/null; "$a" install /tmp/expo-go.apk >/dev/null; }
rm -f /tmp/expo-go.apk`,
      { timeoutMs: 600_000 },
    ));
  }

  /** Open a URL (exp://, https://, deep link) in Expo Go, or in the default handler when `pkg` is empty. */
  async open(url: string, pkg: string = EXPO_GO): Promise<void> {
    if (pkg) await this.adbRun(["shell", "am", "force-stop", pkg]);
    // adb joins shell arguments into one command line on the phone, so quote the URL for that shell too.
    const args = ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", quote(url)];
    if (pkg) args.push(pkg);
    const r = await this.adbRun(args);
    if (!r.ok || /Error/.test(r.output)) throw new Error(`Could not open ${url.split("?")[0]}: ${r.output.trim()}`);
  }

  async nodes(): Promise<UiNode[]> {
    const r = await this.adbRun(["exec-out", "uiautomator", "dump", "/dev/tty"]);
    return parseUiDump(r.stdout);
  }

  /** On-screen labels with tap points; retries once while the UI settles. */
  async ui(): Promise<string> {
    let nodes = await this.nodes();
    if (!nodes.length) {
      await sleep(2_000);
      nodes = await this.nodes();
    }
    if (!nodes.length) throw new Error(`No UI dump from ${this.machine.id}.`);
    return formatNodes(nodes);
  }

  /** Tap the nth element with exactly this label, waiting and dismissing ANR dialogs. */
  async tap(label: string, nth = 1, options: { retries?: number; delayMs?: number } = {}): Promise<UiNode> {
    const retries = options.retries ?? 5;
    const delayMs = options.delayMs ?? 1_000;
    for (let attempt = 0; attempt < retries; attempt++) {
      const nodes = await this.nodes();
      const hit = findNode(nodes, label, nth);
      if (hit) {
        await this.adbRun(["shell", "input", "tap", String(hit.x), String(hit.y)]);
        return hit;
      }
      const anr = anrButton(nodes);
      if (anr) await this.adbRun(["shell", "input", "tap", String(anr.x), String(anr.y)]);
      await sleep(delayMs);
    }
    throw new Error(`No element labelled "${label}" (match ${nth}) on screen.`);
  }

  /** Type text into the focused field ("@" goes through KEYCODE_AT, which `input text` cannot type). */
  async type(text: string): Promise<void> {
    const parts = splitAt(text);
    for (const [i, part] of parts.entries()) {
      if (i > 0) await this.adbRun(["shell", "input", "keyevent", "KEYCODE_AT"]);
      if (part) await this.adbRun(["shell", "input", "text", quote(part)]);
    }
    await sleep(500);
  }

  /** Save a PNG screenshot to `file` on this machine; returns its absolute path. */
  async shot(file: string): Promise<string> {
    await this.machine.must(`${quote(this.adb)} exec-out screencap -p > /tmp/agenthaul-shot.png`);
    const out = resolve(file);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, await this.machine.read("/tmp/agenthaul-shot.png"));
    return out;
  }

  /** The React Native log, and the lines that match any of `failOn`. */
  async logcat(failOn: readonly string[] = []): Promise<{ text: string; hits: string[] }> {
    const r = await this.adbRun(["logcat", "-d", "-s", "ReactNativeJS:V"]);
    const hits = r.stdout.split("\n").filter((line) => failOn.some((p) => line.includes(p)));
    return { text: r.stdout, hits };
  }

  /**
   * Execute a batch of phone actions in order, stopping on the first failure.
   * `typeEnv` reads from `ctx.env` and never logs or returns the secret value.
   */
  async act(steps: readonly PhoneActStep[], options: PhoneActOptions = {}): Promise<PhoneActResult> {
    let completed = 0;
    let ui: string | undefined;
    const shots: PhoneShot[] = [];
    let shotCount = 0;
    let tempShotDir: string | undefined;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step) continue;
      let activeSecret: string | undefined;
      try {
        switch (step.action) {
          case "open":
            await this.open(step.url, step.browser ? "" : undefined);
            break;
          case "tap":
            await this.tap(step.label, step.nth ?? 1, {
              ...(step.retries !== undefined ? { retries: step.retries } : {}),
              ...(step.delayMs !== undefined ? { delayMs: step.delayMs } : {}),
            });
            break;
          case "type":
            await this.type(step.text);
            break;
          case "typeEnv": {
            const secret = this.ctx.env(step.name);
            if (!secret) throw new Error(`Missing ${step.name} (set it in your environment or .env.local).`);
            activeSecret = secret;
            await this.type(secret);
            break;
          }
          case "wait":
            await sleep(step.ms);
            break;
          case "adb": {
            const r = await this.adbRun(step.args, step.timeoutMs);
            if (!r.ok) {
              throw new Error(`adb ${step.args[0] ?? ""} failed (exit ${r.code ?? "null"}): ${r.output.trim()}`);
            }
            break;
          }
          case "ui":
            ui = await this.ui();
            break;
          case "shot": {
            shotCount += 1;
            const fileName = `shot-${String(shotCount).padStart(2, "0")}.png`;
            const target = step.path
              ? isAbsolute(step.path)
                ? step.path
                : options.outDir
                  ? resolve(options.outDir, step.path)
                  : resolve(step.path)
              : join(options.outDir ? resolve(options.outDir) : (tempShotDir ??= mkdtempSync(join(tmpdir(), "agenthaul-phone-act-"))), fileName);
            const saved = await this.shot(target);
            const bytes = new Uint8Array(readFileSync(saved));
            shots.push({
              path: saved,
              bytes,
              ...(step.caption !== undefined ? { caption: step.caption } : {}),
            });
            break;
          }
        }
        completed += 1;
      } catch (error) {
        const rawMsg = errorMessage(error);
        const safeMsg = activeSecret ? rawMsg.split(activeSecret).join("[REDACTED]") : rawMsg;
        return {
          ok: false,
          completed,
          ...(ui !== undefined ? { ui } : {}),
          shots,
          error: `Step ${i + 1} (${step.action}) failed: ${safeMsg}`,
        };
      }
    }

    return {
      ok: true,
      completed,
      ...(ui !== undefined ? { ui } : {}),
      shots,
    };
  }

  /** Run Maestro flows (a file or directory) and copy reports and screenshots back. */
  async maestro(target: string | undefined, artifacts?: string): Promise<{ code: number | null; files: string[] }> {
    const command = await timed("Maestro setup", async () => {
      const m = this.config.maestro ?? {};
      const root = resolve(this.ctx.root, m.dir ?? ".maestro");
      const local = resolve(this.ctx.root, target ?? m.dir ?? ".maestro");
      const flows = packFlows(local, root);
      await this.dismissAnr();
      await this.machine.write("/tmp/agenthaul-flows.tgz", flows.tar);
      const env: Record<string, string> = { APP_ID: m.appId ?? EXPO_GO };
      Object.assign(env, await m.env?.({ ...this.ctx, flows: flows.text }));
      const vars = Object.entries(env)
        .filter(([, v]) => v !== "")
        .map(([k, v]) => `-e ${quote(`${k}=${v}`)}`)
        .join(" ");
      const { user, sdk } = this.d;
      const version = m.version ?? "2.13.0";
      const script = `set -e
export ANDROID_HOME=${quote(sdk)} ANDROID_SDK_ROOT=${quote(sdk)} MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
export PATH="$HOME/.maestro/bin:$ANDROID_HOME/platform-tools:$PATH"
if [ ! -x "$HOME/.maestro/bin/maestro" ]; then curl -fsSL https://get.maestro.mobile.dev | MAESTRO_VERSION=${quote(version)} bash >&2; fi
rm -rf /tmp/agenthaul-flows /tmp/agenthaul-maestro-out && mkdir -p /tmp/agenthaul-flows /tmp/agenthaul-maestro-out
tar -xzf /tmp/agenthaul-flows.tgz -C /tmp/agenthaul-flows
cd /tmp/agenthaul-maestro-out
maestro test --test-output-dir /tmp/agenthaul-maestro-out ${vars} /tmp/agenthaul-flows/${quote(flows.entry)}`;
      await this.machine.must("chmod 0644 /tmp/agenthaul-flows.tgz");
      return asUser(user, script);
    });
    let end = startStage("Maestro startup");
    let running = false;
    const r = await this.machine.job(command, {
      name: "maestro",
      timeoutMs: 20 * 60_000,
      onLine: (line) => {
        // Maestro 2.13 emits " > Flow <name>" just before command output.
        if (!running && /^\s*(?:>\s*)?Flow[ :]/.test(stripVTControlCharacters(line))) {
          end();
          running = true;
          end = startStage("Maestro flow");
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
        const tar = await this.machine.sh("tar -czf /tmp/agenthaul-maestro-out.tgz -C /tmp/agenthaul-maestro-out .");
        if (tar.ok) {
          const bytes = await this.machine.read("/tmp/agenthaul-maestro-out.tgz");
          const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
          if (x.code !== 0) throw new Error(`Could not unpack Maestro artifacts: ${x.stderr}`);
          files.push(...walk(out).filter((f) => f.endsWith(".png")));
        }
        return tar;
      }, (tar) => ({ failed: !tar.ok }));
    }
    return { code: r.code, files };
  }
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

/** `phone up`: boot a phone, run optional `prepare` hook, and print nothing but its id to stdout. */
export async function phoneUp(config: PhoneConfig, ctx: Ctx, options: PhoneUpOptions = {}): Promise<Phone> {
  const { signal, onMachine } = options;
  throwIfAborted(signal);
  if (isPersistent(config.machine)) throw new Error("The phone needs an ephemeral machine spec (from + lifetimeMinutes).");
  if (config.image) {
    await ensureImage(config, ctx, {
      onlyIfStale: true,
      auto: config.image.autoRebuild ?? false,
      ...(signal !== undefined ? { signal } : {}),
      ...(onMachine !== undefined ? { onMachine } : {}),
    });
  }
  const from = config.machine.from ?? config.image?.snapshot;
  const spec = {
    ...config.machine,
    ...(from !== undefined ? { from } : {}),
    lifetimeMinutes: config.machine.lifetimeMinutes ?? 60,
  };
  const machine = await raceResource(
    timed("VM create", () => acquire(spec, "phone")),
    signal,
    (m) => m.destroy(),
  );
  onMachine?.(machine);
  try {
    const phone = new Phone(machine, config, ctx);
    await phone.boot(signal);
    throwIfAborted(signal);
    await raceAbort(phone.ensureExpoGo(), signal);
    const prepare = config.prepare;
    if (prepare && !options.skipPrepare) {
      throwIfAborted(signal);
      log("Running phone.prepare...");
      await raceAbort(
        timed("prepare", () => prepare(phone, {
          ...ctx,
          ...(options.args !== undefined ? { args: options.args } : {}),
        })),
        signal,
      );
    }
    throwIfAborted(signal);
    return phone;
  } catch (error) {
    try {
      await timed("cleanup", () => machine.destroy());
    } catch (destroyError) {
      log(
        `WARNING: Failed to destroy phone VM ${machine.id} after startup failure: ${errorMessage(destroyError)}. Run \`agenthaul phone down ${machine.id}\` or \`agenthaul reap\`.`,
      );
    }
    throw error;
  }
}

/** Attach to a phone booted earlier. */
export async function phoneAt(config: PhoneConfig, ctx: Ctx, id: string): Promise<Phone> {
  return new Phone(await attach(config.machine.provider, id, { purpose: "phone" }), config, ctx);
}
