import { instabox } from "./providers/instabox.js";
import { command, nextAlarm, retryAlarm, tick, type Activity, type State, type Workspace } from "./policy.js";

interface Env {
  CONTROLLERS: DurableObjectNamespace;
  WORKSPACES: Workspace[];
  INSTABOX_API_KEY: string;
  CONTROLLER_TOKEN: string;
  REPORT_TOKENS?: string;
}

function configured(env: Env): Workspace[] {
  const list = env.WORKSPACES;
  if (!Array.isArray(list) || !list.every(w => /^[a-z0-9][a-z0-9-]{0,62}$/.test(w.name)
    && /^m_[a-zA-Z0-9_-]+$/.test(w.id) && ["always-on", "on-demand"].includes(w.mode))
    || new Set(list.map(w => w.id)).size !== list.length
    || new Set(list.map(w => w.name)).size !== list.length) return [];
  return list;
}

function authorized(request: Request, token: unknown): boolean {
  if (typeof token !== "string" || token.length < 32) return false;
  const encoder = new TextEncoder();
  const actual = encoder.encode(request.headers.get("Authorization") ?? "");
  const expected = encoder.encode("Bearer " + token);
  return actual.length === expected.length && crypto.subtle.timingSafeEqual(actual, expected);
}

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body) return null;
  let bytes = 0;
  let json = "";
  const decoder = new TextDecoder();
  for await (const chunk of request.body) {
    bytes += chunk.length;
    if (bytes > 512) return null;
    json += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(json + decoder.decode());
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const [, name, action] = /^\/v1\/workspaces\/([a-z0-9-]+)\/(status|up|schedule|cancel|hold|report)$/.exec(new URL(request.url).pathname) ?? [];
    if (!name || !action) return reply({ error: "Unknown route" }, 404);
    if (request.method !== (action === "status" ? "GET" : "POST")) return reply({ error: "Invalid method" }, 405);
    const workspace = configured(env).find(w => w.name === name);
    let token: unknown = env.CONTROLLER_TOKEN;
    if (action === "report") {
      try {
        const tokens = JSON.parse(env.REPORT_TOKENS ?? "{}") as Record<string, unknown>;
        token = workspace && tokens[workspace.id];
        if (token === env.CONTROLLER_TOKEN || Object.values(tokens).filter(t => t === token).length !== 1) token = undefined;
      } catch {
        token = undefined;
      }
    }
    if (!authorized(request, token)) return reply({ error: "Unauthorized" }, 401);
    if (!workspace) return reply({ error: "Unknown workspace" }, 404);
    if (!env.INSTABOX_API_KEY) return reply({ error: "Missing provider configuration" }, 503);
    // Forward only validated fields. No credentials or arbitrary payloads enter object storage.
    const url = new URL("https://controller/" + action);
    url.searchParams.set("id", workspace.id);
    if (action !== "status" && action !== "report") {
      const nonce = request.headers.get("Idempotency-Key") ?? "";
      if (!/^[a-zA-Z0-9_-]{16,64}$/.test(nonce)) return reply({ error: "Invalid Idempotency-Key" }, 400);
      url.searchParams.set("nonce", nonce);
    }
    if (action === "schedule" || action === "report") {
      const body = await readBody(request).catch(() => null);
      if (action === "schedule") {
        if (workspace.mode !== "on-demand") return reply({ error: "Only on-demand workspaces accept schedules" }, 409);
        if (!Number.isSafeInteger(body?.at)) return reply({ error: "Expected at in Unix milliseconds" }, 400);
        url.searchParams.set("at", String(body?.at));
      } else {
        if (!body || typeof body.activity !== "string" || !["idle", "busy", "unknown"].includes(body.activity)
          || typeof body.bootId !== "string" || !/^[a-f0-9-]{36}$/.test(body.bootId)) return reply({ error: "Invalid report" }, 400);
        url.searchParams.set("activity", String(body.activity));
        url.searchParams.set("bootId", body.bootId);
      }
    }
    return env.CONTROLLERS.getByName(workspace.id).fetch(url);
  },
} satisfies ExportedHandler<Env>;

export class WorkspaceController implements DurableObject {
  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {}

  private async save(state: State) {
    const store = this.ctx.storage;
    const due = nextAlarm(state);
    // SQLite-backed objects coalesce writes before the next await into one transaction.
    store.kv.put("state", state);
    if (due === undefined) await store.deleteAlarm();
    else await store.setAlarm(due);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.slice(1);
    const id = url.searchParams.get("id");
    const workspace = configured(this.env).find(w => w.id === id);
    if (!workspace) return reply({ error: "Unknown workspace" }, 404);
    const api = instabox(workspace.id, this.env.INSTABOX_API_KEY);
    const read = (): State => this.ctx.storage.kv.get<State>("state")
      ?? { id: workspace.id, policy: "standby", recent: [] };
    if (action === "status") {
      const vm = await api.observe().catch(() => null);
      const { policy, lastObservation, lastResult, heartbeat, pending, leaseUntil } = read();
      const fresh = !!heartbeat && Date.now() - heartbeat.at < 150_000;
      return reply({
        ...workspace, policy, vm, lastObservation, lastResult, heartbeat,
        activity: fresh && vm?.ready ? heartbeat?.activity : "unknown",
        leaseUntil, pending: pending && { kind: pending.kind, at: pending.due, attempts: pending.attempts },
      });
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      const state = read();
      const now = Date.now();
      if (action === "report") {
        const activity = url.searchParams.get("activity") as Activity;
        state.heartbeat = { at: now, activity, bootId: url.searchParams.get("bootId") ?? "" };
        if (state.policy !== "held") {
          try {
            if (activity === "busy") {
              // Taking a provider lease can wake an idle machine. Never do so on a stale report.
              const vm = await api.observe();
              if (vm.state !== "running" || !vm.ready) throw new Error("Machine unavailable");
              state.leaseUntil = now + 300_000;
              await this.save(state);
              await api.activity(true);
            } else if (activity === "idle" && state.leaseUntil) {
              await api.activity(false);
              delete state.leaseUntil;
            }
          } catch {
            await this.save(state);
            return reply({ error: "Activity recorded but lease update failed" }, 503);
          }
        }
        await this.save(state);
        return reply({ recorded: true, held: state.policy === "held" });
      }
      if (action !== "up" && action !== "hold" && action !== "cancel" && action !== "schedule") {
        return reply({ error: "Invalid command" }, 400);
      }
      const input = action === "schedule"
        ? { action, at: Number(url.searchParams.get("at")) } as const
        : { action } as const;
      const error = command(state, input, url.searchParams.get("nonce") ?? "", now);
      if (error) return reply({ error }, 409);
      await this.save(state);
      return reply({ name: workspace.name, id: workspace.id, policy: state.policy, nextAlarm: nextAlarm(state) ?? null }, 202);
    });
  }

  async alarm() {
    // All power changes run here. Serialize them with holds and lease updates.
    await this.ctx.blockConcurrencyWhile(async () => {
      const state = this.ctx.storage.kv.get<State>("state");
      if (!state) return;
      const now = Date.now();
      const workspace = configured(this.env).find(w => w.id === state.id);
      if (!workspace || !this.env.INSTABOX_API_KEY) {
        const due = retryAlarm(state, now);
        if (due !== undefined) await this.ctx.storage.setAlarm(due);
        return;
      }
      await tick(state, workspace.mode, instabox(state.id, this.env.INSTABOX_API_KEY), now);
      await this.save(state);
    });
  }
}
