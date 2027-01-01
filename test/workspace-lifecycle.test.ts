import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx, validateConfig } from "../src/config.js";
import { takeLease } from "../src/core/lease.js";
import { acquire, Machine } from "../src/core/machine.js";
import type { ListedMachine, MachineState } from "../src/core/provider.js";
import { reap, specsFromConfig } from "../src/core/reaper.js";
import { createMcpServer } from "../src/mcp/server.js";
import { MACHINE_QUEUE } from "../src/presets/check.js";
import { workspace, type WorkspaceConfig } from "../src/presets/workspace.js";
import { connectMcp, localProvider, tempDir } from "./helpers.js";

function fixture(initial: MachineState = "running") {
  const home = tempDir();
  const provider = localProvider(home);
  let state = initial;
  const calls: string[] = [];
  provider.lookup = async () => ({ id: "local", state });
  provider.wake = async id => { calls.push("wake " + id); state = "running"; };
  provider.suspend = async id => { calls.push("suspend " + id); state = "paused"; };
  const config: WorkspaceConfig = {
    machine: { provider, persistent: { name: "dev" } },
    idleCheck: "echo idle",
    idleSeconds: 1,
  };
  return { config, home, calls, provider, getState: () => state, setState: (s: MachineState) => { state = s; } };
}

test("workspace requires a named or identified persistent machine and validates optional idle settings", () => {
  const { config, provider } = fixture();
  expect(specsFromConfig(validateConfig({ workspace: config }))).toEqual([]);
  for (const invalid of [{ machine: { provider } }, { idleCheck: "" }, { idleSeconds: -1 }, { timeoutMinutes: 0 }]) {
    expect(() => validateConfig({ workspace: { ...config, ...invalid } })).toThrow();
  }
});

test("workspace-only config never grants reap authority, while shared-provider reap still protects the workspace", async () => {
  const { config, home, provider } = fixture();
  const destroyed: string[] = [];
  let listed = 0;
  const machines: ListedMachine[] = [
    { id: "local", name: "dev", state: "running", labels: { agenthaul: "workspace" }, expiresAt: "2020-01-01T00:00:00.000Z" },
    { id: "other-expired", state: "running", labels: { agenthaul: "run" }, expiresAt: "2020-01-01T00:00:00.000Z" },
    { id: "other-active", state: "running", labels: { agenthaul: "check" }, expiresAt: "2099-01-01T00:00:00.000Z" },
  ];
  provider.list = async () => { listed++; return machines; };
  provider.destroy = async id => { destroyed.push(id); };

  // Workspace-only config must not sweep providers or expose agenthaul_reap / agenthaul_usage in MCP.
  const wsOnlyReap = await reap({ workspace: config }, { all: true, ledgerPath: join(home, "usage.jsonl") });
  expect([listed, wsOnlyReap.machines, wsOnlyReap.deleted, destroyed]).toEqual([0, [], [], []]);
  const client = await connectMcp(createMcpServer({ workspace: config }, makeCtx(home)));
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain("agenthaul_workspace");
    expect(names).toContain("agenthaul_job");
    expect(names).not.toContain("agenthaul_reap");
    expect(names).not.toContain("agenthaul_usage");
  } finally {
    await client.close();
  }

  // When check also uses the same provider, reap sweeps it while protecting the workspace machine.
  const sharedReap = await reap(
    {
      workspace: config,
      check: { machine: { provider }, steps: { t: "true" } },
    },
    { all: true, ledgerPath: join(home, "usage.jsonl") },
  );
  expect(listed).toBe(1);
  expect(sharedReap.machines.find(m => m.id === "local")).toMatchObject({ persistent: true, eligible: false });
  expect(destroyed).toEqual(["other-expired", "other-active"]);
});

test("status and repeated suspension never wake a machine, and up is idempotent", async () => {
  const { config, calls } = fixture("paused");
  expect((await workspace(config, "status")).state).toBe("paused");
  await workspace(config, "suspend");
  await workspace(config, "watch");
  expect(calls).toEqual([]);
  await workspace(config, "up");
  await workspace(config, "up");
  expect((await workspace(config, "suspend")).state).toBe("paused");
  expect(calls).toEqual(["wake local", "suspend local"]);
});

test("busy, failed, malformed, cancelled and unsupported checks fail closed", async () => {
  const { config, provider, calls } = fixture();
  for (const idleCheck of ["echo busy", "echo idle; exit 1", "false | echo idle", "echo unknown", "true"]) {
    await expect(workspace({ ...config, idleCheck }, "suspend")).rejects.toThrow(/Refusing/);
  }
  const controller = new AbortController();
  await expect(workspace(config, "watch", controller.signal, () => controller.abort())).rejects.toThrow();
  await expect(workspace({ ...config, timeoutMinutes: 0.0005 }, "watch")).rejects.toThrow(/timed out/);
  delete provider.suspend;
  await expect(workspace(config, "suspend")).rejects.toThrow(/does not support/);
  expect(calls).toEqual([]);
});

test("a lease, queued run, or live fenced process group prevents suspension even when the idle check would pass", async () => {
  const { home, config, calls } = fixture();
  const dir = join(home, ".agenthaul/lease/machine");
  mkdirSync(join(dir, "queue"), { recursive: true });
  mkdirSync(join(dir, "pids"), { recursive: true });
  writeFileSync(join(dir, "lease"), "9999999999 holder\n");
  await expect(workspace(config, "suspend")).rejects.toThrow(/busy/);
  writeFileSync(join(dir, "lease"), "1 expired\n");
  writeFileSync(join(dir, "queue", "ticket"), "");
  await expect(workspace(config, "suspend")).rejects.toThrow(/busy/);
  writeFileSync(join(dir, "queue", "ticket"), "");

  // Remove the ticket and place a live fenced process group under an expired lease.
  const { unlinkSync } = await import("node:fs");
  unlinkSync(join(dir, "queue", "ticket"));
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    expect(child.pid).toBeNumber();
    writeFileSync(join(dir, "pids", "job-1"), `expired ${child.pid}\n`);
    await expect(workspace({ machine: config.machine }, "suspend")).rejects.toThrow(/busy/);
    expect(calls).toEqual([]);
  } finally {
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
  }

  // Once the fenced process group exits, suspension succeeds.
  expect((await workspace({ machine: config.machine }, "suspend")).state).toBe("paused");
  expect(calls).toEqual(["suspend local"]);
});

test("a run arriving during a slow idle probe is held by the reservation and aborts suspension", async () => {
  const { config, provider, calls } = fixture();
  const slowProbe = { ...config, idleCheck: "sleep 0.35; echo idle" };
  let acquiredAt: number | undefined;

  const suspendPromise = workspace(slowProbe, "suspend");
  await Bun.sleep(60);
  const leasePromise = takeLease(new Machine(provider, "local", false), MACHINE_QUEUE, {
    leaseMinutes: 5,
    pollMs: 25,
  }).then(lease => {
    acquiredAt = performance.now();
    return lease;
  });

  await expect(suspendPromise).rejects.toThrow(/busy/);
  const lease = await leasePromise;
  try {
    expect(acquiredAt).toBeDefined();
    expect(calls).toEqual([]);
  } finally {
    await lease.release();
  }
});

test("takeLease waits for an in-flight suspension to settle, wakes the VM, and acquires cleanly", async () => {
  const { config, provider, calls, setState } = fixture();
  let releaseSuspend!: () => void;
  let suspendEntered!: () => void;
  const entered = new Promise<void>(r => { suspendEntered = r; });
  provider.suspend = async id => {
    calls.push("suspend " + id);
    suspendEntered();
    await new Promise<void>(r => { releaseSuspend = r; });
    setState("paused");
  };
  let wakeAttempts = 0;
  let releaseWake!: () => void;
  const allowWake = new Promise<void>(r => { releaseWake = r; });
  const baseWake = provider.wake;
  provider.wake = async id => {
    wakeAttempts += 1;
    await allowWake;
    await baseWake(id);
  };

  const suspendPromise = workspace({ machine: config.machine }, "suspend");
  await entered;

  let acquired = false;
  const leasePromise = takeLease(new Machine(provider, "local", false), MACHINE_QUEUE, {
    leaseMinutes: 5,
    pollMs: 25,
  }).then(lease => {
    acquired = true;
    return lease;
  });

  // While provider.suspend is still in flight, takeLease must not acquire.
  await Bun.sleep(80);
  expect(acquired).toBe(false);
  expect(wakeAttempts).toBe(0);

  try {
    releaseSuspend();
    expect((await suspendPromise).state).toBe("paused");
  } finally {
    releaseWake();
  }
  const lease = await leasePromise;
  try {
    expect(acquired).toBe(true);
    expect(wakeAttempts).toBe(1);
    expect(calls).toEqual(["suspend local", "wake local"]);
  } finally {
    await lease.release();
  }
});

test("failed provider.suspend clears its reservation so waiting runs acquire without waking", async () => {
  const { config, home, provider, calls } = fixture();
  let failSuspend!: () => void;
  let suspendEntered!: () => void;
  const entered = new Promise<void>(r => { suspendEntered = r; });
  provider.suspend = async id => {
    calls.push("suspend " + id);
    suspendEntered();
    await new Promise<void>(r => { failSuspend = r; });
    throw new Error("provider suspend failed");
  };

  const suspendPromise = workspace({ machine: config.machine }, "suspend");
  await entered;

  const leasePromise = takeLease(new Machine(provider, "local", false), MACHINE_QUEUE, {
    leaseMinutes: 5,
    pollMs: 25,
  });
  await Bun.sleep(60);

  failSuspend();
  await expect(suspendPromise).rejects.toThrow(/provider suspend failed/);
  const lease = await leasePromise;
  try {
    expect(existsSync(join(home, ".agenthaul/lease/machine/suspend"))).toBe(false);
    expect(calls).toEqual(["suspend local"]);
  } finally {
    await lease.release();
  }
});

test("workspace up waits for an in-flight suspension and wakes the VM, and acquire clears stale reservations on wake", async () => {
  const { config, provider, calls, setState } = fixture();
  let finishSuspend!: () => void;
  let suspendEntered!: () => void;
  const entered = new Promise<void>(r => { suspendEntered = r; });
  provider.suspend = async id => {
    calls.push("suspend " + id);
    suspendEntered();
    await new Promise<void>(r => { finishSuspend = r; });
    setState("paused");
  };

  const suspendPromise = workspace({ machine: config.machine }, "suspend");
  await entered;

  const upPromise = workspace(config, "up");
  await Bun.sleep(60);
  finishSuspend();
  await suspendPromise;
  expect((await upPromise).state).toBe("running");
  expect(calls).toEqual(["suspend local", "wake local"]);

  // Suspend again cleanly, then verify acquire + takeLease wakes and clears the stale reservation immediately.
  provider.suspend = async id => { calls.push("suspend " + id); setState("paused"); };
  await workspace({ machine: config.machine }, "suspend");
  const machine = await acquire(config.machine, "check");
  expect(machine.woke).toBe(true);
  const lease = await takeLease(machine, MACHINE_QUEUE, { leaseMinutes: 5, pollMs: 25 });
  await lease.release();
  await machine.close();
});

test("cross-host wake race: woken machine preserves an unknown remote suspension reservation until it settles", async () => {
  const { config, home, calls, setState } = fixture("paused");

  // 1. Acquire wakes a previously paused machine (e.g. after provider auto-suspend).
  const machine = await acquire(config.machine, "check");
  expect(machine.woke).toBe(true);

  // 2. Simulate another host reserving suspension right after wake (token unknown to this host).
  const dir = join(home, ".agenthaul/lease/machine");
  mkdirSync(dir, { recursive: true });
  const expiry = Math.floor(Date.now() / 1000) + 60;
  writeFileSync(join(dir, "suspend"), `${expiry} remote-host-token\n`);

  // 3. takeLease on the woken machine must NOT treat the unknown remote token as stale.
  let acquired = false;
  const leasePromise = takeLease(machine, MACHINE_QUEUE, { leaseMinutes: 5, pollMs: 25 }).then(lease => {
    acquired = true;
    return lease;
  });

  await Bun.sleep(100);
  expect(acquired).toBe(false);
  expect(existsSync(join(dir, "suspend"))).toBe(true);

  // 4. Once the remote host's suspension pauses the VM, takeLease wakes it, clears that token, and acquires.
  setState("paused");
  const lease = await leasePromise;
  try {
    expect(acquired).toBe(true);
    expect(calls).toEqual(["wake local", "wake local"]);
  } finally {
    await lease.release();
    await machine.close();
  }
});

test("suspension reservation heartbeat keeps an in-flight suspend protected past its initial TTL", async () => {
  const { config, provider, calls, setState } = fixture("running");
  let finishSuspend!: () => void;
  let suspendEntered!: () => void;
  const entered = new Promise<void>(r => { suspendEntered = r; });
  provider.suspend = async id => {
    calls.push("suspend " + id);
    suspendEntered();
    await new Promise<void>(r => { finishSuspend = r; });
    setState("paused");
  };
  let wakeAttempts = 0;
  let releaseWake!: () => void;
  const allowWake = new Promise<void>(r => { releaseWake = r; });
  const baseWake = provider.wake;
  provider.wake = async id => {
    wakeAttempts += 1;
    await allowWake;
    await baseWake(id);
  };

  // Start a suspension with a 2-second initial reservation TTL and hold provider.suspend open past that TTL.
  const suspendPromise = workspace({ machine: config.machine }, "suspend", undefined, undefined, {
    reservationSeconds: 2,
  });
  await entered;

  let acquired = false;
  const leasePromise = takeLease(new Machine(provider, "local", false), MACHINE_QUEUE, {
    leaseMinutes: 5,
    pollMs: 50,
  }).then(lease => {
    acquired = true;
    return lease;
  });

  // Stay in flight for 2.5s (> 2s initial TTL): heartbeat must renew $d/suspend so takeLease stays blocked.
  await Bun.sleep(2_500);
  expect(acquired).toBe(false);
  expect(wakeAttempts).toBe(0);

  // Once provider.suspend settles and pauses the VM, heartbeat stops and takeLease wakes and acquires.
  try {
    finishSuspend();
    expect((await suspendPromise).state).toBe("paused");
  } finally {
    releaseWake();
  }
  const lease = await leasePromise;
  try {
    expect(acquired).toBe(true);
    expect(wakeAttempts).toBe(1);
    expect(calls).toEqual(["suspend local", "wake local"]);
  } finally {
    await lease.release();
  }
});

test("suspension heartbeat overlap with an eager waiting lease settles cleanly across repeated runs", async () => {
  for (let i = 0; i < 6; i++) {
    const { config, provider, calls, setState } = fixture("running");
    let finishSuspend!: () => void;
    let suspendEntered!: () => void;
    const entered = new Promise<void>(r => { suspendEntered = r; });
    provider.suspend = async id => {
      calls.push("suspend " + id);
      suspendEntered();
      await new Promise<void>(r => { finishSuspend = r; });
      setState("paused");
    };

    // Hold one heartbeat renewal in flight across finishSuspend() so stopHeartbeat() overlaps with takeLease waking.
    let renewStarted!: () => void;
    const renewInFlight = new Promise<void>(r => { renewStarted = r; });
    let releaseRenew!: () => void;
    const allowRenew = new Promise<void>(r => { releaseRenew = r; });
    let interceptedRenew = false;
    const baseExec = provider.exec;
    provider.exec = async (id, script, opts) => {
      if (!interceptedRenew && script.includes("echo renewed")) {
        interceptedRenew = true;
        renewStarted();
        await allowRenew;
      }
      return baseExec(id, script, opts);
    };

    const coordinateWake = i % 2 === 0;
    let wakeAttempts = 0;
    let wakeEntered!: () => void;
    const wakeObserved = new Promise<void>(r => { wakeEntered = r; });
    let releaseWake!: () => void;
    const allowWake = new Promise<void>(r => { releaseWake = r; });
    const baseWake = provider.wake;
    provider.wake = async id => {
      wakeAttempts += 1;
      wakeEntered();
      if (coordinateWake) await allowWake;
      await baseWake(id);
    };

    const suspendPromise = workspace({ machine: config.machine }, "suspend", undefined, undefined, {
      reservationSeconds: 2,
    });
    await entered;

    let acquired = false;
    const leasePromise = takeLease(new Machine(provider, "local", false), MACHINE_QUEUE, {
      leaseMinutes: 5,
      pollMs: 10,
    }).then(lease => {
      acquired = true;
      return lease;
    });

    await renewInFlight;
    expect(acquired).toBe(false);
    expect(wakeAttempts).toBe(0);

    try {
      finishSuspend();
      // Wait for takeLease to observe the paused machine while stopHeartbeat() is still awaiting the in-flight renewal.
      await wakeObserved;
      releaseRenew();
      const info = await suspendPromise;
      expect(info.state).toBe(coordinateWake ? "paused" : "running");
    } finally {
      releaseRenew();
      releaseWake();
    }

    const lease = await leasePromise;
    try {
      expect(acquired).toBe(true);
      expect(wakeAttempts).toBe(1);
      expect(calls).toEqual(["suspend local", "wake local"]);
    } finally {
      await lease.release();
    }
  }
});

test("delayed heartbeat lookup beyond reservation TTL still keeps in-flight suspend protected", async () => {
  const { config, home, provider, calls, getState, setState } = fixture("running");
  let suspendInFlight = false;
  let releaseDelayedLookup!: () => void;
  let delayedLookupStarted!: () => void;
  const lookupStarted = new Promise<void>(r => { delayedLookupStarted = r; });
  provider.lookup = async () => {
    // Stall the suspending host's heartbeat lookup well past the 2-second reservation TTL.
    if (suspendInFlight) {
      delayedLookupStarted();
      await new Promise<void>(r => { releaseDelayedLookup = r; });
    }
    return { id: "local", state: getState() };
  };

  // A separate host's provider sees the same VM filesystem and state without suffering the lookup stall.
  let wakeAttempts = 0;
  let releaseWake!: () => void;
  const allowWake = new Promise<void>(r => { releaseWake = r; });
  const remoteProvider = localProvider(home);
  remoteProvider.lookup = async () => ({ id: "local", state: getState() });
  remoteProvider.wake = async id => {
    wakeAttempts += 1;
    await allowWake;
    calls.push("wake " + id);
    setState("running");
  };

  let finishSuspend!: () => void;
  let suspendEntered!: () => void;
  const entered = new Promise<void>(r => { suspendEntered = r; });
  provider.suspend = async id => {
    calls.push("suspend " + id);
    suspendInFlight = true;
    suspendEntered();
    await new Promise<void>(r => { finishSuspend = r; });
    suspendInFlight = false;
    setState("paused");
  };

  const suspendPromise = workspace({ machine: config.machine }, "suspend", undefined, undefined, {
    reservationSeconds: 2,
  });
  await entered;

  let acquired = false;
  const leasePromise = takeLease(new Machine(remoteProvider, "local", false), MACHINE_QUEUE, {
    leaseMinutes: 5,
    pollMs: 50,
  }).then(lease => {
    acquired = true;
    return lease;
  });

  // Confirm the heartbeat lookup actually stalled, then wait 2.5s (> 2s reservation TTL) while it stays stalled.
  await lookupStarted;
  await Bun.sleep(2_500);
  expect(acquired).toBe(false);
  expect(wakeAttempts).toBe(0);

  // Suspension finishes while the stalled lookup is STILL unresolved; workspace suspend must not hang on it.
  try {
    finishSuspend();
    expect((await suspendPromise).state).toBe("paused");
  } finally {
    releaseDelayedLookup();
    releaseWake();
  }

  const lease = await leasePromise;
  try {
    expect(acquired).toBe(true);
    expect(wakeAttempts).toBe(1);
    expect(calls).toEqual(["suspend local", "wake local"]);
  } finally {
    await lease.release();
  }
});

test("cross-host wake race: workspace up preserves an unknown remote suspension reservation written right after wake", async () => {
  const { config, home, provider, calls, setState } = fixture("paused");
  const dir = join(home, ".agenthaul/lease/machine");
  let firstWake = true;
  provider.wake = async id => {
    calls.push("wake " + id);
    setState("running");
    if (firstWake) {
      firstWake = false;
      // Another host reserves suspension right after wake with a token unknown to this host.
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "suspend"), `${Math.floor(Date.now() / 1000) + 60} remote-up-token\n`);
    }
  };

  let upDone = false;
  const upPromise = workspace(config, "up").then(info => {
    upDone = true;
    return info;
  });

  await Bun.sleep(120);
  expect(upDone).toBe(false);
  expect(existsSync(join(dir, "suspend"))).toBe(true);

  // Remote suspension completes and pauses the VM; workspace up wakes it again and returns running.
  setState("paused");
  expect((await upPromise).state).toBe("running");
  expect(existsSync(join(dir, "suspend"))).toBe(false);
  expect(calls).toEqual(["wake local", "wake local"]);
});

test("watch restarts its idle window after new work and rechecks before suspension", async () => {
  const { config, provider, calls } = fixture();
  const samples = ["idle", "busy", "idle", "idle"];
  provider.exec = async () => ({ stdout: samples.shift() ?? "invalid", stderr: "", code: 0, timedOut: false });
  await workspace({ ...config, idleSeconds: 0.01 }, "watch");
  expect(samples).toEqual([]);
  expect(calls).toEqual(["suspend local"]);
});

test("without a probe only explicit suspension is allowed and the queue still protects active work", async () => {
  const { config, home, calls } = fixture();
  const manual = { machine: config.machine };
  validateConfig({ workspace: manual });
  await expect(workspace(manual, "watch")).rejects.toThrow(/requires workspace.idleCheck/);
  const dir = join(home, ".agenthaul/lease/machine");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "lease"), "9999999999 holder\n");
  await expect(workspace(manual, "suspend")).rejects.toThrow(/busy/);
  expect(calls).toEqual([]);
  writeFileSync(join(dir, "lease"), "1 expired\n");
  expect((await workspace(manual, "suspend")).state).toBe("paused");
  expect(calls).toEqual(["suspend local"]);
});

test("MCP omits watch when the caller owns the idle decision", async () => {
  const { config, home, calls } = fixture();
  const client = await connectMcp(createMcpServer({ workspace: { machine: config.machine } }, makeCtx(home)));
  try {
    const tool = (await client.listTools()).tools.find(t => t.name === "agenthaul_workspace");
    expect(tool?.inputSchema.properties?.action).toMatchObject({ enum: ["status", "up", "suspend"] });
    const result = await client.callTool({ name: "agenthaul_workspace", arguments: { action: "suspend" } });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual(["suspend local"]);
  } finally {
    await client.close();
  }
});

test("workspace-only MCP config supports asynchronous watch and job collection", async () => {
  const { config, home, calls } = fixture();
  const client = await connectMcp(createMcpServer({ workspace: config }, makeCtx(home)));
  try {
    const started = await client.callTool({ name: "agenthaul_workspace", arguments: { action: "watch", async: true } });
    const first = started.content[0];
    if (first?.type !== "text") throw new Error("Missing job response");
    const id = JSON.parse(first.text).jobId;
    expect(id).toBeString();
    const result = await client.callTool({ name: "agenthaul_job", arguments: { action: "wait", id, waitSeconds: 5 } });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual(["suspend local"]);
  } finally {
    await client.close();
  }
});

test("MCP preserves committed suspension outcome or provider error when cancellation arrives after submission", async () => {
  // Case 1: cancellation arrives after provider.suspend was submitted, and suspension succeeds.
  {
    const { config, home, provider, setState } = fixture();
    let releaseSuspend!: () => void;
    let suspendEntered!: () => void;
    const entered = new Promise<void>(r => { suspendEntered = r; });
    provider.suspend = async () => {
      suspendEntered();
      await new Promise<void>(r => { releaseSuspend = r; });
      setState("paused");
    };
    const client = await connectMcp(createMcpServer({ workspace: { ...config, idleSeconds: 0 } }, makeCtx(home)));
    try {
      const started = await client.callTool({ name: "agenthaul_workspace", arguments: { action: "watch", async: true } });
      const jobId = JSON.parse((started.content[0] as { text: string }).text).jobId as string;
      await entered;
      const cancelPromise = client.callTool({ name: "agenthaul_job", arguments: { action: "cancel", id: jobId } });
      await Bun.sleep(30);
      releaseSuspend();
      const cancelled = await cancelPromise;
      expect(cancelled.isError).toBeFalsy();
      expect(JSON.parse((cancelled.content[0] as { text: string }).text)).toEqual({ id: "local", state: "paused" });
      const waited = await client.callTool({ name: "agenthaul_job", arguments: { action: "wait", id: jobId, waitSeconds: 5 } });
      expect(waited.isError).toBeFalsy();
      expect(JSON.parse((waited.content[0] as { text: string }).text)).toEqual({ id: "local", state: "paused" });
    } finally {
      await client.close();
    }
  }

  // Case 2: cancellation arrives after provider.suspend was submitted, and provider fails.
  {
    const { config, home, provider } = fixture();
    let failSuspend!: () => void;
    let suspendEntered!: () => void;
    const entered = new Promise<void>(r => { suspendEntered = r; });
    provider.suspend = async () => {
      suspendEntered();
      await new Promise<void>(r => { failSuspend = r; });
      throw new Error("instabox api 503");
    };
    const client = await connectMcp(createMcpServer({ workspace: { ...config, idleSeconds: 0 } }, makeCtx(home)));
    try {
      const started = await client.callTool({ name: "agenthaul_workspace", arguments: { action: "watch", async: true } });
      const jobId = JSON.parse((started.content[0] as { text: string }).text).jobId as string;
      await entered;
      const cancelPromise = client.callTool({ name: "agenthaul_job", arguments: { action: "cancel", id: jobId } });
      await Bun.sleep(30);
      failSuspend();
      const cancelled = await cancelPromise;
      expect(cancelled.isError).toBe(true);
      expect(JSON.parse((cancelled.content[0] as { text: string }).text)).toMatchObject({
        ok: false,
        id: "local",
        status: "unknown",
        error: "instabox api 503",
      });
    } finally {
      await client.close();
    }
  }
});
