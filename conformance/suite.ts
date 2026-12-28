// The behaviour every agenthaul provider must have, run against a real machine. Each provider's
// test file calls providerSuite with a way to get a machine: a fresh one (created and destroyed
// by the suite) or an existing persistent one (only used, never deleted).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomBytes } from "node:crypto";
import { getProviderCapabilities } from "../src/capabilities.js";
import { Machine } from "../src/core/machine.js";
import { probe } from "../src/core/probe.js";
import { isNotFound, type Provider } from "../src/core/provider.js";
import { POLL_CHUNK_BYTES } from "../src/core/jobs.js";

export interface SuiteOptions {
  /** A persistent machine to use instead of creating one. */
  persistent?: { id?: string; name?: string };
  /** Snapshot or template for a created machine. */
  from?: string;
  /** Whether a destroyed machine is gone (false for static SSH hosts, which are only released). */
  destroyRemoves?: boolean;
  /** Explicit GPU expectation for this fixture (since GPU-capable providers like Modal may run CPU-only fixtures). */
  expectGpu?: boolean;
}

/** The same provider, but claiming a short exec cap, so Machine.sh must fall back to a detached job. */
const withShortCap = (p: Provider, maxExecMs: number): Provider => ({
  ...p,
  maxExecMs,
  exec: p.exec.bind(p),
  write: p.write.bind(p),
  read: p.read.bind(p),
});

export function providerSuite(label: string, make: () => Provider, options: SuiteOptions = {}): void {
  describe(label, { timeout: 300_000 }, () => {
    let provider: Provider;
    let machine: Machine;
    let scratch: string;

    beforeAll(async () => {
      provider = make();
      if (options.persistent) {
        const info = await provider.lookup(options.persistent);
        if (info.state !== "running") await provider.wake(info.id);
        machine = new Machine(provider, info.id, false);
      } else {
        const id = await provider.create({
          ...(options.from !== undefined ? { from: options.from } : {}),
          lifetimeMinutes: 20,
          labels: { agenthaul: "conformance" },
        });
        machine = new Machine(provider, id, true);
      }
      scratch = `${await machine.home()}/.agenthaul/conformance-${Date.now()}`;
      await machine.must(`mkdir -p ${scratch}`);
    }, 600_000);

    afterAll(async () => {
      if (!machine) return;
      await machine.sh(`rm -rf ${scratch}`).catch(() => undefined);
      if (machine.owned) await machine.destroy();
    }, 120_000);

    test("lookup finds the machine running", async () => {
      const info = await provider.lookup({ id: machine.id });
      expect(info).toEqual({ id: machine.id, state: "running" });
    });

    test("lookup of an unknown machine is not_found", async () => {
      await expect(provider.lookup({ name: `agenthaul-missing-${Date.now()}` })).rejects.toSatisfy(isNotFound);
    });

    test("list returns the machine with its labels and expiry", async () => {
      if (!provider.list) return;
      const listed = await provider.list();
      const hit = listed.find((m) => m.id === machine.id);
      expect(hit).toBeDefined();
      expect(hit!.state).toBe("running");
      expect(typeof hit!.labels).toBe("object");
      if (!options.persistent) {
        expect(hit!.labels.agenthaul).toBe("conformance");
        expect(hit!.createdAt && Number.isFinite(Date.parse(hit!.createdAt))).toBe(true);
        expect(hit!.expiresAt && Date.parse(hit!.expiresAt) > Date.now()).toBe(true);
      }
    });

    test("exec runs bash and separates stdout, stderr and the exit code", async () => {
      const r = await provider.exec(machine.id, '[[ 1 == 1 ]] && echo "out $((6 * 7))"; echo err >&2; exit 3', { timeoutMs: 30_000 });
      expect(r).toEqual({ code: 3, stdout: "out 42\n", stderr: "err\n", timedOut: false });
    });

    test("sh applies cwd and env, and must throws with the output", async () => {
      const r = await machine.sh('printf "%s|%s" "$PWD" "$GREETING"', { cwd: scratch, env: { GREETING: "it's \"quoted\" $HOME" } });
      expect(r.stdout).toBe(`${scratch}|it's "quoted" $HOME`);
      await expect(machine.must("echo boom >&2; exit 4")).rejects.toThrow(/exited 4[\s\S]*boom/);
    });

    test("exec past its timeout is reported and killed", async () => {
      const marker = `${scratch}/late`;
      const started = Date.now();
      const r = await provider.exec(machine.id, `sleep 8; touch ${marker}`, { timeoutMs: 2_000 });
      expect(r.timedOut).toBe(true);
      expect(r.code).toBeNull();
      expect(Date.now() - started).toBeLessThan(30_000);
      await new Promise((done) => setTimeout(done, 9_000));
      expect((await machine.sh(`test -e ${marker}`)).ok).toBe(false);
    });

    test("files: binary round trip, parents created, missing file is not_found", async () => {
      const data = new Uint8Array(randomBytes(3 * 1024 * 1024 + 7));
      const path = `${scratch}/deep/er/blob.bin`;
      await machine.write(path, data);
      expect(Buffer.from(await machine.read(path)).equals(Buffer.from(data))).toBe(true);
      expect((await machine.must(`stat -c %s ${path}`)).trim()).toBe(String(data.length));
      await machine.write(`${scratch}/small.txt`, "héllo\n");
      expect(new TextDecoder().decode(await machine.read(`${scratch}/small.txt`))).toBe("héllo\n");
      await expect(machine.read(`${scratch}/nope.txt`)).rejects.toSatisfy(isNotFound);
    });

    test("job streams lines in order, keeps stdout and stderr apart, and returns the exit code", async () => {
      const lines: string[] = [];
      const r = await machine.job('for i in 1 2 3; do echo "line $i"; sleep 1; done; echo warn >&2; exit 7', {
        name: "conformance",
        timeoutMs: 120_000,
        onLine: (l) => lines.push(l),
      });
      expect(r).toMatchObject({ code: 7, timedOut: false, stdout: "line 1\nline 2\nline 3\n", stderr: "warn\n" });
      expect(lines.filter((l) => l.startsWith("line"))).toEqual(["line 1", "line 2", "line 3"]);
    });

    test("job returns output larger than one poll intact", async () => {
      const count = Math.ceil((POLL_CHUNK_BYTES * 1.5) / 20);
      let seen = 0;
      const r = await machine.job(`seq -f 'row %015g' 1 ${count}`, { timeoutMs: 180_000, onLine: () => seen++ });
      expect(r.code).toBe(0);
      expect(seen).toBe(count);
      const rows = r.stdout.trimEnd().split("\n");
      expect(rows.length).toBe(count);
      expect(rows.at(-1)).toBe(`row ${String(count).padStart(15, "0")}`);
    });

    test("job past its timeout kills its whole process group", async () => {
      const marker = `${scratch}/child`;
      const r = await machine.job(`(sleep 6; touch ${marker}) & echo started; sleep 60`, { timeoutMs: 3_000 });
      expect(r.timedOut).toBe(true);
      expect(r.stdout).toContain("started");
      await new Promise((done) => setTimeout(done, 7_000));
      expect((await machine.sh(`test -e ${marker}`)).ok).toBe(false);
    });

    test("sh longer than the provider's exec cap runs as a job", async () => {
      const capped = new Machine(withShortCap(provider, 30_000), machine.id, false);
      // 60 s is past the 30 s cap, so this goes through a detached job.
      const r = await capped.sh("sleep 4; echo done; echo note >&2", { timeoutMs: 60_000, cwd: scratch });
      expect(r).toMatchObject({ ok: true, code: 0, stdout: "done\n", stderr: "note\n" });
      expect((await machine.sh('ls "$HOME/.agenthaul/jobs" 2>/dev/null | grep -c "^sh-" || true')).stdout.trim()).toBe("0");
    });

    test("declared provider capabilities match the probed machine", async () => {
      const declared = getProviderCapabilities(provider);
      const probed = await probe(machine);
      if (declared.kvm === true) expect(probed.kvm).toBe("rw");
      if (declared.kvm === false) expect(probed.kvm).toBe("absent");
      if (options.expectGpu !== undefined) expect(probed.gpu).toBe(options.expectGpu);
      else if (declared.gpu === false) expect(probed.gpu).toBe(false);
      if (declared.snapshots === true) expect(provider.images).toBeDefined();
      if (declared.snapshots === false) expect(provider.images).toBeUndefined();
      if (declared.pause === "suspend") expect(typeof provider.suspend).toBe("function");
      if (declared.pause === "none") expect(provider.suspend).toBeUndefined();
    });

    if (!options.persistent) {
      test("destroy removes the machine and is idempotent", async () => {
        const id = await provider.create({
          ...(options.from !== undefined ? { from: options.from } : {}),
          lifetimeMinutes: 10,
          labels: { agenthaul: "conformance-destroy" },
        });
        if (provider.list) expect((await provider.list()).some((m) => m.id === id)).toBe(true);
        await provider.destroy(id);
        await provider.destroy(id);
        if (provider.list) expect((await provider.list()).some((m) => m.id === id)).toBe(false);
        if (options.destroyRemoves !== false) await expect(provider.lookup({ id })).rejects.toSatisfy(isNotFound);
      });
    }
  });
}
