import { ControlPlaneStore, type LogObjectStore } from "./store.js";
import {
  authorizeRequest,
  handleControlPlaneRequest,
  runControlPlaneAlarm,
  type ControlPlaneEnv,
  type RouteDecision,
} from "./worker.js";

export interface Env extends ControlPlaneEnv {
  CONTROL_PLANE: DurableObjectNamespace;
  LOGS?: R2Bucket;
}

function r2LogStore(bucket: R2Bucket | undefined): LogObjectStore | undefined {
  if (!bucket) return undefined;
  return {
    async put(key: string, value: string) {
      await bucket.put(key, value, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
    },
    async get(key: string) {
      const obj = await bucket.get(key);
      return obj ? obj.text() : null;
    },
    async delete(key: string) {
      await bucket.delete(key);
    },
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const auth = authorizeRequest(request, env);
    if (auth instanceof Response) return auth;
    if (auth.kind === "public-html" || auth.kind === "health") {
      // Serve static HTML / health directly without touching DO storage.
      const dummy = {} as ControlPlaneStore;
      return handleControlPlaneRequest(request, dummy, env, auth);
    }

    const stub = env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("primary"));
    const headers = new Headers();
    const contentType = request.headers.get("Content-Type");
    if (contentType) headers.set("Content-Type", contentType);
    const idempotencyKey = request.headers.get("Idempotency-Key");
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    headers.set("X-Control-Plane-Kind", auth.kind);
    if (auth.hostId) headers.set("X-Control-Plane-Host", auth.hostId);

    // Strip Authorization header before crossing into the Durable Object.
    const forwarded = new Request(request.url, {
      method: request.method,
      headers,
      ...(request.method !== "GET" && request.method !== "HEAD" ? { body: request.body } : {}),
    });
    return stub.fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;

export class ControlPlane implements DurableObject {
  private readonly store: ControlPlaneStore;
  private version = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    const r2 = r2LogStore(env.LOGS);
    this.store = new ControlPlaneStore(ctx.storage.sql, {
      ...(r2 ? { r2Logs: r2 } : {}),
      controllerHookConfigured: Boolean(env.WORKSPACE_CONTROLLER_URL && env.WORKSPACE_CONTROLLER_TOKEN),
    });
  }

  private async syncAlarm(at: number | undefined): Promise<void> {
    if (at === undefined) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(at);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const kind = request.headers.get("X-Control-Plane-Kind");
    const hostId = request.headers.get("X-Control-Plane-Host") ?? undefined;
    const route: RouteDecision =
      kind === "host" && hostId
        ? { kind: "host", hostId }
        : kind === "operator"
          ? { kind: "operator" }
          : { kind: "health" };

    return handleControlPlaneRequest(request, this.store, this.env, route, {
      onMutated: () => {
        this.version += 1;
      },
      getVersion: () => this.version,
      scheduleAlarm: (at) => this.syncAlarm(at),
    });
  }

  async alarm(): Promise<void> {
    const res = await runControlPlaneAlarm(this.store, this.env);
    this.version += 1;
    await this.syncAlarm(res.nextAlarmAt);
  }
}
