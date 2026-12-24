import { isDatabase } from "../../core/database.js";
import { resolveLedgerPath } from "../../core/usage.js";
export { openLedger, resolveLedgerPath } from "../../core/usage.js";
export { isDatabase } from "../../core/database.js";

/**
 * Resolve the shared SQLite database path backing reusable phone leases and snapshot health.
 * JSONL usage ledgers map to `<ledger>.db` (matching HTTP MCP daemon workers) so all processes
 * share one kernel-locked SQLite database with `BEGIN IMMEDIATE` transactions.
 */
export function resolvePhoneDbPath(ledgerOverride?: string): string | undefined {
  const ledger = ledgerOverride !== undefined ? ledgerOverride : resolveLedgerPath();
  if (!ledger) return undefined;
  return isDatabase(ledger) ? ledger : `${ledger}.db`;
}
