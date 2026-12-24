import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDatabase, openLedger, resolveLedgerPath } from "./ledger.js";

export function timingPath(): string | undefined {
  const ledger = resolveLedgerPath();
  return ledger && (isDatabase(ledger) ? ledger : join(dirname(ledger), "phone-timings.jsonl"));
}

export function appendTiming(file: string, row: { runId: string; at: string }): void {
  if (isDatabase(file)) {
    openLedger(file).run("INSERT INTO phone_timings VALUES(?,?,?)", row.runId, row.at, JSON.stringify(row));
  } else {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  }
}
