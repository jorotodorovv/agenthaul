/** Progress goes to stderr so stdout stays machine-readable (`vm=$(agenthaul phone up)`). */
export const log = (message: string) => process.stderr.write(`${message}\n`);

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function seconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}
