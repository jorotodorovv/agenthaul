import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { acquire, Machine } from "../src/core/machine.js";
import { parsePoll, pollScript, startScript, LineSplitter, POLL_CHUNK_BYTES } from "../src/core/jobs.js";
import { bashAt, localProvider, tempDir } from "./helpers.js";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("job protocol", () => {
  test("start, poll to the end, and parse", async () => {
    const home = tempDir();
    const start = bashAt(home, startScript("t1", 'echo "a b"; echo oops >&2; exit 4'));
    expect(start.code).toBe(0);
    expect(Number(start.stdout.trim())).toBeGreaterThan(0);
    await wait(300);
    const poll = parsePoll(bashAt(home, pollScript("t1", 0, 0, 2)).stdout);
    expect(poll).toMatchObject({ kind: "state", exit: 4, outSize: 4, errSize: 5, alive: true });
    if (poll.kind !== "state") throw new Error("unreachable");
    expect(new TextDecoder().decode(poll.out)).toBe("a b\n");
    expect(new TextDecoder().decode(poll.err)).toBe("oops\n");
    const again = parsePoll(bashAt(home, pollScript("t1", 4, 5, 0)).stdout);
    expect(again).toMatchObject({ exit: 4, out: new Uint8Array(), err: new Uint8Array() });
  });

  test("a missing job and garbled answers", () => {
    const home = tempDir();
    expect(parsePoll(bashAt(home, pollScript("nope", 0, 0, 0)).stdout)).toEqual({ kind: "missing" });
    expect(() => parsePoll("bash: command not found")).toThrow(/Unexpected job poll/);
    expect(() => startScript("../evil", "true")).toThrow(/Invalid job id/);
  });

  test("a job killed without an exit code reads as gone", async () => {
    const home = tempDir();
    const pid = Number(bashAt(home, startScript("t2", "sleep 30")).stdout.trim());
    process.kill(-pid, "SIGKILL");
    await wait(200);
    expect(parsePoll(bashAt(home, pollScript("t2", 0, 0, 1)).stdout)).toMatchObject({ exit: undefined, alive: false });
  });

  test("line splitting across chunks and a final partial line", () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l));
    const bytes = new TextEncoder().encode("héllo\r\nwor");
    s.push(bytes.subarray(0, 2)); // splits the é
    s.push(bytes.subarray(2));
    s.push(new TextEncoder().encode("ld\nlast"));
    s.end();
    expect(lines).toEqual(["héllo", "world", "last"]);
  });
});

describe("Machine on a local provider", () => {
  test("job streams lines, separates streams, returns the code and cleans up", async () => {
    const home = tempDir();
    const m = new Machine(localProvider(home), "local", false);
    const lines: string[] = [];
    const r = await m.job("echo one; sleep 1; echo two; echo bad >&2; exit 2", { onLine: (l) => lines.push(l), cwd: home, env: { X: "y" } });
    expect(r).toEqual({ code: 2, timedOut: false, stdout: "one\ntwo\n", stderr: "bad\n" });
    expect(lines).toContain("one");
    expect(lines).toContain("two");
    expect(readdirSync(join(home, ".agenthaul/jobs"))).toEqual([]);
  });

  test("job output bigger than one poll arrives whole", async () => {
    const home = tempDir();
    const m = new Machine(localProvider(home), "local", false);
    const count = Math.ceil((POLL_CHUNK_BYTES * 2.5) / 20);
    const r = await m.job(`seq -f 'row %015g' 1 ${count}`, { timeoutMs: 60_000 });
    expect(r.stdout.length).toBe(count * 20);
  }, 30_000);

  test("job timeout kills the whole process group", async () => {
    const home = tempDir();
    const m = new Machine(localProvider(home), "local", false);
    const r = await m.job(`(sleep 3; touch "$HOME/late") & echo started; sleep 30`, { timeoutMs: 1_500 });
    expect(r).toMatchObject({ code: null, timedOut: true });
    expect(r.stdout).toBe("started\n");
    await wait(3_500);
    expect(existsSync(join(home, "late"))).toBe(false);
  }, 20_000);

  test("sh runs inline under the cap and as a job above it", async () => {
    const home = tempDir();
    const m = new Machine(localProvider(home, 5_000), "local", false);
    expect(await m.sh('echo "$PWD $V"', { cwd: "/tmp", env: { V: "v" } })).toMatchObject({ ok: true, stdout: "/tmp v\n" });
    const long = await m.sh("echo out; echo err >&2; exit 1", { timeoutMs: 60_000 });
    expect(long).toEqual({ ok: false, code: 1, stdout: "out\n", stderr: "err\n", output: "out\nerr\n", timedOut: false });
    expect(existsSync(join(home, ".agenthaul/jobs"))).toBe(true);
    await expect(m.must("exit 3")).rejects.toThrow(/exited 3/);
  });

  test("acquire wakes a sleeping persistent machine and creates ephemeral ones", async () => {
    const home = tempDir();
    const woken: string[] = [];
    const base = localProvider(home);
    const provider = { ...base, lookup: async () => ({ id: "local", state: "paused" as const }), wake: async (id: string) => void woken.push(id) };
    const m = await acquire({ provider, persistent: { name: "box" } }, "check");
    expect([m.id, m.owned, woken]).toEqual(["local", false, ["local"]]);
    const e = await acquire({ provider: base, lifetimeMinutes: 5 }, "run");
    expect(e.owned).toBe(true);
    await expect(acquire({ provider: base, persistent: {} }, "check")).rejects.toThrow(/id or a name/);
  });
});
