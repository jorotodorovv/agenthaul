# Resilient remote workspaces

Design proposal for a persistent development VM. A user should be able to start a task, close the laptop, and return from another device to the same worktree and a trustworthy account of what finished. A deliberate shutdown must stick.

The [first controller implementation](../../assets/cloudflare-workspace/README.md) supports scheduled wake, activity reporting, explicit start, automatic recovery from idle pause and manual holds. It uses one outstanding wake per VM and serializes changes in the Durable Object. The multi-event scheduler, PR subscriptions, task journal and automatic recovery of agent turns below remain design proposals.

## Using the existing HTTP daemon without Cloudflare

1. Run the agent server and its checkout on the persistent VM. Start the parent task there and keep its worktrees, state and logs on persistent storage. Supervise the server at boot. Confirm that it can authenticate and reach the repository without a tunnel, credential helper or filesystem on the laptop.
2. Keep a second way in. For manual use the provider console is enough. For unattended idle checks, run [agenthaul's shared HTTP daemon](../mcp.mdx#shared-http-server) on a small independent host with a trusted, workspace-only config pinned to the machine ID. Keep it on loopback and connect through a private tunnel from each authorized device. The host needs neither a copy of the development checkout nor the agent's sign-in.
3. Use `agenthaul_workspace({ action: "up" })` for an explicit start. After dispatch, start `agenthaul_workspace({ action: "watch", async: true })` **only** if [the idle probe](../configuration.mdx#workspace) covers all external work, including reviewers and interactive sessions. Otherwise use explicit suspend after confirming the VM is free. From another client on the same route, list jobs and cancel any pending watch before interactive reuse.
4. To reconnect, read workspace status, check the remote server and inspect the original run ID before retrying. A running VM can have an unreachable server, a failed turn or a successful push.

The [HTTP integration test](../../test/http.test.ts) exercises a watch through client disconnect, suspension with zero clients and wake from a fresh client. It uses a simulated machine. The daemon must stay up. Its live watches end on restart, and a watch times out after 120 minutes by default.

There is a second dependency for shared checks. A [queued job](../../src/core/jobs.ts) can outlive an individual connection, but its [lease owner](../../src/core/lease.ts) must keep renewing the lease. A laptop holding that lease can disappear and cause the remote process group to be killed after expiry. Run the owner on a host that stays up for the task. Keep the existing fencing against concurrent writes.

## What disconnected?

For T3 Code, correlate the failed turn's UTC time with the T3 server start time, the VM boot ID and the provider's lifecycle log. Save the last successful observation with its timestamp so an unreachable VM does not appear healthy indefinitely.

| Observation | Next action |
| --- | --- |
| A second client sees the same turn progressing | Reattach the first client. Leave the VM and turn alone. |
| T3 is responding and reports a closed model stream | Inspect that run and its child tasks. A failed parent can leave a completed child or vice versa. |
| T3 reports a sign-in change or quota limit | Wait for authentication or the reset time. Track event subscriptions separately so a blocked model does not lose a PR update. |
| VM is ready but T3 is unreachable | Check the network path and server health locally on the VM. Restart the service only if it has failed. |
| Provider reports suspension, a changed boot ID or a host outage | Respect the pause policy, reconcile after boot or back off until the host recovers, respectively. |

## Cloudflare architecture and planned extensions

Use a Cloudflare Worker and one SQLite-backed Durable Object per persistent machine. This removes the independent host from the proposed setup. Both the laptop and development VM can be off when a webhook arrives or a timer fires. A user can also request a start from another authorized device. The provider console remains a recovery path if Cloudflare is unavailable.

- **Worker** authenticates CLI, MCP and VM requests and verifies webhook signatures. Resolve authorized workspace aliases to a stable key comprising tenant, provider account and immutable machine ID. All worktrees sharing a VM must reach the same object. Use a separate deployment and credentials from the Turbo cache.
- **Durable Object** stores the power policy, pending events, active task reports, in-flight operation, last observation and reason. Each policy change increments a generation number so delayed events from an earlier policy can be discarded. Keep a single record of power transitions per machine even when clients reconnect from different devices.
- **VM** runs a small supervisor that reports its boot ID, agent readiness and active task IDs. Keep a durable journal on the VM with the remote thread and run IDs, worktree, commit, completed steps and references to results. Commit acceptance before dispatch. Repeated submissions return the same task. Reconcile ambiguous dispatches with the agent server before launching anything else.
- **Clients** read the same status from any authorized device. Show VM power, server reachability, last contact, active or blocked work and the next wake separately. Status reads never wake the machine. A stale heartbeat means unknown activity and blocks controller-initiated suspension.

Give the VM a revocable credential scoped to reporting activity and collecting its own pending events over outbound HTTPS. Store a separately provisioned provider credential as a Worker secret. Keep source, agent sign-ins and raw logs on the VM. Accept only registered actions from verified triggers. Never accept arbitrary shell commands from a webhook.

### A PR check finishes while both machines are asleep

1. Before going idle, the VM registers the repository, PR, expected head commit and task ID. The controller durably records the subscription and a fallback check deadline, then acknowledges it. Recheck the PR after registration to catch a completion that raced with setup.
2. The Worker verifies the GitHub delivery and routes it to the object. Deduplicate by delivery ID and match the subscription and commit. Ignore superseded results. If a webhook is missed, the deadline triggers a read of current check state using a separately scoped GitHub integration.
3. If permitted by the power policy, record a pending wake and a recovery deadline before calling the provider. Keep a manual hold in force even if checks pass. The VM's supervisor collects the event on reconnect and acknowledges it after saving it locally. A repeat delivery returns the existing task.
4. If the wake response is lost, inspect provider state and the operation ID before retrying. Recheck the generation after each external call because another request can run during an await. If a manual stop arrived during a wake, block dispatch and reconcile the VM with the newer policy.

### Scheduling and cost

Store deadlines in SQLite and set the object's [single alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) for the earliest one. Process a bounded batch of due events, persist the next deadline and rearm. Alarm delivery is at least once. Cloudflare retries a thrown handler up to six times. Persist longer provider cooldowns and bounded retries explicitly, and expose exhausted retries to the user. Reconcile overdue work on the next request.

Use short HTTPS calls and let the object [hibernate](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) between events. Renew activity leases on fresh VM reports. Avoid a polling loop or an open connection to a sleeping VM. A one-minute heartbeat for a continuously active VM produces 1,440 reports per day. [Workers Free supports SQLite-backed objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) with 100,000 object requests per day. Account for alarms, other traffic, duration and SQLite limits separately.

The Worker calls provider HTTPS APIs through a runtime-compatible adapter. Keep shell execution, Git, queue heartbeats and the final idle probe on the VM. For manual suspension, the VM supervisor must first block new work, reserve the existing queue and report a short-lived authorization tied to the boot ID and generation. If that authorization expires or the VM cannot confirm idle, defer suspension. A Cloudflare alarm cannot guarantee timely renewal of a job's queue lease.

### Power policy

| Event | Decision |
| --- | --- |
| Explicit start | Advance the generation, clear the manual hold, request provider resume or start and wait for server readiness before dispatch. |
| Work is active | Renew a bounded provider activity lease while the VM reports live work. Release it when done. A laptop disconnect changes nothing. |
| No runnable work | Let provider idle pause handle sleep. For a scheduled wake, persist the timer off-machine first. Only move a PR watch off the VM after its external trigger is acknowledged. |
| Manual off | Invalidate old timers and block new admissions and automatic wakes. Drain or checkpoint active work, then use the existing queue reservation and final idle check to suspend. Report a busy or unknown state until safe. |
| Timer, webhook or retry | Check the generation, pending demand, retry budget and manual hold. Wake only an automatically paused VM. If the pause reason is ambiguous, wait for an explicit start. |
| Controller restarts | Reconcile pending operations and timers. Require fresh activity reports and a new idle window before suspending. |

All managed starts, including queued check submissions, must honor the hold. A separate client with direct provider credentials can bypass the controller. The first implementation should use a dedicated VM and one admission path. The current queue reservation alone cannot exclude external agent work starting after the last idle sample.

### Instabox adapter

[Instabox's idle policy](https://instabox.sh/docs/machines/auto-pause) and [REST API](https://api.instabox.sh/v1/openapi.json) already supply most power controls.

- Use a task activity lease with a five-minute TTL, renewed every minute while work is confirmed. This prevents an idle pause during a silent model call. It does not extend maximum runtime. Honor cooldown and `Retry-After`.
- Use machine metadata for observation. Exec, file reads and even lease creation can wake an idle machine. Avoid polling them for status.
- Automatic demand uses `POST /wake`, which respects a manual stop or suspend. [Today's explicit up path](../../src/providers/instabox.ts) uses resume or start. Calling it from a retry loop would undo a manual shutdown. An explicit `workspace suspend` also requires explicit wake, so use native idle pause for scheduled sleep.
- Check `runtime.ready`, `runtime.hostUnreachable` and `runtime.processesPreserved` when available. A fresh boot can retain files while losing running programs. Keep these details in the provider adapter. Disable automatic wake where the provider cannot distinguish user intent.

### Recovery example

A reviewer is checking a commit while the laptop goes offline. The VM keeps working. If the model stream closes, read the reviewer's actual terminal state and look for a verdict tied to that commit. If the result is missing and the old run is confirmed dead, retry only the review within a bounded policy. A sign-in transition waits for authentication. A usage limit waits for the reset time or user input. Neither calls for a reboot.

After a cold boot, reconcile the journal against the worktree and external state. If a push lost its acknowledgement, compare the remote ref with the expected commit. If an effect cannot be verified, show it as unresolved. Never blindly replay a push, merge, migration or complete agent turn. Until an agent integration can query and resume a specific run, offer manual continuation with the last verified checkpoint. Persistent disk alone cannot recover a deleted VM.

## First implementation and acceptance tests

Start with read-only status and an activity adapter for one workspace. Verify the adapter sees parent tasks, reviewers, queued work and interactive use before enabling automated power changes. Then add renewable activity leases, durable timers and the manual hold. Integrate agent-specific recovery separately.

Exercise a lost client during work, a controller restart during suspension, a stale wake arriving after manual off, a VM reboot between a push and its acknowledgement, and a quota reset with both computers asleep. Verify that only authorized demand wakes the VM, no work is duplicated, and a second device can explain the last action without the original laptop.
