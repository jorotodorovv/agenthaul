# Working on agenthaul

- TypeScript, ESM, strict. Run `bun run typecheck` and `bun test test/` before every commit; both must pass.
- Anything that touches the SSH driver, `Machine`, the queue or the jobs also needs `bash conformance/hosts.sh up && bun run test:conformance` (Docker). Tear the hosts down afterwards.
- Keep the core free of provider-specific code. Provider quirks go behind provider-layer (upstream PRs first) or in `src/providers/`.
- Remote scripts run under bash via `bash()`/`Machine.sh`; provider-layer itself runs commands with POSIX `sh`. Quote every interpolated value with `quote()`.
- Secrets never leave the local machine unless a config lists them in `forwardEnv`. Never log tokens, keys or `.env.local` values.
- Progress goes to stderr, results to stdout (`vm=$(agenthaul phone up)` must keep working).
- Conventional commits: `feat(...)`, `fix(...)`, `refactor(...)`, `test(...)`, `docs(...)`, `chore(...)`.
