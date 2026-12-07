/** Quote one argument for a POSIX shell. */
export declare function quote(value: string): string;
/** Quote an argument vector into one POSIX command line. */
export declare function join(argv: readonly string[]): string;
/** Wrap a bash script so it runs under bash, whatever shell the provider uses for commands. */
export declare function bash(script: string): string;
/** `export K=V;` lines for a remote script, refusing names a shell would not accept. */
export declare function exportsFor(env: Record<string, string>): string;
