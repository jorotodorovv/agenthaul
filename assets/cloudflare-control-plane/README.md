# Agenthaul Cloudflare Control Plane

Optional Cloudflare Worker + SQLite-backed Durable Object control-plane dashboard and sync service for `agenthaul`.

Local `agenthaul mcp serve` daemons on each host (laptop, remote VM, CI runner) stay the **data plane**: they continue executing git sync, checks, cloud phones, and provider API calls against their own trusted worktrees and local credentials. This Worker is the **control plane**:

- **Unified multi-host dashboard UI & API** at one HTTPS URL (no SSH port-forwarding).
- **Idempotent event & usage sync ingest** per host (runs, stages, redacted logs with optional R2 offloading, active sessions, snapshot health, reusable phones, and usage records).
- **Shared usage ledger, global budget/concurrency admission, and global phone slot coordination** across hosts (with graceful local fallback if Cloudflare is unreachable).
- **Scheduled wake & reap alarm hooks** compatible with the PR #135 Instabox workspace controller (`POST /v1/workspaces/:name/up`).

## Set up

1. Scaffold or open this directory and install Worker dependencies with `bun install`. Pick a unique `name` in `wrangler.jsonc`. Keep this Worker separate from the Turborepo cache and workspace controller deployments.
2. Edit `HOSTS` in `wrangler.jsonc` with every host daemon allowed to sync (unique lowercase slugs). Adjust `MAX_PHONES`, `MAX_CONCURRENT`, `RETENTION_DAYS`, `BUDGET_MODE`, and optional `BUDGETS` overrides.
3. Optionally create an R2 bucket for large/chunked log offloading and uncomment `r2_buckets` in `wrangler.jsonc`:
   ```sh
   bunx wrangler r2 bucket create agenthaul-control-plane-logs
   ```
4. Typecheck, run the local Miniflare smoke test, deploy, and provision separate operator and per-host secrets:

```sh
bun run typecheck
bun run smoke
bunx wrangler login
bun run deploy
bunx wrangler secret put OPERATOR_TOKEN
bunx wrangler secret put HOST_TOKENS
```

- `OPERATOR_TOKEN`: random secret (>= 32 chars) used to log in to the dashboard UI (`/`) and run operator CLI commands (`agenthaul dashboard status|hosts|usage|hook`).
- `HOST_TOKENS`: single JSON object mapping each registered host ID to its own distinct random token (>= 32 chars), e.g. `{"dev-laptop":"<32+ chars>","build-vm":"<32+ chars>"}`.
  - No host token may equal `OPERATOR_TOKEN`, and no two hosts may share a token.
  - A host token can only write to `/v1/hosts/<its-own-id>/*` and cannot read operator endpoints.
- Optional PR #135 workspace-controller wake integration: set `WORKSPACE_CONTROLLER_URL` in `wrangler.jsonc` and run `bunx wrangler secret put WORKSPACE_CONTROLLER_TOKEN`.

## Connect a local host daemon

Put the control-plane origin and that host's scoped ingest token in the daemon environment (never commit tokens or pass them as CLI flags):

```sh
export AGENTHAUL_MCP_TOKEN="<local-mcp-bearer-token>"
export AGENTHAUL_CONTROL_PLANE_URL="https://agenthaul-control-plane.<subdomain>.workers.dev"
export AGENTHAUL_CONTROL_PLANE_HOST="dev-laptop"
export AGENTHAUL_CONTROL_PLANE_TOKEN="<dev-laptop-host-token>"

agenthaul mcp serve --dashboard --project app=/path/to/repo --sync-url "$AGENTHAUL_CONTROL_PLANE_URL" --sync-host "$AGENTHAUL_CONTROL_PLANE_HOST"
```

Or run a one-shot sync from any host's local SQLite ledger:

```sh
agenthaul dashboard sync
```

## Operate from anywhere

Set `AGENTHAUL_CONTROL_PLANE_URL` and `AGENTHAUL_CONTROL_PLANE_OPERATOR_TOKEN` in your operator environment, or open the Worker URL in a browser and paste `OPERATOR_TOKEN` into the login prompt (kept in memory only, never persisted to `localStorage`):

```sh
agenthaul dashboard hosts
agenthaul dashboard status
agenthaul dashboard usage --month 2027-01
agenthaul dashboard hook schedule wake build "$(date -u -d '+30 minutes' +%FT%TZ)"
agenthaul dashboard hook schedule reap dev-laptop "$(date -u -d '+10 minutes' +%FT%TZ)"
agenthaul dashboard hook list
```

## Security boundaries

- The control plane never executes commands on hosts and disables `/api/action` (`403`).
- Logs and run metadata are redacted on the local host before upload and defensively scrubbed again on ingest.
- Provider API keys stay on each host (only an optional scoped `WORKSPACE_CONTROLLER_TOKEN` is stored if you opt into forwarding wake hooks to a PR #135 workspace controller).
- If the control plane is unreachable, local daemons continue running MCP tools, local budget enforcement, and local phone slots without blocking.
