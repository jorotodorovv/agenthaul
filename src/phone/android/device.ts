import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type Ctx, errorMessage, type Machine, joinArgv, quote, log, sleep } from "../host.js";
import type { PhoneConfig } from "../config.js";
import type { MobileDevice } from "../platform.js";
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

function describeActStep(step: PhoneActStep): string {
  switch (step.action) {
    case "open": {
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
export class Phone implements MobileDevice {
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
    if (!load.ok) {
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

  readLogs(failOn?: readonly string[]) {
    return this.logcat(failOn);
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
          shots,
          error: msg,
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
