import { randomUUID } from "node:crypto";
import { type Database } from "../core/database.js";
import { openLedger, type ProviderBudget } from "../core/usage.js";

interface Slot {
  pid: number;
  root: string;
  id: string | null;
}

export function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function startPool(db: Database, scope: string, budgets: Record<string, ProviderBudget>) {
  const daemon = randomUUID();
  db.transaction(() => {
    for (const old of db.all<{ pid: number; id: string }>("SELECT pid,id FROM daemons")) {
      if (!alive(old.pid)) db.run("DELETE FROM daemons WHERE id=?", old.id);
    }
    db.run("INSERT INTO daemons VALUES(?,?,?)", daemon, process.pid, scope);
    for (const [provider, budget] of Object.entries(budgets)) {
      db.run("INSERT INTO budgets VALUES(?,?,?)", daemon, provider, JSON.stringify(budget));
    }
  });
  return daemon;
}

export function phones(db: Database, daemon: string) {
  return db.all<Slot>("SELECT pid,root,id FROM phones WHERE daemon=?", daemon).filter((slot) => alive(slot.pid));
}

/** The write lock covers the capacity check and reservation, never a remote boot. */
export function reserve(daemon: string, limit: number) {
  const db = openLedger(process.env.AGENTHAUL_USAGE_LEDGER ?? "");
  const reservation = randomUUID();
  return db.transaction(() => {
    for (const slot of db.all<Slot>("SELECT pid FROM phones WHERE daemon=?", daemon)) {
      if (!alive(slot.pid)) db.run("DELETE FROM phones WHERE daemon=? AND pid=?", daemon, slot.pid);
    }
    if (phones(db, daemon).length >= limit) return;
    db.run(
      "INSERT INTO phones(reservation,daemon,pid,root) VALUES(?,?,?,?)",
      reservation,
      daemon,
      process.pid,
      process.cwd(),
    );
    return {
      release: () => db.run("DELETE FROM phones WHERE reservation=?", reservation),
      open: (id: string) => db.run("UPDATE phones SET id=? WHERE reservation=?", id, reservation),
    };
  });
}
