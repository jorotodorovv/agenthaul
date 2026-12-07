import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Ctx, PhoneConfig } from "../../config.js";
import { acquire, attach, isPersistent, type Machine } from "../../core/machine.js";
import { runLocal } from "../../core/proc.js";
import { join as joinArgv, quote } from "../../core/shell.js";
import { log, sleep } from "../../core/log.js";
import { anrButton, findNode, formatNodes, parseUiDump, splitAt, type UiNode } from "./ui.js";
import { ensureImage } from "./image.js";

const EXPO_GO = "host.exp.exponent";

export function phoneDefaults(config: PhoneConfig) {
  return {
    avd: config.avd ?? "agenthaul_pixel",
    sdk: config.sdkDir ?? "/home/ubuntu/Android/Sdk",
    user: config.user ?? "ubuntu",
    quickBoot: config.quickBoot ?? "ready",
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

  /** Start the emulator (Quick Boot snapshot first) and wait until it is booted and online. */
  async boot(): Promise<void> {
    const { avd, sdk, user, quickBoot } = this.d;
    await this.machine.must(
      "test -e /dev/kvm || { echo 'No /dev/kvm on this machine: the emulator needs KVM (nested virtualization).' >&2; exit 1; }",
    );
    const snapshot = `$(getent passwd ${quote(user)} | cut -d: -f6)/.android/avd/${avd}.avd/snapshots/${quickBoot}/snapshot.pb`;
    const hasQuickBoot = (await this.machine.sh(`test -f "${snapshot}"`)).ok;
    const start = async (flags: string[]) => {
      const cmd = `${quote(`${sdk}/emulator/emulator`)} -avd ${quote(avd)} -no-window -no-audio -no-boot-anim ${joinArgv(flags)} -gpu swangle_indirect`;
      await this.machine.must(
        "if command -v systemd-run >/dev/null && [ -d /run/systemd/system ]; then " +
          `sudo -n systemctl reset-failed agenthaul-emulator >/dev/null 2>&1 || true; ` +
          `sudo -n systemd-run --quiet --unit=agenthaul-emulator -p User=${quote(user)} -E HOME="$(getent passwd ${quote(user)} | cut -d: -f6)" ${cmd}; ` +
          `else ${asUser(user, `nohup ${cmd} >/tmp/agenthaul-emulator.log 2>&1 &`)}; fi`,
      );
    };
    const wait = (limit: number) =>
      this.machine.sh(
        `end=$((SECONDS + ${limit})); a=${quote(this.adb)}
until [ "$("$a" shell getprop sys.boot_completed 2>/dev/null | tr -d '\\r')" = 1 ] && "$a" shell timeout 5 ping -c 1 -W 2 dns.google >/dev/null 2>&1; do
  pgrep -f '[q]emu-system' >/dev/null || { echo 'The emulator stopped before it finished booting.' >&2; exit 2; }
  [ "$SECONDS" -lt "$end" ] || { echo "Not booted and online after ${limit}s." >&2; exit 1; }
  sleep 2
done
"$a" shell settings put global window_animation_scale 0
"$a" shell settings put global transition_animation_scale 0
"$a" shell settings put global animator_duration_scale 0
"$a" shell input keyevent KEYCODE_WAKEUP
"$a" shell wm dismiss-keyguard`,
        { timeoutMs: (limit + 30) * 1000 },
      );
    if (hasQuickBoot) {
      await start(["-snapshot", quickBoot, "-no-snapshot-save"]);
      if ((await wait(120)).ok) return;
      log(`Quick Boot from snapshot '${quickBoot}' failed; cold booting.`);
      await this.machine.sh("sudo -n systemctl stop agenthaul-emulator 2>/dev/null; sudo -n pkill -9 -f '[q]emu-system'; true");
    } else {
      log(`No Quick Boot snapshot '${quickBoot}'; cold booting.`);
    }
    await start(["-no-snapshot"]);
    const cold = await wait(300);
    if (!cold.ok) throw new Error(`Phone did not boot: ${cold.output.trim()}`);
  }

  /** Install the Expo Go that matches the app's Expo SDK when the phone has another one. */
  async ensureExpoGo(): Promise<void> {
    const want = this.config.expoGo?.sdk(this.ctx);
    if (!want) return;
    const dump = await this.adbRun(["shell", "dumpsys", "package", EXPO_GO]);
    const have = dump.stdout.match(/versionName=(\d+)/)?.[1];
    if (have === want) return;
    log(`Installing Expo Go for SDK ${want} (the phone has ${have ?? "none"}).`);
    await this.machine.must(
      `set -e; a=${quote(this.adb)}
url="$(curl -fsSL https://api.expo.dev/v2/versions/latest | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['sdkVersions']['${want}.0.0']['androidClientUrl'])")"
curl -fsSL -o /tmp/expo-go.apk "$url"
"$a" install -r -d /tmp/expo-go.apk >/dev/null || { "$a" uninstall ${EXPO_GO} >/dev/null; "$a" install /tmp/expo-go.apk >/dev/null; }
rm -f /tmp/expo-go.apk`,
      { timeoutMs: 600_000 },
    );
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

  /** Run Maestro flows (a file or directory) and copy reports and screenshots back. */
  async maestro(target: string | undefined, artifacts?: string): Promise<{ code: number | null; files: string[] }> {
    const m = this.config.maestro ?? {};
    const root = resolve(this.ctx.root, m.dir ?? ".maestro");
    const local = resolve(this.ctx.root, target ?? m.dir ?? ".maestro");
    const flows = packFlows(local, root);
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
    const r = await this.machine.job(asUser(user, script), {
      name: "maestro",
      timeoutMs: 20 * 60_000,
      onLine: (line) => process.stderr.write(`${line}\n`),
    });
    const files: string[] = [];
    if (artifacts) {
      const out = resolve(artifacts);
      mkdirSync(out, { recursive: true });
      const tar = await this.machine.sh("tar -czf /tmp/agenthaul-maestro-out.tgz -C /tmp/agenthaul-maestro-out .");
      if (tar.ok) {
        const bytes = await this.machine.read("/tmp/agenthaul-maestro-out.tgz");
        const x = runLocal("tar", ["-xzf", "-", "-C", out], { input: Buffer.from(bytes) });
        if (x.code !== 0) throw new Error(`Could not unpack Maestro artifacts: ${x.stderr}`);
        files.push(...walk(out).filter((f) => f.endsWith(".png")));
      }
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

/** `phone up`: boot a phone and print nothing but its id to stdout. */
export async function phoneUp(config: PhoneConfig, ctx: Ctx): Promise<Phone> {
  if (isPersistent(config.machine)) throw new Error("The phone needs an ephemeral machine spec (from + lifetimeMinutes).");
  if (config.image) await ensureImage(config, ctx, { onlyIfStale: true, auto: config.image.autoRebuild ?? false });
  const from = config.machine.from ?? config.image?.snapshot;
  const spec = {
    ...config.machine,
    ...(from !== undefined ? { from } : {}),
    lifetimeMinutes: config.machine.lifetimeMinutes ?? 60,
  };
  const machine = await acquire(spec, "phone");
  try {
    const phone = new Phone(machine, config, ctx);
    await phone.boot();
    await phone.ensureExpoGo();
    return phone;
  } catch (error) {
    await machine.destroy().catch(() => undefined);
    throw error;
  }
}

/** Attach to a phone booted earlier. */
export async function phoneAt(config: PhoneConfig, ctx: Ctx, id: string): Promise<Phone> {
  return new Phone(await attach(config.machine.provider, id), config, ctx);
}
