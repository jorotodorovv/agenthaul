/** Progress goes to stderr so stdout stays machine-readable (`vm=$(agenthaul phone up)`). */
export const log = (message) => process.stderr.write(`${message}\n`);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function seconds(ms) {
    return `${Math.round(ms / 1000)}s`;
}
//# sourceMappingURL=log.js.map