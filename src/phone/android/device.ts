import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type Ctx, errorMessage, type Machine, joinArgv, quote, log, sleep } from "../host.js";
import { waitScript } from "./boot.js";
import type { DeviceProfile, PhoneConfig } from "../config.js";
import { anrButton, findNode, formatNodes, parseUiDump, splitAt, type UiNode } from "./ui.js";
import {
  EXPO_GO_PACKAGE,
  expoGoExpectedVersionScript,
  expoGoInspectScript,
  expoGoInstallScript,
  expoGoVerifyCacheScript,
  matchesExpoGoVersion,
  normalizeExpoSdk,
  parseExpoGoStatus,
  type ExpoGoStatus,
  type NormalizedExpoSdk,
} from "./expo.js";
import { phoneProgress, timed } from "../timing/stages.js";
import { phoneDefaults } from "../defaults.js";
import type { PhoneBootOptions, PhoneHealthResult, PhoneActResult, PhoneActOptions, PhoneActStep, PhoneActStepEvent, PhoneMaestroOptions, PhoneShot } from "../types.js";
import { bootEmulator } from "./emulator.js";
import { healthCheck } from "./health.js";
import { resetState } from "./reset.js";
import { runMaestro } from "../maestro/runner.js";
import type { Phone as PhoneApi } from "../../shared/sdk/device.js";

function describeActStep(step: PhoneActStep): string {
  switch (step.action) {
    case "install":
      return `install ${basename(step.path)}`;
    case "open": {
      if (!step.url) return step.app ? `open ${step.app}` : "open";
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(step.url)) return `open ${step.url}`;
      try {
        const parsed = new URL(step.url);
        if (parsed.host) {
          return `open ${parsed.protocol}//${parsed.host}${parsed.pathname}`;
        }
        return `open ${parsed.protocol}${parsed.pathname}`;
      } catch {
        return "open (url)";
      }
    }
    case "tap":
      return `tap "${step.label}"${step.nth && step.nth > 1 ? ` (#${step.nth})` : ""}`;
    case "type":
      return "type (text)";
    case "typeEnv":
      return `typeEnv (${step.name})`;
    case "wait":
      return `wait ${step.ms}ms`;
    case "adb":
      return `adb ${step.args[0] ?? ""}`.trim();
    case "ui":
      return "ui dump";
    case "shot":
      return step.caption ? `shot (${step.caption})` : "shot";
  }
}

const EXPO_GO = EXPO_GO_PACKAGE;

/** A cloud Android phone: an emulator on a KVM-capable machine. */
export class Phone implements PhoneApi {
  readonly d: ReturnType<typeof phoneDefaults>;
  readonly #expectedExpoVersions = new Map<string, string>();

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

  /** Apply display overrides only after restoring the baseline. Android API is fixed by the image. */
  async applyProfile({ apiLevel, screen, locale, fontScale }: DeviceProfile): Promise<void> {
    const commands = ["set -e", `a=${quote(this.adb)}`];
    if (apiLevel !== undefined) {
      commands.push(`actual=$("$a" shell getprop ro.build.version.sdk)
[ "$actual" = ${quote(String(apiLevel))} ] || { echo "Expected API ${quote(String(apiLevel))}, got $actual" >&2; exit 1; }`);
    }
    if (locale) {
      const tag = quote(locale);
      commands.push(`if [ "$("$a" shell getprop persist.sys.locale)" != ${tag} ]; then
  "$a" shell settings put system system_locales ${tag}
  "$a" shell su 0 setprop persist.sys.locale ${tag}
  "$a" shell su 0 stop
  sleep 5
  "$a" shell su 0 start
  (set +e
${waitScript(this.adb, 120)}
  )
  [ "$("$a" shell getprop persist.sys.locale)" = ${tag} ] || { echo "Locale did not change" >&2; exit 1; }
fi`);
    }
    if (screen) {
      const size = quote(`${screen.width}x${screen.height}`);
      const dpi = quote(String(screen.density));
      commands.push(`"$a" shell wm size ${size}
"$a" shell wm density ${dpi}
[ "$("$a" shell wm size | tail -1 | awk '{print $NF}')" = ${size} ] || { echo "Screen size did not change" >&2; exit 1; }
[ "$("$a" shell wm density | tail -1 | awk '{print $NF}')" = ${dpi} ] || { echo "Density did not change" >&2; exit 1; }`);
    }
    if (fontScale !== undefined) {
      const scale = quote(String(fontScale));
      commands.push(`"$a" shell settings put system font_scale ${scale}
[ "$("$a" shell settings get system font_scale)" = ${scale} ] || { echo "Font scale did not change" >&2; exit 1; }`);
    }
    await this.machine.must(commands.join("\n"), { timeoutMs: 180_000 });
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

  /** Stop any running emulator cleanly, wait for qemu-system exit, kill adb server, and clear AVD lock files. */
  async stopEmulator(): Promise<void> {
    const { avd, user } = this.d;
    const avdDirExpr = `"$(getent passwd ${quote(user)} | cut -d: -f6)/.android/avd/"${quote(`${avd}.avd`)}`;
    await this.machine.sh(
      `a=${quote(this.adb)}
avd_dir=${avdDirExpr}
sudo -n pkill -TERM -f '[a]genthaul-ram-prewarm' >/dev/null 2>&1 || pkill -TERM -f '[a]genthaul-ram-prewarm' >/dev/null 2>&1 || true
sudo -n systemctl stop agenthaul-emulator >/dev/null 2>&1 || true
sudo -n pkill -TERM -f '[q]emu-system' >/dev/null 2>&1 || pkill -TERM -f '[q]emu-system' >/dev/null 2>&1 || true
end=$((SECONDS + 4))
while pgrep -f '[q]emu-system' >/dev/null 2>&1; do
  [ "$SECONDS" -lt "$end" ] || break
  sleep 1
done
if pgrep -f '[q]emu-system' >/dev/null 2>&1; then
  sudo -n pkill -9 -f '[q]emu-system' >/dev/null 2>&1 || pkill -9 -f '[q]emu-system' >/dev/null 2>&1 || true
  end=$((SECONDS + 10))
  while pgrep -f '[q]emu-system' >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || break
    sleep 1
  done
fi
timeout 10 "$a" kill-server >/dev/null 2>&1 || true
sudo -n rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || rm -f "$avd_dir"/*.lock >/dev/null 2>&1 || true`,
      { timeoutMs: 45_000 },
    );
  }

  /** Start the emulator (Quick Boot snapshot first unless `quickBoot: false` or quarantined) and wait until it is booted and online. */
  async boot(signal?: AbortSignal, options: PhoneBootOptions = {}): Promise<void> {
    return bootEmulator(this, signal, options);
  }

  /** Reload a saved Quick Boot snapshot inside a running emulator so its RAM/disk return to the captured baseline. */
  async restoreQuickBootSnapshot(name: string): Promise<void> {
    const load = await this.adbRun(["emu", "avd", "snapshot", "load", name], 60_000);
    if (!load.ok || /^KO:/m.test(load.output)) {
      const detail = load.stderr.trim() || load.stdout.trim() || `exit ${load.code ?? "null"}`;
      throw new Error(`Failed to reload emulator Quick Boot snapshot "${name}": ${detail}`);
    }
    const wait = await this.adbRun(["wait-for-device"], 30_000);
    if (!wait.ok) {
      const detail = wait.stderr.trim() || wait.stdout.trim() || `exit ${wait.code ?? "null"}`;
      throw new Error(`Device did not come online after reloading Quick Boot snapshot "${name}": ${detail}`);
    }
    await this.dismissAnr();
  }

  /** Inspect installed Expo Go state (`pm path` + `dumpsys package`), rejecting broken `pkg=null` records. */
  async inspectExpoGo(): Promise<ExpoGoStatus> {
    const r = await this.machine.sh(expoGoInspectScript(this.adb), { timeoutMs: 30_000 });
    return parseExpoGoStatus(r.stdout);
  }

  /** Verify whether the offline cached Expo Go APK for `sdkMajor` exists and passes sha256/size/zip checks. */
  async verifyExpoGoCache(sdkMajor: string): Promise<{ status: "valid" | "missing" | "stale" | "corrupt"; detail?: string; versionName?: string }> {
    const r = await this.machine.sh(expoGoVerifyCacheScript(this.d.user, sdkMajor), { timeoutMs: 30_000 });
    const match = r.stdout.match(/^AGENTHAUL-CACHE (valid|missing|stale|corrupt)(?: (.*))?$/m);
    if (!match) return { status: "corrupt", detail: "unparseable cache check output" };
    const status = match[1] as "valid" | "missing" | "stale" | "corrupt";
    const detail = match[2]?.trim();
    const versionName = status === "valid" && detail ? detail.split(/\s+/)[2] : undefined;
    return {
      status,
      ...(detail ? { detail } : {}),
      ...(versionName ? { versionName } : {}),
    };
  }

  /**
   * Check whether the installed Expo Go package is valid and matches `want`.
   * For Expo SDK 54+, validates against the SDK major; for SDK <= 53 (`2.x` client versioning),
   * validates against the cached `androidClientVersion` metadata (or Expo's versions API when the
   * optional offline APK cache is unavailable/unwritable) so 2.x APKs are matched accurately.
   */
  async checkExpoGo(want: NormalizedExpoSdk): Promise<{ ok: boolean; status: ExpoGoStatus; expectedVersion?: string }> {
    const status = await this.inspectExpoGo();
    if (!status.valid) return { ok: false, status };
    if (Number(want.major) >= 54) {
      return { ok: matchesExpoGoVersion(status, want.major), status };
    }
    const cache = await this.verifyExpoGoCache(want.major);
    let expectedVersion = cache.status === "valid" ? cache.versionName : undefined;
    if (expectedVersion) {
      this.#expectedExpoVersions.set(want.major, expectedVersion);
    } else {
      expectedVersion = this.#expectedExpoVersions.get(want.major);
    }
    if (!expectedVersion) {
      const resolved = await this.machine.sh(expoGoExpectedVersionScript(want.major), { timeoutMs: 15_000 }).catch(() => undefined);
      const match = resolved?.stdout.match(/^AGENTHAUL-EXPO-VERSION (\S+)$/m);
      if (match?.[1]) {
        expectedVersion = match[1];
        this.#expectedExpoVersions.set(want.major, expectedVersion);
      }
    }
    return {
      ok: matchesExpoGoVersion(status, want.major, expectedVersion),
      status,
      ...(expectedVersion ? { expectedVersion } : {}),
    };
  }

  /** Install the Expo Go that matches the app's Expo SDK when missing, broken, or on another version. */
  async ensureExpoGo(): Promise<void> {
    const want = normalizeExpoSdk(this.config.expoGo?.sdk(this.ctx));
    if (!want) return;
    const checked = await timed("Expo Go check", () => this.checkExpoGo(want));
    if (checked.ok) return;
    const { status } = checked;
    const haveDesc = status.brokenPkg
      ? "broken package (pkg=null)"
      : status.versionName ?? (status.installed ? "unverified package" : "none");
    log(`Installing Expo Go for SDK ${want.major} (the phone has ${haveDesc}).`);
    const installOut = await timed(
      "Expo Go install",
      () => this.machine.must(expoGoInstallScript(this.adb, this.d.user, want.major), { timeoutMs: 600_000 }),
      (stdout) => ({
        reason: stdout.includes("AGENTHAUL-EXPO-INSTALL offline-cache") ? "offline cache" : "network",
      }),
    );
    const networkVer = installOut.match(/^AGENTHAUL-EXPO-INSTALL network (\S+)$/m)?.[1];
    if (networkVer) {
      this.#expectedExpoVersions.set(want.major, networkVer);
    }
  }

  installConfiguredApp(): Promise<void> {
    return this.ensureExpoGo();
  }

  /** Upload and install a local APK onto the phone (`adb install -r`). */
  async install(apkPath: string): Promise<void> {
    const local = resolve(this.ctx.root, apkPath);
    const remote = `/tmp/agenthaul-install-${randomUUID()}.apk`;
    await this.machine.write(remote, readFileSync(local));
    try {
      const r = await this.adbRun(["install", "-r", remote], 300_000);
      if (!r.ok || /Failure\s*\[/.test(r.output)) throw new Error(`Could not install ${apkPath}: ${r.output.trim()}`);
    } finally {
      await this.machine.sh(`rm -f ${quote(remote)}`).catch(() => {});
    }
  }

  readLogs(failOn?: readonly string[], filter?: string) {
    return this.logcat(failOn, filter);
  }

  /** Verify a running phone is healthy (emulator alive, ADB + Android + pm + network ready, and Expo Go valid when configured). */
  async healthCheck(): Promise<PhoneHealthResult> {
    return healthCheck(this);
  }

  /**
   * Reset app, browser/auth session, clipboard, logcat, and temporary artifacts between reused
   * verifications so previews stay isolated and credentials never leak across runs.
   * Fails closed if package inspection or any state-scrub step fails so the caller retires the VM.
   */
  async resetState(options: { clearPackages?: readonly string[] } = {}): Promise<void> {
    return resetState(this, options);
  }

  /** Open a URI (https://, exp://, tel:, mailto:, custom scheme) or launch an Android package / package/activity component. */
  async open(target: string, pkg?: string): Promise<void> {
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
      const appPkg = target.split("/")[0] ?? target;
      await this.adbRun(["shell", "am", "force-stop", appPkg]);
      const args = target.includes("/")
        ? ["shell", "am", "start", "-n", quote(target)]
        : ["shell", "monkey", "-p", target, "-c", "android.intent.category.LAUNCHER", "1"];
      const r = await this.adbRun(args);
      if (!r.ok || /Error|No activities found/.test(r.output)) throw new Error(`Could not open ${target}: ${r.output.trim()}`);
      return;
    }
    const app = pkg ?? (this.config.expoGo || target.startsWith("exp://") ? EXPO_GO : (this.config.maestro?.appId ?? ""));
    if (app) await this.adbRun(["shell", "am", "force-stop", app]);
    // adb joins shell arguments into one command line on the phone, so quote the URL for that shell too.
    const args = ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", quote(target)];
    if (app) args.push(app);
    const r = await this.adbRun(args);
    if (!r.ok || /Error/.test(r.output)) throw new Error(`Could not open ${target.split("?")[0]}: ${r.output.trim()}`);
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

  /** Check permission before looking up the value, including for direct SDK calls. */
  async typeEnv(name: string): Promise<void> {
    const allowed = this.config.typeEnvAllowlist;
    if (!Array.isArray(allowed) || !allowed.includes(name)) {
      throw new Error(`Phone typing denied for ${name}. Add it to phone.typeEnvAllowlist in your config.`);
    }
    const value = this.ctx.env(name);
    if (!value) throw new Error(`Missing ${name} (set it in your environment or .env.local).`);
    try {
      await this.type(value);
    } catch {
      // ADB may echo individual fragments or shell-escaped text in its error.
      throw new Error(`Could not type ${name} [REDACTED]`);
    }
  }

  /** Save a PNG screenshot to `file` on this machine; returns its absolute path. */
  async shot(file: string): Promise<string> {
    await this.machine.must(`${quote(this.adb)} exec-out screencap -p > /tmp/agenthaul-shot.png`);
    const out = resolve(file);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, await this.machine.read("/tmp/agenthaul-shot.png"));
    return out;
  }

  /** Read Android logcat (filtered by `filter`, `phone.logcatFilter`, or `ReactNativeJS:V`; pass `""` for all logs) and lines matching `failOn`. */
  async logcat(failOn: readonly string[] = [], filter?: string): Promise<{ text: string; hits: string[] }> {
    const spec = (filter ?? this.config.logcatFilter ?? "ReactNativeJS:V").trim();
    const args = spec ? ["logcat", "-d", "-s", ...spec.split(/\s+/)] : ["logcat", "-d"];
    const r = await this.adbRun(args);
    if (!r.ok) throw new Error(`Could not read logcat: ${r.output.trim()}`);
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
    const outputs: string[] = [];
    const shots: PhoneShot[] = [];
    let shotCount = 0;
    let tempShotDir: string | undefined;

    const emitStep = (event: PhoneActStepEvent): void => {
      try {
        options.onStep?.(event);
      } catch {
        // Losing a progress listener must never alter device actions or mask errors.
      }
    };
    const emitShot = (shot: PhoneShot, index: number, stepTotal: number): void => {
      try {
        options.onShot?.(shot, index, stepTotal);
      } catch {
        // Losing a progress listener must never alter device actions or mask errors.
      }
    };

    const total = steps.length;
    for (let i = 0; i < total; i++) {
      const step = steps[i];
      if (!step) continue;
      const stepIndex = i + 1;
      const label = describeActStep(step);
      const stepStart = performance.now();
      phoneProgress(`Step ${stepIndex} of ${total}: ${label}`);
      emitStep({ index: stepIndex, total, step, label, status: "running" });
      try {
        switch (step.action) {
          case "install":
            await this.install(step.path);
            break;
          case "open": {
            const target = step.url ?? step.app;
            if (!target) throw new Error('open step requires "url" or "app".');
            await this.open(target, step.browser ? "" : step.url ? step.app : undefined);
            break;
          }
          case "tap":
            await this.tap(step.label, step.nth ?? 1, {
              ...(step.retries !== undefined ? { retries: step.retries } : {}),
              ...(step.delayMs !== undefined ? { delayMs: step.delayMs } : {}),
            });
            break;
          case "type":
            await this.type(step.text);
            break;
          case "typeEnv":
            await this.typeEnv(step.name);
            break;
          case "wait":
            await sleep(step.ms);
            break;
          case "adb": {
            const r = await this.adbRun(step.args, step.timeoutMs);
            if (!r.ok) {
              throw new Error(`adb ${step.args[0] ?? ""} failed (exit ${r.code ?? "null"}): ${r.output.trim()}`);
            }
            if (r.stdout) outputs.push(r.stdout);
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
            const captured: PhoneShot = {
              path: saved,
              bytes,
              ...(step.caption !== undefined ? { caption: step.caption } : {}),
            };
            shots.push(captured);
            emitShot(captured, stepIndex, total);
            break;
          }
        }
        completed += 1;
        emitStep({
          index: stepIndex,
          total,
          step,
          label,
          status: "done",
          durationMs: Math.round(performance.now() - stepStart),
        });
      } catch (error) {
        const msg = `Step ${stepIndex} (${step.action}) failed: ${errorMessage(error)}`;
        emitStep({
          index: stepIndex,
          total,
          step,
          label,
          status: "failed",
          durationMs: Math.round(performance.now() - stepStart),
          error: msg,
        });
        return {
          ok: false,
          completed,
          ...(ui !== undefined ? { ui } : {}),
          ...(outputs.length ? { outputs } : {}),
          shots,
          error: msg,
        };
      }
    }

    return {
      ok: true,
      completed,
      ...(ui !== undefined ? { ui } : {}),
      ...(outputs.length ? { outputs } : {}),
      shots,
    };
  }

  /** Run Maestro flows (a file or directory) and copy reports and screenshots back. */
  async maestro(target: string | undefined, artifacts?: string, options?: PhoneMaestroOptions): Promise<{ code: number | null; files: string[] }> {
    const sdk = quote(this.d.sdk);
    return runMaestro({
      machine: this.machine,
      ctx: this.ctx,
      config: this.config,
      user: this.d.user,
      appId: EXPO_GO,
      environment: `export ANDROID_HOME=${sdk} ANDROID_SDK_ROOT=${sdk}
export PATH="$ANDROID_HOME/platform-tools:$PATH"`,
      beforeRun: () => this.dismissAnr(),
    }, target, artifacts, options);
  }
}
