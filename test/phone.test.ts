import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Machine } from "../src/core/machine.js";
import { anrButton, decode, findNode, formatNodes, parseUiDump, splitAt } from "../src/presets/phone/ui.js";
import { asUser, packFlows, Phone } from "../src/presets/phone/index.js";
import { localProvider, tempDir } from "./helpers.js";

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
  test("ANR dialog: Wait before Close app", () => {
    const anr = parseUiDump(
      [node('text="App isn&apos;t responding" bounds="[0,0][10,10]"'), node('text="Close app" bounds="[0,20][10,30]"'), node('text="Wait" bounds="[0,40][10,50]"')].join(""),
    );
    expect(anrButton(anr)?.label).toBe("Wait");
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
