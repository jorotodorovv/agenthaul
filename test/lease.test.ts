import { describe, expect, test } from "bun:test";
import { readFileSync, utimesSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { renewScript, releaseScript, takeLease, tryScript, STALE_LEASE_SECONDS, STALE_TICKET_SECONDS } from "../src/core/lease.js";
import { Machine } from "../src/core/machine.js";
import { observer } from "../src/core/telemetry.js";
import { createMcpServer } from "../src/mcp/server.js";
import { makeCtx } from "../src/config.js";
import { bashAt, connectMcp, gitRepo, localProvider, tempDir } from "./helpers.js";

// The queue's scripts run under real bash and flock here, with a temp HOME standing in for the machine.
const attempt = (home: string, ticket: string, token: string) => bashAt(home, tryScript("q", ticket, token, 60)).stdout.trim();
const release = (home: string, ticket: string, token: string) => bashAt(home, releaseScript("q", ticket, token));

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("machine queue", () => {
  test("first come, first served", () => {
    const home = tempDir();
    expect(attempt(home, "1000-a", "a")).toBe("acquired");
    expect(attempt(home, "2000-b", "b")).toBe("wait 1");
    expect(attempt(home, "3000-c", "c")).toBe("wait 2");
    release(home, "1000-a", "a");
    // c polls first but b is older: c keeps waiting, then b takes it.
    expect(attempt(home, "3000-c", "c")).toBe("wait 1");
    expect(attempt(home, "2000-b", "b")).toBe("acquired");
    release(home, "2000-b", "b");
    expect(attempt(home, "3000-c", "c")).toBe("acquired");
  });

  test("an expired lease stops blocking", () => {
    const home = tempDir();
    expect(attempt(home, "1000-a", "a")).toBe("acquired");
    const dir = join(home, ".agenthaul/lease/q");
    writeFileSync(join(dir, "lease"), `${Math.floor(Date.now() / 1000) - 1} a\n`);
    expect(attempt(home, "2000-b", "b")).toBe("acquired");
  });

  test("a waiter that stopped refreshing its ticket is dropped", () => {
    const home = tempDir();
    const dir = join(home, ".agenthaul/lease/q/queue");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0001-dead"), "");
    const old = Date.now() / 1000 - STALE_TICKET_SECONDS - 10;
    utimesSync(join(dir, "0001-dead"), old, old);
    expect(attempt(home, "2000-b", "b")).toBe("acquired");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("release only drops its own lease", () => {
    const home = tempDir();
    expect(attempt(home, "1000-a", "a")).toBe("acquired");
    release(home, "9999-x", "x");
    expect(attempt(home, "2000-b", "b")).toBe("wait 1");
  });

  test("release before the queue exists is harmless", () => {
    expect(release(tempDir(), "1-a", "a").code).toBe(0);
  });

  test("takeLease emits released only after remote release succeeds", async () => {
    const events: string[] = [];
    const runObserver = {
      signal: new AbortController().signal,
      admit() {},
      machine() {},
      sync() {},
      lease(state: string) {
        events.push(`lease:${state}`);
      },
      line(stream: string, message: string) {
        events.push(`${stream}:${message}`);
      },
    };
    const fakeMachine = (shImpl: () => Promise<{ ok: boolean }>) =>
      ({
        id: "m1",
        must: async () => "acquired\n",
        sh: async () => {
          events.push("sh:release");
          return shImpl();
        },
      }) as unknown as Machine;

    await observer.run(runObserver, async () => {
      const leaseOk = await takeLease(fakeMachine(async () => ({ ok: true })), "q", { leaseMinutes: 5 });
      await leaseOk.release();
    });
    expect(events).toEqual([
      "lease:acquired",
      "stage:Machine lease acquired",
      "stage:Releasing machine lease",
      "sh:release",
      "lease:released",
    ]);

    events.length = 0;
    await observer.run(runObserver, async () => {
      const leaseFail = await takeLease(fakeMachine(async () => ({ ok: false })), "q", { leaseMinutes: 5 });
      await leaseFail.release();
    });
    expect(events).not.toContain("lease:released");

    events.length = 0;
    await observer.run(runObserver, async () => {
      const leaseReject = await takeLease(
        fakeMachine(async () => {
          throw new Error("network down");
        }),
        "q",
        { leaseMinutes: 5 },
      );
      await leaseReject.release();
    });
    expect(events).not.toContain("lease:released");
  });

  test("renewScript extends only the owning lease and never recreates a released lease", () => {
    const home = tempDir();
    expect(attempt(home, "1000-a", "a")).toBe("acquired");
    const leaseFile = join(home, ".agenthaul/lease/q/lease");
    writeFileSync(leaseFile, `${Math.floor(Date.now() / 1000) + 5} a\n`);

    // Wrong owner cannot renew.
    expect(bashAt(home, renewScript("q", "other", 120)).code).toBe(0);
    const afterOther = Number(readFileSync(leaseFile, "utf8").trim().split(/\s+/)[0]);
    expect(afterOther).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 10);

    // Matching owner renews cleanly.
    const renewOk = bashAt(home, renewScript("q", "a", 120));
    expect(renewOk.code).toBe(0);
    expect(renewOk.stdout.trim()).toBe("renewed");
    const afterOwner = Number(readFileSync(leaseFile, "utf8").trim().split(/\s+/)[0]);
    expect(afterOwner).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 100);

    // After release, a late renew reports lost and does NOT recreate the lease file.
    release(home, "1000-a", "a");
    const renewLost = bashAt(home, renewScript("q", "a", 120));
    expect(renewLost.code).toBe(0);
    expect(renewLost.stdout.trim()).toBe("lost");
    expect(attempt(home, "2000-b", "b")).toBe("acquired");
  });

  test("takeLease uses short heartbeat TTL, renews while held, and stops polling + removes ticket immediately on abort", async () => {
    const home = tempDir();
    const provider = localProvider(home);
    const machine = new Machine(provider, "local-q", false);

    // 1. Holder A acquires with a short 2s heartbeat TTL and max lease 1 minute.
    const leaseA = await takeLease(machine, "q-hb", { leaseMinutes: 1, heartbeatSeconds: 2 });
    const ac = new AbortController();
    let waiter: Promise<unknown> | undefined;
    try {
      const leaseFile = join(home, ".agenthaul/lease/q-hb/lease");
      const initialExp = Number(readFileSync(leaseFile, "utf8").trim().split(/\s+/)[0]);
      expect(initialExp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 5);

      // 2. Waiter B queues behind A, reports progress, and then aborts via signal.
      const progress: string[] = [];
      waiter = takeLease(machine, "q-hb", {
        leaseMinutes: 5,
        pollMs: 50,
        signal: ac.signal,
        onProgress: (msg) => progress.push(msg),
      });

      await waitUntil(() => progress.includes("Waiting for machine local-q: 1 run(s) ahead in the queue."));
      const queueDir = join(home, ".agenthaul/lease/q-hb/queue");
      expect(readdirSync(queueDir)).toHaveLength(1);

      // Cancel B: must reject immediately, stop polling, and delete its ticket!
      ac.abort("cancelled");
      await expect(waiter).rejects.toThrow();
      expect(readdirSync(queueDir)).toEqual([]);

      // Confirm B does NOT re-create its ticket on subsequent ticks (no zombie poll loop!).
      await new Promise((r) => setTimeout(r, 150));
      expect(readdirSync(queueDir)).toEqual([]);

      // 3. Confirm A's heartbeat renews the lease while held (~666ms interval for 2s TTL).
      await waitUntil(() => Number(readFileSync(leaseFile, "utf8").trim().split(/\s+/)[0]) > initialExp, 4_000);
      expect(STALE_LEASE_SECONDS).toBe(90);
    } finally {
      ac.abort();
      await waiter?.catch(() => undefined);
      await leaseA.release();
    }
  });

  test("MCP agenthaul_check surfaces queue wait stage and stops polling when cancelled", async () => {
    const home = tempDir();
    const repo = gitRepo({ "README.md": "hi\n" });
    const provider = localProvider(home);
    // Hold the machine queue with an active external lease.
    expect(bashAt(home, tryScript("machine", "1000-blocker", "blocker", 120)).stdout.trim()).toBe("acquired");

    const server = createMcpServer(
      {
        check: {
          machine: { provider, persistent: { id: "local" } },
          steps: { ok: "echo ok" },
        },
      },
      makeCtx(repo),
      { handleSignals: false },
    );
    const client = await connectMcp(server);
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: args });
        const block = res.content[0];
        if (block?.type !== "text") throw new Error("Expected text block");
        return JSON.parse(block.text) as Record<string, unknown>;
      };

      const started = await call("agenthaul_check", { async: true });
      const jobId = String(started.jobId);
      // Wait for takeLease to hit the queue and emit progress.
      let status: Record<string, unknown> = {};
      await waitUntil(async () => {
        status = await call("agenthaul_job", { action: "wait", id: jobId, waitSeconds: 0 });
        return String(status.stage ?? "").includes("Waiting for machine local: 1 run(s) ahead in the queue.");
      });
      expect(String(status.stage)).toContain("Waiting for machine local: 1 run(s) ahead in the queue.");

      // Cancel the queued check -> ticket must be removed and never reappear!
      await call("agenthaul_job", { action: "cancel", id: jobId });
      await call("agenthaul_job", { action: "wait", id: jobId, waitSeconds: 2 });
      const queueDir = join(home, ".agenthaul/lease/machine/queue");
      expect(readdirSync(queueDir)).toEqual([]);
      await new Promise((r) => setTimeout(r, 200));
      expect(readdirSync(queueDir)).toEqual([]);
    } finally {
      await client.close();
      await server.cleanup();
    }
  });

  test("Machine.job aborts polling and kills the remote job when options.signal aborts", async () => {
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local", false);
    const ac = new AbortController();
    const jobsDir = join(home, ".agenthaul/jobs");
    let started = false;
    const pending = machine.job("echo started; sleep 30", {
      name: "abort-test",
      signal: ac.signal,
      onLine: (line) => {
        if (line === "started") started = true;
      },
    });
    await waitUntil(() => started);
    ac.abort("stop now");
    await expect(pending).rejects.toThrow(/stop now/);
    expect(readdirSync(jobsDir)).toEqual([]);
  });

  test("takeLease releases acquired lease and queue ticket if onProgress throws", async () => {
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local-cb", false);

    // 1. Throwing onProgress after acquire must release the lease immediately.
    await expect(
      takeLease(machine, "q-cb", {
        leaseMinutes: 5,
        heartbeatSeconds: 2,
        onProgress: () => {
          throw new Error("callback boom");
        },
      }),
    ).rejects.toThrow(/callback boom/);
    // Another caller can acquire immediately because the lease was released.
    const holder = await takeLease(machine, "q-cb", { leaseMinutes: 5, heartbeatSeconds: 2 });
    try {
      // 2. Throwing onProgress while queued must remove the queue ticket immediately.
      await expect(
        takeLease(machine, "q-cb", {
          leaseMinutes: 5,
          pollMs: 50,
          onProgress: () => {
            throw new Error("queued callback boom");
          },
        }),
      ).rejects.toThrow(/queued callback boom/);
      expect(readdirSync(join(home, ".agenthaul/lease/q-cb/queue"))).toEqual([]);
    } finally {
      await holder.release();
    }
  });

  test("expired lease fences and kills previous owner's detached job before admitting successor, and heartbeat aborts lease.signal on loss", async () => {
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local-fence", false);

    const leaseA = await takeLease(machine, "q-fence", { leaseMinutes: 5, heartbeatSeconds: 2 });
    let jobStarted = false;
    const jobA = machine.job("echo fence-started; sleep 30", {
      name: "fenced-job",
      lease: { name: leaseA.name, token: leaseA.token },
      signal: leaseA.signal,
      onLine: (line) => {
        if (line === "fence-started") jobStarted = true;
      },
    });
    try {
      await waitUntil(() => jobStarted);
      const pidFiles = readdirSync(join(home, ".agenthaul/lease/q-fence/pids"));
      expect(pidFiles.length).toBe(1);
      const jobPid = Number(readFileSync(join(home, ".agenthaul/lease/q-fence/pids", pidFiles[0]!), "utf8").trim().split(/\s+/)[1]);
      expect(Number.isInteger(jobPid) && jobPid > 0).toBe(true);

      // Simulate lease A expiring while client A is still alive (or dead) -> successor B takes over!
      writeFileSync(join(home, ".agenthaul/lease/q-fence/lease"), `${Math.floor(Date.now() / 1000) - 1} ${leaseA.token}\n`);
      const leaseB = await takeLease(machine, "q-fence", { leaseMinutes: 5, heartbeatSeconds: 10 });
      try {
        // tryScript must have killed job A's process group synchronously before granting lease B!
        let stillAlive = true;
        try {
          process.kill(-jobPid, 0);
        } catch {
          stillAlive = false;
        }
        expect(stillAlive).toBe(false);
        // Client A's heartbeat detects lease loss and aborts leaseA.signal, and jobA ends (either killed remotely or aborted).
        await waitUntil(() => leaseA.signal.aborted, 3_000);
        expect(String(leaseA.signal.reason)).toMatch(/Lost machine lease/);
        const outcome = await jobA.then(
          (r) => ({ kind: "result" as const, code: r.code }),
          (e) => ({ kind: "error" as const, message: String(e) }),
        );
        if (outcome.kind === "result") {
          expect(outcome.code).toBeNull();
        } else {
          expect(outcome.message).toMatch(/Lost machine lease/);
        }
        // Any late fenced job attempted with leaseA's old token is rejected before starting.
        await expect(
          machine.job("echo should-not-run", {
            name: "late-fenced-job",
            lease: { name: leaseA.name, token: leaseA.token },
          }),
        ).rejects.toThrow(/Machine lease lost before starting job/);
      } finally {
        await leaseB.release();
      }
    } finally {
      await leaseA.release();
      await jobA.catch(() => undefined);
    }
  });

  test("fenced job retains PID record and watchdog after main script exits while background child survives, and successor kills it", async () => {
    const home = tempDir();
    const machine = new Machine(localProvider(home), "local-bg", false);
    const childPidFile = join(home, "bg-child.pid");

    const leaseA = await takeLease(machine, "q-bg", { leaseMinutes: 5, heartbeatSeconds: 10 });
    let childPid = 0;
    try {
      const res = await machine.job(`sleep 300 & echo $! > ${JSON.stringify(childPidFile)}; echo main-done`, {
        name: "bg-child-job",
        lease: { name: leaseA.name, token: leaseA.token },
        signal: leaseA.signal,
      });
      expect(res.code).toBe(0);

      childPid = Number(readFileSync(childPidFile, "utf8").trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      // Background child is still alive after main script exited, so PID record must remain retained!
      expect(() => process.kill(childPid, 0)).not.toThrow();
      const pidFiles = readdirSync(join(home, ".agenthaul/lease/q-bg/pids"));
      expect(pidFiles.length).toBe(1);

      // Expire lease A -> successor B acquires and MUST kill the lingering background child before entering!
      writeFileSync(join(home, ".agenthaul/lease/q-bg/lease"), `${Math.floor(Date.now() / 1000) - 1} ${leaseA.token}\n`);
      const leaseB = await takeLease(machine, "q-bg", { leaseMinutes: 5, heartbeatSeconds: 10 });
      try {
        let childAlive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          childAlive = false;
        }
        expect(childAlive).toBe(false);
        expect(readdirSync(join(home, ".agenthaul/lease/q-bg/pids"))).toEqual([]);
      } finally {
        await leaseB.release();
      }
    } finally {
      if (childPid > 0) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {}
      }
      await leaseA.release();
    }
  });
});
