import { type Provider } from "../core/provider.js";
export interface SshHost {
    host: string;
    port?: number;
    /** Default: your SSH config's user for the host, else your login name. */
    user?: string;
    identityFile?: string;
}
export interface SshOptions {
    hosts: SshHost[];
    /**
     * Host key policy. "accept-new" (default) trusts a host on first contact and refuses a changed
     * key afterwards; "yes" needs the key in known_hosts already; "no" checks nothing (test hosts only).
     */
    hostKeyChecking?: "accept-new" | "yes" | "no";
    /** Absolute directory for claim state on each host. Default `$HOME/.agenthaul/ssh`. */
    stateDir?: string;
    /** Extra `ssh` options, e.g. ["-o", "ProxyJump=bastion"]. */
    sshArgs?: string[];
}
export declare const hostId: (h: SshHost) => string;
/** Whether `name` refers to host `h`: its id, `user@host`, or `host`. */
export declare const hostMatches: (h: SshHost, name: string) => boolean;
export declare function ssh(options: SshOptions): Provider;
