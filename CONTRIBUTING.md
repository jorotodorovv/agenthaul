# Contributing to agenthaul

Contributions are welcome — bug fixes, new providers or batch runners, artifact sinks, tests, and documentation improvements.

## Prerequisites

- [Bun](https://bun.sh) (used for installing dependencies, running tests, and scripts)
- Node.js 22+
- Docker (needed only for the SSH conformance suite)

## Local Setup & Verification

```sh
bun install
bun run verify
```

`bun run verify` runs TypeScript typechecking (`strict`, `exactOptionalPropertyTypes`), `oxlint`, `knip`, unit tests (`bun test test/`), build (`dist/`), and `publint`. All checks must pass before a PR can be merged.

If your change touches a provider, `Machine`, the on-machine queue, or detached jobs, also run the Docker-backed conformance suite and tear down the containers afterwards:

```sh
bash conformance/hosts.sh up
bun run test:conformance
bash conformance/hosts.sh down
```

Changes to cloud provider implementations (`src/providers/freestyle.ts`, `src/providers/instabox.ts`, `src/providers/modal.ts`, `src/providers/codespaces.ts`) can also be exercised against real sandboxes using the live conformance suite (`AGENTHAUL_LIVE=1`; see the [Develop](README.md#develop) section of the README).

## Architecture & Conventions

- **Keep core provider-agnostic:** Provider-specific behavior lives in `src/providers/<name>.ts` behind the `Provider` interface in [`src/core/provider.ts`](src/core/provider.ts). Anything every provider can do with `exec` belongs in `Machine` (`src/core/machine.ts`), not duplicated per provider. Batch CI runners implement `BatchRunner` in [`src/core/runner.ts`](src/core/runner.ts) under `src/runners/<name>.ts`.
- **Tools, not workflows:** Expose composable CLI commands, config primitives, and MCP tools rather than hardcoding opinionated end-to-end agent workflows.
- **Shell safety:** Providers run remote scripts with `bash`. Quote every interpolated value with `quote()` from `src/core/shell.ts`. Long-running commands must go through `Machine.job` (or `Machine.sh` with an explicit timeout), never a single long `exec`.
- **Secrets:** Never transmit secrets off the local machine unless listed in `forwardEnv`. Never log tokens, API keys, or `.env.local` values.
- **Output streams:** Write progress and diagnostics to `stderr`, and machine-readable results to `stdout` (so shell patterns like `vm=$(agenthaul phone up)` keep working).

## Commits & Pull Requests

- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(...)`, `fix(...)`, `refactor(...)`, `test(...)`, `docs(...)`, `chore(...)`. Release Please uses commit history to generate changelogs and semver bumps.
- Keep pull requests focused and include unit tests (or conformance tests) covering behavioral changes.
- For security vulnerabilities, see [`SECURITY.md`](SECURITY.md) instead of opening a public issue or PR.

## CI & Releases

- **Pull requests (`.github/workflows/ci.yml`):** Runs `verify` and Docker SSH `conformance` on PRs targeting `main`, cancelling superseded runs on new pushes and skipping automated `release-please--*` version-bump PRs.
- **Main branch (`.github/workflows/release.yml`):** Runs the same checks once per push to `main`, then updates the Release Please PR. Merging that Release PR tags `v<version>`, creates the GitHub Release, and publishes `agenthaul` to npm (with provenance) and `@jorotodorovv/agenthaul` to GitHub Packages in parallel.

### Configuration SDK releases

The project SDK has its own version in `sdk/package.json`. Bump it when changing the SDK API. Runtime-only releases require no SDK publish. Keep the existing format number for compatible changes. Add a decoder before shipping a new format.

Run `bun run verify` at the root, then inspect `npm pack ./sdk --dry-run`. Publish the SDK separately with `npm publish ./sdk --access public` from the verified checkout using an account with rights to the `@agenthaul` scope. The build bundles the SDK helpers and emits type declarations from the same TypeScript definitions the runtime uses.

## License

By contributing to `agenthaul`, you agree that your contributions will be licensed under the [MIT License](LICENSE).
