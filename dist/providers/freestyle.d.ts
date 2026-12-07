import { type ImageStore, type MachineState, type Provider } from "../core/provider.js";
export interface FreestyleOptions {
    /** Default: FREESTYLE_API_KEY from the environment. */
    apiKey?: string;
    baseUrl?: string;
    /** Snapshot new machines boot from when a spec gives no `from`. Default: Freestyle's `freestyle/ubuntu`. */
    snapshot?: string;
    /** Linux user commands run as. Default `root`. */
    user?: string;
    /** Pause a machine after this long without network activity. Default: never. */
    idleTimeoutMinutes?: number;
    /** For tests: a client with the parts of the Freestyle SDK this provider uses. */
    client?: FreestyleClient;
}
/** The slice of the `freestyle` SDK agenthaul uses (so tests can pass a fake). */
export interface FreestyleClient {
    vms: {
        create(options: {
            snapshotId?: string | null;
            ttlSeconds?: number | null;
            idleTimeoutSeconds?: number | null;
            metadata?: Record<string, string>;
            firewall: {
                rules: {
                    action: "allow";
                    source: Record<string, never>;
                    destination: {
                        public: true;
                    };
                }[];
            };
        }): Promise<{
            vmId: string;
        }>;
        get(vmIdOrSlug: string): Promise<{
            id: string;
            state: string;
        }>;
        ref(vmIdOrSlug: string): FreestyleVm;
        snapshots: {
            get(snapshotIdOrSlug: string): Promise<{
                id: string;
                displayName?: string | null;
            }>;
            update(snapshotId: string, options: {
                slug?: string;
            }): Promise<unknown>;
            delete(snapshotId: string): Promise<void>;
        };
    };
}
export interface FreestyleVm {
    exec(options: {
        command: string;
        linuxUser?: string;
        timeoutMs?: number;
    }): Promise<{
        stdout?: string | null;
        stderr?: string | null;
        statusCode?: number | null;
    }>;
    start(): Promise<unknown>;
    delete(): Promise<void>;
    snapshot(options: {
        slug?: string;
        displayName?: string;
    }): Promise<unknown>;
    fs: {
        writeFile(path: string, content: Uint8Array): Promise<void>;
        readFile(path: string): Promise<Uint8Array>;
    };
}
export declare function stateOf(state: string): MachineState;
export declare function freestyle(options?: FreestyleOptions): Provider & {
    images: ImageStore;
};
