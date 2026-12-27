import { quote } from "../core/shell.js";

/** Generate a remote idle check for a dedicated T3 server. Include every project on the machine. */
export function t3IdleCheck(projects: readonly string[]): string {
  if (!projects.length || projects.some(path => !path.trim())) throw new Error("Specify at least one remote T3 project.");
  // Keep the thread list on the VM. Unknown states and incomplete responses must never count as idle.
  const check = `
const { execFileSync } = require("node:child_process");
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
for (const project of process.argv.slice(1)) {
  const threads = JSON.parse(execFileSync("t3", ["thread", "list", "--project", project, "--json"], { encoding: "utf8" }));
  if (!Array.isArray(threads)) throw Error("Invalid T3 response");
  if (threads.some(t => !terminal.has(t.status) || t.waitingForInput !== false ||
      t.blockedOnThreadWait !== false || !Array.isArray(t.pendingBackgroundTasks) || t.pendingBackgroundTasks.length)) {
    console.log("busy");
    process.exit(0);
  }
}
console.log("idle");`;
  return `bash -lc ${quote(`node -e ${quote(check)} -- ${projects.map(quote).join(" ")}`)}`;
}
