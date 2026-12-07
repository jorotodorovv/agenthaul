# Working on agenthaul

- TypeScript, ESM, strict. Run `bun run verify` (typecheck, oxlint, knip, unit tests, build, publint) before every commit; all must pass.
- Anything that touches a provider, `Machine`, the queue or the jobs also needs `bash conformance/hosts.sh up && bun run test:conformance` (Docker). Tear the hosts down afterwards. A change to the Freestyle or Instabox provider also needs the live suite (`AGENTHAUL_LIVE=1`, see the README), which costs a few VM minutes.
- Keep the core free of provider-specific code. Provider quirks live in `src/providers/<name>.ts`, behind the `Provider` interface in `src/core/provider.ts`. Keep that interface small: anything every provider can do with `exec` belongs in `Machine`, not in each provider.
- Providers run every script with bash. Quote every interpolated value with `quote()`. Long work goes through `Machine.job` (or `Machine.sh` with a long timeout), never a single long `exec`.
- Secrets never leave the local machine unless a config lists them in `forwardEnv`. Never log tokens, keys or `.env.local` values.
- Progress goes to stderr, results to stdout (`vm=$(agenthaul phone up)` must keep working).
- Conventional commits: `feat(...)`, `fix(...)`, `refactor(...)`, `test(...)`, `docs(...)`, `chore(...)`.
