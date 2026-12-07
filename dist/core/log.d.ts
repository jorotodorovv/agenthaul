/** Progress goes to stderr so stdout stays machine-readable (`vm=$(agenthaul phone up)`). */
export declare const log: (message: string) => boolean;
export declare const sleep: (ms: number) => Promise<void>;
export declare function seconds(ms: number): string;
