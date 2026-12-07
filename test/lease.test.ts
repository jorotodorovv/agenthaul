import { describe, expect, test } from "bun:test";
import { utimesSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { releaseScript, tryScript, STALE_TICKET_SECONDS } from "../src/core/lease.js";
import { bashAt, tempDir } from "./helpers.js";

// The queue's scripts run under real bash and flock here, with a temp HOME standing in for the machine.
const attempt = (home: string, ticket: string, token: string) => bashAt(home, tryScript("q", ticket, token, 60)).stdout.trim();
const release = (home: string, ticket: string, token: string) => bashAt(home, releaseScript("q", ticket, token));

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
});
