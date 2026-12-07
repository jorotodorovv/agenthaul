import { type MachineState, type Provider } from "../core/provider.js";
export interface InstaboxOptions {
    /** Default: INSTABOX_API_KEY from the environment. */
    apiKey?: string;
    /** Default: INSTABOX_API_URL, else https://api.instabox.sh. */
    baseUrl?: string;
    /** Template for new machines when a spec gives no `from` (a snapshot id `sn_...` or a template id). */
    template?: string;
    /** For tests. */
    fetch?: typeof fetch;
}
export declare function stateOf(state: string): MachineState;
/** Server-sent events from `POST /v1/machines/{id}/exec`, fed in arbitrary chunks. */
export declare class SseParser {
    #private;
    private readonly onEvent;
    constructor(onEvent: (event: string, data: string) => void);
    push(text: string): void;
}
export declare function instabox(options?: InstaboxOptions): Provider;
