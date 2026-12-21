import { observer } from "../core/telemetry.js";
/** Progress goes to stderr so stdout stays machine-readable (`vm=$(agenthaul phone up)`). */
export const log = (message: string) => {
  const run = observer.getStore();
  if (run?.line) { run.line("stderr", message); return true; }
  return process.stderr.write(`${message}\n`);
};

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function seconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}
