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

### Skill Evaluations

Changes to [`skills/agenthaul/SKILL.md`](skills/agenthaul/SKILL.md) are checked by the deterministic skill evaluation suite (included in `bun run verify`) and can also be scored with a live LLM trigger-eval runner. See [`docs/skill-evals.md`](docs/skill-evals.md) for dataset conventions and live provider options:

```sh
bun run test:skill-evals
bun run eval:skill
bun run eval:skill -- --mode live --dry-run
```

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
- **Main branch (`.github/workflows/release.yml`):** Each push runs the same checks, then Release Please updates separate version PRs for the runtime and project SDK. Merging one creates its GitHub release and publishes that tag to npm with provenance. Let the workflow refresh the other PR before merging it, since both update the same version manifest.

| Package | Tag | Registry |
| --- | --- | --- |
| `agenthaul` | `v<version>` | npm and GitHub Packages (as `@jorotodorovv/agenthaul`) |
| `@agenthaul/sdk` | `sdk-v<version>` | npm |

### Shared source and package releases

Keep cross-package contracts in `src/shared/`. The runtime uses these files directly, and the SDK builds declarations with this directory as its TypeScript root. The dashboard imports its host contract and the same view types on the server and in the browser.

| Changed path | Packages considered for a release |
| --- | --- |
| `src/shared/sdk/` | Runtime and SDK |
| `src/shared/dashboard/` | Runtime and dashboard |
| Other files in `src/shared/`, such as `usage.ts` | All three |
| `sdk/` or `dashboard/` | Only that package |
| Other runtime files | Runtime |

The release workflow expands shared paths before Release Please groups conventional commits and checks each package's last release. Use `feat` or `fix` for changes that should ship. Each package keeps its own version and tag. Keep the SDK config format stable for compatible changes and add a decoder before shipping a new format.

Run `bun run verify` and inspect `npm pack ./sdk --dry-run` when changing the SDK.

## License

By contributing to `agenthaul`, you agree that your contributions will be licensed under the [MIT License](LICENSE).
