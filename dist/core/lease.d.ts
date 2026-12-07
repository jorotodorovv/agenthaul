import type { Machine } from "./machine.js";
/**
 * A first-come, first-served queue for one shared machine, kept on the machine itself so every
 * laptop and CI job that uses it shares one line. Each waiter keeps a ticket file fresh while it
 * waits; tickets that stop being refreshed (their waiter died) are dropped. The holder writes
 * `<expiry> <token>` to the lease file; an expired lease no longer blocks anyone.
 */
export declare const STALE_TICKET_SECONDS = 90;
export declare function tryScript(name: string, ticket: string, token: string, leaseSeconds: number): string;
export declare function releaseScript(name: string, ticket: string, token: string): string;
export interface Lease {
    release(): Promise<void>;
}
/** Wait for the machine's queue named `name`, then hold it for at most `leaseMinutes`. */
export declare function takeLease(machine: Machine, name: string, options: {
    leaseMinutes: number;
    waitMinutes?: number;
    pollMs?: number;
}): Promise<Lease>;
