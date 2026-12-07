// The contract every machine provider implements. Small on purpose: create or find a machine,
// run a bash script on it, move files, delete it. Everything else (long jobs, queues, uploads,
// the phone) is built once on top of these calls in Machine.
export class ProviderError extends Error {
    code;
    provider;
    constructor(message, code, provider, options) {
        super(message, options);
        this.code = code;
        this.provider = provider;
        this.name = "ProviderError";
    }
}
export const isNotFound = (error) => error instanceof ProviderError && error.code === "not_found";
//# sourceMappingURL=provider.js.map