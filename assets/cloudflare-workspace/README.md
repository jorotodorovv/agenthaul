# Agenthaul workspace controller

Run one Cloudflare Worker for one Instabox account. Each registered machine has its own SQLite-backed Durable Object. A timer can wake an idle-paused machine when your other devices are off. No incoming network access to the VM is required.

## Set up

1. Install the CLI on each client and the Worker dependencies in this directory with `bun install`. Use a unique Worker name in `wrangler.jsonc`. Keep this deployment separate from the Turbo cache.
2. Edit the `WORKSPACES` array. Use unique names and immutable IDs for existing Linux machines. The example entries are commented out. Give each machine a single entry. Choose `always-on` for the primary and `on-demand` for extra machines.
3. For continuous availability, turn off native idle pause for the primary in Instabox if your plan supports it. Leave native idle pause enabled for on-demand machines. The controller never changes these settings.
4. Sign in to Cloudflare and deploy. The Worker refuses control requests until secrets are configured.

```sh
bun run typecheck
bun run smoke
bunx wrangler login
bun run deploy
bunx wrangler secret put INSTABOX_API_KEY
bunx wrangler secret put CONTROLLER_TOKEN
bunx wrangler secret put REPORT_TOKENS
```

`bun run smoke` uses a local Worker runtime, a temporary SQLite directory and a simulated provider. It does not need cloud credentials.

Provision a dedicated Instabox key with machine read and write permissions. Protect it as an account credential. The controller only uses machine metadata, operations, wake, resume, start and activity leases. Use a password manager to create separate random tokens of at least 32 characters. Enter each secret through Wrangler's prompt. The optional `REPORT_TOKENS` secret is a single JSON object mapping machine IDs to distinct report tokens, one per VM. Keep all keys out of the config, repository and shell command arguments.

## Operate from another device

Set `AGENTHAUL_CONTROLLER_URL` to the deployed HTTPS origin and `AGENTHAUL_CONTROLLER_TOKEN` to the operator token in the client process environment. The operator controls every registered machine in this deployment. The CLI ignores checkout credentials and configs for these commands. HTTP is allowed on loopback for local development.

```sh
agenthaul controller status main
agenthaul controller up main
agenthaul controller status build
agenthaul controller schedule build "$(date -u -d '+30 minutes' +%FT%TZ)"
agenthaul controller cancel build
agenthaul controller hold build
```

The example uses GNU date. A schedule accepts an ISO timestamp with an explicit timezone up to 90 days ahead. Command output is JSON. A successful power request means the controller persisted it. Check `status` for the actual outcome.

- `status` reads provider metadata without waking the machine. `vm: null` means the provider lookup failed. `lastObservation` is the last successful alarm sample. Times are Unix milliseconds. VM readiness does not establish that T3 is responding.
- `up` clears a hold and requests an explicit start or resume. It replaces a pending timer. For an always-on primary it also arms a five-minute health check that wakes an idle-paused VM. Deployment alone never starts a machine.
- `schedule` queues one wake for an on-demand machine. It respects manual suspension and stop. `cancel` clears a pending scheduled wake. Neither command can undo a provider call already sent.
- `hold` cancels timers and blocks controller wakes and lease renewals until the next `up`. It leaves running work alone. For manual shutdown, first hold, check for active work, then use `agenthaul workspace suspend` from a trusted checkout configured for the same machine. The existing queue and idle checks still apply. Other clients with direct provider credentials can bypass a hold.

## Report activity from a Linux VM

Put only `AGENTHAUL_CONTROLLER_URL` and that VM's `AGENTHAUL_REPORT_TOKEN` in the reporter's environment. Supervise this loop on the VM at boot. Replace the probe path with a trusted, read-only command that covers **all** work on the VM, including child agents, queued jobs and interactive sessions. Use one reporter per machine.

```bash
while true; do
  activity=unknown
  if result=$(timeout 10s /usr/local/bin/workspace-activity); then
    case "$result" in busy|idle) activity=$result ;; esac
  fi
  agenthaul controller report build "$activity" || echo 'Workspace report failed' >&2
  sleep 60
done
```

Busy reports request a five-minute Instabox activity lease while the VM is ready. Idle releases the lease. Unknown leaves it to expire. After 150 seconds without a report the controller shows unknown activity. A stale report never triggers a suspension. Provider idle and maximum runtime rules still apply. A provider activity lease cannot replace the agenthaul queue heartbeat. Run the agent and any long-lived check owner on a host that stays up for the work.

This release manages power and reports activity. GitHub event subscriptions, T3 turn recovery and task replay are separate work. The controller does not create, delete, sync or run shell commands on your machines.
