// The Worker has no shell or file access. Only the operator's explicit up may
// start a stopped machine. Automatic recovery uses the idle-only wake API.
export interface Observation {
  state: string;
  ready: boolean;
  autoPaused: boolean;
  hostUnreachable: boolean;
  processesPreserved: boolean | null;
}

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly retryAfterMs = 0) {
    super(`Provider HTTP ${status}`);
  }
}

export function instabox(id: string, key: string, send: typeof fetch = fetch) {
  const base = "https://api.instabox.sh/v1";
  const machine = `/machines/${encodeURIComponent(id)}`;

  async function request(path: string, method = "GET", nonce?: string, body?: string): Promise<Response> {
    const headers: Record<string, string> = { "X-API-Key": key };
    if (nonce) headers["Idempotency-Key"] = nonce;
    if (body) headers["Content-Type"] = "application/json";
    const response = await send(base + path, {
      method, headers, redirect: "manual", signal: AbortSignal.timeout(8000), ...(body && { body }),
    });
    if (!response.ok) {
      const seconds = Number(response.headers.get("Retry-After"));
      throw new ApiFailure(response.status, Number.isFinite(seconds) ? Math.max(0, seconds) * 1000 : 0);
    }
    return response;
  }

  return {
    async observe(): Promise<Observation> {
      const value = await (await request(machine)).json() as {
        id: string;
        state: string;
        autoSuspendedAt?: string;
        runtime?: { ready: boolean; hostUnreachable?: boolean; processesPreserved?: boolean };
      };
      if (value.id !== id || typeof value.state !== "string") throw new ApiFailure(502);
      return {
        state: value.state,
        ready: value.runtime?.ready === true && value.runtime.hostUnreachable !== true,
        autoPaused: value.state === "suspended" && !!value.autoSuspendedAt,
        hostUnreachable: value.runtime?.hostUnreachable === true,
        processesPreserved: value.runtime?.processesPreserved ?? null,
      };
    },
    async power(action: "wake" | "resume" | "start", nonce: string): Promise<string | null> {
      const response = await request(`${machine}/${action}`, "POST", action === "wake" ? undefined : nonce);
      if (action === "wake") return null;
      const op = await response.json() as { id: string; machineId: string };
      if (op.machineId !== id || !op.id) throw new ApiFailure(502);
      return op.id;
    },
    async operation(opId: string): Promise<string> {
      const op = await (await request(`/operations/${encodeURIComponent(opId)}`)).json() as { machineId: string; state: string };
      if (op.machineId !== id) throw new ApiFailure(502);
      return op.state;
    },
    async activity(busy: boolean): Promise<void> {
      const path = machine + "/activity-leases/agenthaul-workspace";
      if (busy) {
        await request(path, "PUT", undefined, JSON.stringify({ ttlSeconds: 300 }));
        return;
      }
      try {
        await request(path, "DELETE");
      } catch (error) {
        if (error instanceof ApiFailure && error.status === 404) return;
        throw error;
      }
    },
  };
}
