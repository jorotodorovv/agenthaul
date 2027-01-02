import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeCtx, validateConfig } from "../src/config.js";
import { Machine } from "../src/core/machine.js";
import { anrButton, decode, findNode, formatNodes, parseUiDump, splitAt } from "../src/phone/android/ui.js";
import { asUser, packFlows, Phone, phoneDefaults } from "../src/phone/index.js";
import { fakePhoneProvider, localProvider, tempDir } from "./helpers.js";

const node = (attrs: string) => `<node index="0" ${attrs} class="x" />`;

describe("ui dump", () => {
  const xml = `<?xml version='1.0'?><hierarchy>${[
    node('text="Discover" content-desc="" bounds="[0,100][200,300]"'),
    node('text="" content-desc="Settings" bounds="[900,0][1000,100]"'),
    node('text="Tom &amp; Jerry&#10;&#x1F600; ok&#160;now" bounds="[0,0][10,10]"'),
    node('text="hunter2" password="true" bounds="[0,500][1000,600]"'),
    node('text="" password="true" content-desc="Password" bounds="[0,700][1000,800]"'),
    node('text="" content-desc="" bounds="[0,0][1,1]"'),
    node('text="Discover" bounds="[0,2000][200,2100]"'),
  ].join("")}</hierarchy>`;
  const nodes = parseUiDump(xml);

  test("labels with centre points; empty nodes skipped", () => {
    expect(formatNodes(nodes).split("\n")).toEqual([
      "100 200 Discover",
      "950 50 Settings",
      "5 5 Tom & Jerry 😀 ok now",
      "500 550 [password]",
      "500 750 Password",
      "100 2050 Discover",
    ]);
  });
  test("a password field's text is never shown", () => {
    expect(formatNodes(nodes)).not.toContain("hunter2");
  });
  test("nth match", () => {
    expect(findNode(nodes, "Discover", 2)).toEqual({ x: 100, y: 2050, label: "Discover" });
    expect(findNode(nodes, "Discover", 3)).toBeUndefined();
  });
  test("ANR dialog: Wait before Close app, curly apostrophe, and keeps stopping", () => {
    const anr = parseUiDump(
      [node('text="App isn&apos;t responding" bounds="[0,0][10,10]"'), node('text="Close app" bounds="[0,20][10,30]"'), node('text="Wait" bounds="[0,40][10,50]"')].join(""),
    );
    expect(anrButton(anr)?.label).toBe("Wait");
    const curly = parseUiDump(
      [node('text="System UI isn\u2019t responding" bounds="[0,0][10,10]"'), node('text="Wait" bounds="[0,40][10,50]"')].join(""),
    );
    expect(anrButton(curly)?.label).toBe("Wait");
    const crash = parseUiDump(
      [node('text="System UI keeps stopping" bounds="[0,0][10,10]"'), node('text="Close app" bounds="[0,20][10,30]"')].join(""),
    );
    expect(anrButton(crash)?.label).toBe("Close app");
    expect(anrButton(nodes)).toBeUndefined();
    expect(decode("a&quot;b&apos;c&lt;d&gt;")).toBe(`a"b'c<d>`);
  });
});

describe("typing", () => {
  test("splits on @ and keeps empty edges", () => {
    expect(splitAt("me@x.com")).toEqual(["me", "x.com"]);
    expect(splitAt("a@")).toEqual(["a", ""]);
    expect(splitAt("@@")).toEqual(["", "", ""]);
  });
});

describe("asUser", () => {
  test("runs directly when already that user", () => {
    const me = spawnSync("id", ["-un"]).stdout.toString().trim();
    const r = spawnSync("bash", ["-c", asUser(me, "echo hi $((1+1))")]);
    expect(r.stdout.toString().trim()).toBe("hi 2");
    const home = spawnSync("bash", ["-c", `cd / && ${asUser(me, "pwd")}`], { env: { ...process.env, HOME: "/tmp" } });
    expect(home.stdout.toString().trim()).toBe("/tmp");
  });
});

describe("packing Maestro flows", () => {
  const root = tempDir();
  const flows = join(root, ".maestro");
  mkdirSync(join(flows, "signed-in"), { recursive: true });
  mkdirSync(join(flows, "subflows"), { recursive: true });
  writeFileSync(join(flows, "01-a.yaml"), "appId: ${APP_ID}\n");
  writeFileSync(join(flows, "signed-in/02-b.yaml"), "- runFlow: ../subflows/x.yaml # ${PREVIEW_URL}\n");
  writeFileSync(join(flows, "subflows/x.yaml"), "x\n");
  const list = (tar: Buffer) => spawnSync("tar", ["-tzf", "-"], { input: tar }).stdout.toString().trim().split("\n").sort();

  test("a suite inside the flows root keeps ../subflows reachable", () => {
    const p = packFlows(join(flows, "signed-in"), flows);
    expect(p.entry).toBe("signed-in");
    expect(list(p.tar)).toContain("./subflows/x.yaml");
    expect(p.text).toContain("PREVIEW_URL");
    expect(p.text).not.toContain("APP_ID");
  });
  test("the root itself", () => {
    const p = packFlows(flows, flows);
    expect(p.entry).toBe(".");
    expect(p.text).toContain("APP_ID");
    // Nested suites do not run when the root is the target, so their text does not count.
    expect(p.text).not.toContain("PREVIEW_URL");
  });
  test("a single flow outside the root takes its sibling subflows", () => {
    const other = tempDir();
    mkdirSync(join(other, "subflows"));
    writeFileSync(join(other, "flow.yaml"), "f\n");
    writeFileSync(join(other, "subflows/s.yaml"), "s\n");
    const p = packFlows(join(other, "flow.yaml"), flows);
    expect(p.entry).toBe("flow.yaml");
    expect(list(p.tar)).toEqual(["flow.yaml", "subflows/", "subflows/s.yaml"]);
  });
});

describe("Phone.tap", () => {
  test("respects custom retries and delayMs", async () => {
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local", false);
    const phone = new Phone(machine, { machine: { provider: localProvider(home), from: "x", lifetimeMinutes: 10 } }, { root: home, env: () => undefined });
    let dumps = 0;
    const taps: number[][] = [];
    phone.adbRun = async (args) => {
      if (args[0] === "exec-out") {
        dumps++;
        const xml = dumps >= 2 ? `<hierarchy><node text="Continue" bounds="[10,20][30,40]" /></hierarchy>` : `<hierarchy></hierarchy>`;
        return { ok: true, code: 0, stdout: xml, stderr: "", output: xml };
      }
      if (args[0] === "shell" && args[1] === "input" && args[2] === "tap") {
        taps.push([Number(args[3]), Number(args[4])]);
      }
      return { ok: true, code: 0, stdout: "", stderr: "", output: "" };
    };
    const hit = await phone.tap("Continue", 1, { retries: 3, delayMs: 1 });
    expect(hit).toEqual({ x: 20, y: 30, label: "Continue" });
    expect(dumps).toBe(2);
    expect(taps).toEqual([[20, 30]]);

    await expect(phone.tap("Missing", 1, { retries: 2, delayMs: 1 })).rejects.toThrow(/No element labelled "Missing"/);
  });
});

describe("Phone.boot and Quick Boot", () => {
  test("phoneDefaults and validateConfig support quickBoot: false and boot timeouts", () => {
    const fake = fakePhoneProvider();
    expect(phoneDefaults({ machine: { provider: fake.provider } })).toMatchObject({
      quickBoot: "ready",
      quickBootTimeoutSeconds: 60,
      quickBootMinThroughputMBps: 64,
      bootTimeoutSeconds: 300,
    });
    expect(
      phoneDefaults({
        machine: { provider: fake.provider },
        quickBoot: false,
        quickBootTimeoutSeconds: 30,
        quickBootMinThroughputMBps: false,
        bootTimeoutSeconds: 420,
      }),
    ).toMatchObject({
      quickBoot: false,
      quickBootTimeoutSeconds: 30,
      quickBootMinThroughputMBps: false,
      bootTimeoutSeconds: 420,
    });

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            quickBoot: false,
            quickBootTimeoutSeconds: 30,
            quickBootMinThroughputMBps: 80,
            bootTimeoutSeconds: 420,
            image: { snapshot: "my-snap", label: () => "v1", ramMb: 3072 },
          },
        },
        "test.ts",
      ),
    ).not.toThrow();

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            quickBootMinThroughputMBps: false,
          },
        },
        "test.ts",
      ),
    ).not.toThrow();

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            quickBootMinThroughputMBps: 0,
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts: phone\.quickBootMinThroughputMBps/);

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            image: { snapshot: "my-snap", label: () => "v1", ramMb: 512 },
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts: phone\.image\.ramMb/);

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            quickBoot: true,
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts: phone\.quickBoot/);

    expect(() =>
      validateConfig(
        {
          phone: {
            machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 30 },
            bootTimeoutSeconds: 0,
          },
        },
        "test.ts",
      ),
    ).toThrow(/Invalid test\.ts: phone\.bootTimeoutSeconds/);
  });

  test("quickBoot: false skips snapshot check and cold boots directly with lock cleanup and configured timeout", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider();
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      {
        machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 },
        quickBoot: false,
        bootTimeoutSeconds: 420,
      },
      makeCtx(root),
    );

    await phone.boot();

    expect(fake.scripts.some((s) => s.includes("snapshot.pb"))).toBe(false);
    expect(fake.scripts.some((s) => s.includes("-snapshot ready"))).toBe(false);
    expect(fake.scripts.some((s) => s.includes("*.lock"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("-no-snapshot"))).toBe(true);
    expect(fake.scripts.some((s) => s.includes("SECONDS + 420"))).toBe(true);
  });

  test("Quick Boot fallback waits for qemu-system exit, kills adb server, and clears AVD *.lock files before cold boot", async () => {
    const root = tempDir();
    let waitCalls = 0;
    const fake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("sys.boot_completed")) {
          waitCalls += 1;
          if (waitCalls === 1) {
            return { code: 1, stdout: "", stderr: "Not booted and online after 35s.\n", timedOut: false };
          }
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        return undefined;
      },
    });
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      {
        machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 },
        quickBootTimeoutSeconds: 35,
        bootTimeoutSeconds: 240,
      },
      makeCtx(root),
    );

    await phone.boot();

    expect(waitCalls).toBe(2);
    const qbWaitIdx = fake.scripts.findIndex((s) => s.startsWith("end=$((SECONDS + 35))") || s.includes("\nend=$((SECONDS + 35))"));
    const stopIdx = fake.scripts.findIndex(
      (s) => s.includes("systemctl stop agenthaul-emulator") && s.includes("while pgrep -f '[q]emu-system'") && s.includes("*.lock") && s.includes("kill-server"),
    );
    const coldStartIdx = fake.scripts.findIndex((s) => s.includes("-no-snapshot ") && !s.includes("-no-snapshot-save") && s.includes("systemd-run"));
    const coldWaitIdx = fake.scripts.findIndex((s) => s.startsWith("end=$((SECONDS + 240))") || s.includes("\nend=$((SECONDS + 240))"));
    expect(qbWaitIdx).toBeGreaterThanOrEqual(0);
    expect(fake.scripts[qbWaitIdx]).toContain("hard_end=$((SECONDS + 240))");
    expect(stopIdx).toBeGreaterThan(qbWaitIdx);
    expect(coldStartIdx).toBeGreaterThan(stopIdx);
    expect(coldWaitIdx).toBeGreaterThan(coldStartIdx);
    expect(fake.scripts[coldWaitIdx]).toContain("hard_end=$((SECONDS + 240))");
    expect(fake.scripts[coldWaitIdx]).toContain("grace=0");
  });

  test("boot failure includes adb devices and journalctl / emulator log tail in the thrown error", async () => {
    const root = tempDir();
    const fake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("=== adb devices ===")) {
          return {
            code: 0,
            stdout: "=== adb devices ===\nemulator-5554\toffline\n=== emulator log ===\nERROR | Running multiple emulators with the same AVD\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (script.includes("sys.boot_completed")) {
          return { code: 2, stdout: "", stderr: "The emulator stopped before it finished booting.\n", timedOut: false };
        }
        return undefined;
      },
    });
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 }, quickBoot: false },
      makeCtx(root),
    );

    const err = await phone.boot().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Phone did not boot:");
    expect((err as Error).message).toContain("emulator-5554\toffline");
    expect((err as Error).message).toContain("Running multiple emulators with the same AVD");
  });

  test("cold boot failure includes bootOutcome milestones and executes readiness probes in bootDiagnostics", async () => {
    const home = tempDir();
    const adbPath = join(home, "platform-tools", "adb");
    mkdirSync(join(home, "platform-tools"), { recursive: true });
    writeFileSync(
      adbPath,
      `#!/bin/bash
if [[ $1 = devices ]]; then
  printf 'List of devices attached\\nemulator-5554\\tdevice\\n'
  exit 0
fi
if [[ $1 = shell && $2 = getprop && $3 = sys.boot_completed ]]; then
  printf '1\\r\\n'
  exit 0
fi
if [[ $1 = shell && $2 = pm && $3 = path && $4 = android ]]; then
  printf 'package:/system/framework/framework-res.apk\\r\\n'
  exit 0
fi
if [[ $1 = shell && $2 = timeout && $4 = ping ]]; then
  printf 'ping: sendmsg: Network is unreachable\\r\\n'
  exit 1
fi
exit 0
`,
      { mode: 0o700 },
    );
    const local = localProvider(home, 10 * 60_000);
    const provider = {
      ...local,
      async exec(id: string, script: string, opts: { timeoutMs: number }) {
        if (script.includes("test -e /dev/kvm") || script.includes("agenthaul-emulator") && script.includes("nohup")) {
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (script.includes("agenthaul-boot")) {
          return {
            code: 1,
            stdout: "agenthaul-boot start 100.00\nagenthaul-boot adb 101.25\nagenthaul-boot android 135.65\nagenthaul-boot end 180.65\n",
            stderr: "Not booted and online after 79s.\n",
            timedOut: false,
          };
        }
        return local.exec(id, script, opts);
      },
    };
    const phone = new Phone(
      new Machine(provider, "local", false),
      { machine: { provider, from: "snap", lifetimeMinutes: 15 }, quickBoot: false, sdkDir: home },
      makeCtx(home),
    );

    const err = await phone.boot().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain("Phone did not boot: Not booted and online after 79s. (network timeout, adb 1.3s, android 34.4s, network 45.0s)");
    expect(msg).toContain("=== adb devices ===");
    expect(msg).toContain("emulator-5554\tdevice");
    expect(msg).toContain("=== boot probes ===");
    expect(msg).toContain("getprop sys.boot_completed (exit 0): 1");
    expect(msg).toContain("pm path android (exit 0): package:/system/framework/framework-res.apk");
    expect(msg).toContain("ping -c 1 -W 2 dns.google (exit 1): ping: sendmsg: Network is unreachable");
  });

  test("Phone.boot() and Phone.maestro() dismiss System UI ANR dialogs automatically", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".maestro"), { recursive: true });
    writeFileSync(join(root, ".maestro/smoke.yaml"), "appId: ${APP_ID}\n");

    let uiCall = 0;
    const fake = fakePhoneProvider({
      uiXml: () => {
        uiCall += 1;
        if (uiCall === 1 || uiCall === 3) {
          return '<hierarchy><node text="System UI isn&apos;t responding" bounds="[0,0][100,50]" /><node text="Wait" bounds="[100,200][300,260]" /></hierarchy>';
        }
        return '<hierarchy><node text="Home" bounds="[0,0][100,100]" /></hierarchy>';
      },
    });
    const machine = new Machine(fake.provider, "phone-vm-1", true);
    const phone = new Phone(
      machine,
      { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 }, quickBoot: false },
      makeCtx(root),
    );

    await phone.boot();
    expect(fake.events.filter((e) => e === "adb:tap")).toHaveLength(1);
    expect(fake.scripts.some((s) => s.includes("input tap 200 230"))).toBe(true);

    await phone.maestro(".maestro/smoke.yaml");
    expect(fake.events.filter((e) => e === "adb:tap")).toHaveLength(2);
    const secondTapIdx = fake.events.lastIndexOf("adb:tap");
    const jobStartIdx = fake.events.indexOf("job:start");
    expect(secondTapIdx).toBeLessThan(jobStartIdx);
  });
});

describe("Phone generic primitives (install, open, logcat, act outputs)", () => {
  test("install uploads APK to a unique remote path, runs adb install -r, cleans up only that path, and fails on adb Failure output", async () => {
    const root = tempDir();
    const apkA = join(root, "a.apk");
    const apkB = join(root, "b.apk");
    writeFileSync(apkA, "fake-apk-a");
    writeFileSync(apkB, "fake-apk-b");
    const fake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("adb install -r")) return { code: 0, stdout: "Performing Streamed Install\nSuccess\n", stderr: "", timedOut: false };
        return undefined;
      },
    });
    const phone = new Phone(new Machine(fake.provider, "phone-vm-1", true), { machine: { provider: fake.provider, from: "snap", lifetimeMinutes: 15 } }, makeCtx(root));
    await Promise.all([phone.install(apkA), phone.install(apkB)]);
    const installPaths = fake.scripts
      .map((s) => s.match(/adb install -r (\/tmp\/agenthaul-install-[0-9a-f-]+\.apk)/)?.[1])
      .filter((p): p is string => Boolean(p));
    expect(installPaths).toHaveLength(2);
    expect(new Set(installPaths).size).toBe(2);
    for (const remote of installPaths) {
      expect(fake.scripts.some((s) => s.includes(`rm -f ${remote}`))).toBe(true);
    }

    const failFake = fakePhoneProvider({
      onExec: (_id, script) => {
        if (script.includes("adb install -r")) return { code: 0, stdout: "Failure [INSTALL_FAILED_INVALID_APK]\n", stderr: "", timedOut: false };
        return undefined;
      },
    });
    const failPhone = new Phone(new Machine(failFake.provider, "phone-vm-2", true), { machine: { provider: failFake.provider, from: "snap", lifetimeMinutes: 15 } }, makeCtx(root));
    await expect(failPhone.install(apkA)).rejects.toThrow(/INSTALL_FAILED_INVALID_APK/);
    const failRemote = failFake.scripts
      .map((s) => s.match(/adb install -r (\/tmp\/agenthaul-install-[0-9a-f-]+\.apk)/)?.[1])
      .find((p): p is string => Boolean(p));
    expect(failRemote).toBeDefined();
    expect(failFake.scripts.some((s) => s.includes(`rm -f ${failRemote}`))).toBe(true);
  });

  test("open launches packages/components directly and avoids Expo Go for generic URLs", async () => {
    const root = tempDir();
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local", false);
    const phone = new Phone(machine, { machine: { provider: localProvider(home), from: "x", lifetimeMinutes: 10 } }, makeCtx(root));
    const calls: (readonly string[])[] = [];
    phone.adbRun = async (args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: "ok\n", stderr: "", output: "ok\n" };
    };

    await phone.open("com.example.app");
    await phone.open("com.example.app/.MainActivity");
    await phone.open("com.example.app/.Outer$Inner");
    await phone.open("https://example.com/item");
    await phone.open("tel:+15550100", "");
    await phone.open("exp://u.expo.dev/test");
    await phone.open("myapp://screen", "com.custom.pkg");

    expect(calls).toEqual([
      ["shell", "am", "force-stop", "com.example.app"],
      ["shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"],
      ["shell", "am", "force-stop", "com.example.app"],
      ["shell", "am", "start", "-n", "com.example.app/.MainActivity"],
      ["shell", "am", "force-stop", "com.example.app"],
      ["shell", "am", "start", "-n", "'com.example.app/.Outer$Inner'"],
      ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "https://example.com/item"],
      ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "tel:+15550100"],
      ["shell", "am", "force-stop", "host.exp.exponent"],
      ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "exp://u.expo.dev/test", "host.exp.exponent"],
      ["shell", "am", "force-stop", "com.custom.pkg"],
      ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "myapp://screen", "com.custom.pkg"],
    ]);
  });

  test("logcat respects config logcatFilter, per-call filter, and empty unfiltered mode; act returns adb outputs", async () => {
    const root = tempDir();
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local", false);
    const phone = new Phone(
      machine,
      { machine: { provider: localProvider(home), from: "x", lifetimeMinutes: 10 }, logcatFilter: "Flutter:V" },
      makeCtx(root),
    );
    const calls: (readonly string[])[] = [];
    phone.adbRun = async (args) => {
      calls.push(args);
      if (args[0] === "logcat") return { ok: true, code: 0, stdout: "E/Flutter: clean\n", stderr: "", output: "E/Flutter: clean\n" };
      if (args[0] === "shell" && args[1] === "pm") return { ok: true, code: 0, stdout: "package:com.example.app\n", stderr: "", output: "package:com.example.app\n" };
      return { ok: true, code: 0, stdout: "<hierarchy></hierarchy>", stderr: "", output: "<hierarchy></hierarchy>" };
    };

    await phone.logcat([]);
    await phone.logcat([], "CustomTag:E");
    await phone.logcat([], "");
    expect(calls[0]).toEqual(["logcat", "-d", "-s", "Flutter:V"]);
    expect(calls[1]).toEqual(["logcat", "-d", "-s", "CustomTag:E"]);
    expect(calls[2]).toEqual(["logcat", "-d"]);

    const actResult = await phone.act([{ action: "open", app: "com.example.app" }, { action: "adb", args: ["shell", "pm", "list", "packages"] }]);
    expect(actResult.outputs).toEqual(["package:com.example.app\n"]);

    phone.adbRun = async () => ({ ok: false, code: 1, stdout: "", stderr: "Invalid filter expression 'MyApp:Q'\n", output: "Invalid filter expression 'MyApp:Q'\n" });
    await expect(phone.logcat(["FATAL"], "MyApp:Q")).rejects.toThrow(/Could not read logcat: Invalid filter expression/);
  });
});
