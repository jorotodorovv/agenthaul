/** Quote one argument for a POSIX shell. */
export function quote(value: string): string {
  if (value !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quote an argument vector into one POSIX command line. */
export function join(argv: readonly string[]): string {
  return argv.map(quote).join(" ");
}

/** Wrap a bash script so it runs under bash, whatever shell the provider uses for commands. */
export function bash(script: string): string {
  return `bash -c ${quote(script)}`;
}

/** `export K=V;` lines for a remote script, refusing names a shell would not accept. */
export function exportsFor(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `export ${key}=${quote(value)};`;
    })
    .join(" ");
}
