/** Most output bytes (per stream) one poll returns, so a poll answer stays small. */
export declare const POLL_CHUNK_BYTES: number;
/** Starts the job and prints its pid. Job directories older than a day are swept first. */
export declare function startScript(id: string, script: string): string;
/**
 * Waits up to `waitSeconds` for new output or the exit code, then prints a header line and the
 * new bytes of each stream (base64, at most POLL_CHUNK_BYTES each) after the given offsets.
 */
export declare function pollScript(id: string, outOffset: number, errOffset: number, waitSeconds: number): string;
/** Kills the job's whole process group: TERM, then KILL after a short grace. */
export declare function killScript(id: string): string;
export declare function cleanupScript(id: string): string;
export type Poll = {
    kind: "missing";
} | {
    kind: "state";
    /** Exit code once the job ended, else undefined. */
    exit: number | undefined;
    outSize: number;
    errSize: number;
    /** False when the job is gone without an exit code (killed, or the machine restarted). */
    alive: boolean;
    out: Uint8Array;
    err: Uint8Array;
};
/** Parses a poll's answer; throws on anything else, so a garbled answer is retried, not trusted. */
export declare function parsePoll(stdout: string): Poll;
/** Splits streamed bytes into lines, keeping a partial last line until more arrives. */
export declare class LineSplitter {
    #private;
    private readonly onLine;
    constructor(onLine: (line: string) => void);
    push(bytes: Uint8Array): string;
    end(): string;
}
