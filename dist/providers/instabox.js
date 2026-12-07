// Instabox (https://instabox.sh) machines through its REST API (https://api.instabox.sh/v1/openapi.json).
// No package to install. Machines are Firecracker microVMs with a persistent disk, so a named
// machine is a good persistent check machine: its caches survive between runs and suspensions.
import { randomUUID } from "node:crypto";
import { ProviderError } from "../core/provider.js";
import { sleep } from "../core/log.js";
const NAME = "instabox";
/** Instabox ends any single command after 10 minutes. */
const EXEC_CAP_SECONDS = 600;
const OPERATION_TIMEOUT_MS = 10 * 60_000;
const fail = (message, code, cause) => new ProviderError(message, code, NAME, { cause });
export function stateOf(state) {
    if (state === "running")
        return "running";
    if (state === "suspended" || state === "suspending")
        return "paused";
    if (state === "creating" || state === "starting" || state === "resuming")
        return "starting";
    return "stopped";
}
/** Server-sent events from `POST /v1/machines/{id}/exec`, fed in arbitrary chunks. */
export class SseParser {
    onEvent;
    #buffer = "";
    constructor(onEvent) {
        this.onEvent = onEvent;
    }
    push(text) {
        this.#buffer += text.replace(/\r\n/g, "\n");
        for (let at = this.#buffer.indexOf("\n\n"); at >= 0; at = this.#buffer.indexOf("\n\n")) {
            const frame = this.#buffer.slice(0, at);
            this.#buffer = this.#buffer.slice(at + 2);
            let event = "message";
            const data = [];
            for (const line of frame.split("\n")) {
                if (line.startsWith("event:"))
                    event = line.slice(6).trim();
                else if (line.startsWith("data:"))
                    data.push(line.slice(5).replace(/^ /, ""));
            }
            if (data.length)
                this.onEvent(event, data.join("\n"));
        }
    }
}
function errorOf(status, body) {
    let code = "unknown";
    let message = "";
    try {
        const parsed = JSON.parse(body);
        if (typeof parsed.error?.code === "string")
            code = parsed.error.code;
        if (typeof parsed.error?.message === "string")
            message = parsed.error.message;
    }
    catch {
        // Not JSON; the status says enough.
    }
    const kind = status === 404 || code === "not_found"
        ? "not_found"
        : status === 429 || code === "quota_exceeded" || code === "no_capacity"
            ? "quota"
            : status >= 500
                ? "unavailable"
                : status === 400 || status === 422
                    ? "invalid"
                    : "provider";
    return fail(`Instabox answered ${status} (${code})${message ? `: ${message.slice(0, 300)}` : ""}`, kind);
}
export function instabox(options = {}) {
    const base = (options.baseUrl ?? process.env.INSTABOX_API_URL ?? "https://api.instabox.sh").replace(/\/+$/, "");
    const doFetch = options.fetch ?? fetch;
    const apiKey = () => {
        const key = (options.apiKey ?? process.env.INSTABOX_API_KEY)?.trim();
        if (!key)
            throw fail("No Instabox API key: set INSTABOX_API_KEY or pass apiKey.", "invalid");
        return key;
    };
    /** One call with bounded retries: 429 always, 5xx and dropped connections only when replay is safe. */
    async function send(req) {
        const url = new URL(base + req.path);
        for (const [k, v] of Object.entries(req.query ?? {}))
            if (v !== undefined)
                url.searchParams.set(k, v);
        const idempotencyKey = req.idempotent ? randomUUID() : undefined;
        const replayable = req.method !== "POST" || idempotencyKey !== undefined;
        for (let attempt = 0;; attempt++) {
            const headers = new Headers({ "X-API-Key": apiKey(), "User-Agent": "agenthaul" });
            if (idempotencyKey)
                headers.set("Idempotency-Key", idempotencyKey);
            if (req.confirmDelete)
                headers.set("X-Confirm-Delete", req.confirmDelete);
            if (req.accept)
                headers.set("Accept", req.accept);
            let body;
            if (req.raw) {
                headers.set("Content-Type", "application/octet-stream");
                body = new Uint8Array(req.raw);
            }
            else if (req.json !== undefined) {
                headers.set("Content-Type", "application/json");
                body = JSON.stringify(req.json);
            }
            const timeout = AbortSignal.timeout(req.timeoutMs ?? 60_000);
            let res;
            try {
                res = await doFetch(url, {
                    method: req.method,
                    headers,
                    body,
                    signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
                    redirect: "error",
                });
            }
            catch (error) {
                if (req.signal?.aborted)
                    throw error;
                if (replayable && attempt < 4) {
                    await sleep(500 * 2 ** attempt);
                    continue;
                }
                throw fail(`Instabox ${req.method} ${req.path} failed: ${error.message}`, timeout.aborted ? "timeout" : "unavailable", error);
            }
            if (res.ok)
                return res;
            const text = await res.text().catch(() => "");
            const retry = res.status === 429 || (replayable && [502, 503, 504].includes(res.status));
            if (retry && attempt < 6) {
                const after = Number(res.headers.get("retry-after"));
                await sleep(Math.max(Number.isFinite(after) ? after * 1000 : 0, 500 * 2 ** attempt));
                continue;
            }
            throw errorOf(res.status, text);
        }
    }
    async function json(req) {
        const text = await (await send(req)).text();
        return (text ? JSON.parse(text) : undefined);
    }
    /** Long-polls an asynchronous operation until it succeeds; throws when it fails. */
    async function settle(op) {
        const deadline = Date.now() + OPERATION_TIMEOUT_MS;
        while (op.state !== "succeeded" && op.state !== "failed") {
            if (Date.now() > deadline)
                throw fail(`Instabox operation ${op.id} did not finish in time`, "timeout");
            op = await json({ method: "GET", path: `/v1/operations/${encodeURIComponent(op.id)}`, query: { wait: "25s" }, timeoutMs: 40_000 });
        }
        if (op.state === "failed") {
            const code = typeof op.error === "object" && op.error ? op.error.code : op.error;
            throw fail(`Instabox operation ${op.id} failed${code ? ` (${code})` : ""}`, "provider");
        }
        return op;
    }
    const machinePath = (id) => `/v1/machines/${encodeURIComponent(id)}`;
    async function byName(name) {
        let cursor;
        do {
            const page = await json({
                method: "GET",
                path: "/v1/machines",
                query: { limit: "200", cursor },
            });
            const hit = page.machines?.find((m) => m.name === name && m.state !== "deleting");
            if (hit)
                return hit;
            cursor = page.nextCursor ?? undefined;
        } while (cursor);
        throw fail(`No Instabox machine named ${name}`, "not_found");
    }
    async function destroy(id) {
        try {
            await settle(await json({ method: "DELETE", path: machinePath(id), idempotent: true, confirmDelete: id }));
        }
        catch (error) {
            if (error instanceof ProviderError && error.code === "not_found")
                return;
            throw error;
        }
    }
    return {
        name: NAME,
        maxExecMs: (EXEC_CAP_SECONDS - 10) * 1000,
        async create(input) {
            const from = input.from ?? options.template;
            const body = { name: `agenthaul-${randomUUID().slice(0, 8)}`, metadata: input.labels };
            if (from?.startsWith("sn_"))
                body.snapshotId = from;
            else if (from)
                body.templateId = from;
            if (input.lifetimeMinutes)
                body.deleteAfterSeconds = Math.min(86_400, Math.max(60, Math.round(input.lifetimeMinutes * 60)));
            const op = await json({ method: "POST", path: "/v1/machines", json: body, idempotent: true });
            try {
                await settle(op);
            }
            catch (error) {
                await destroy(op.machineId).catch(() => undefined);
                throw error;
            }
            return op.machineId;
        },
        async lookup({ id, name }) {
            const m = id ? await json({ method: "GET", path: machinePath(id) }) : await byName(name ?? "");
            return { id: m.id, state: stateOf(m.state) };
        },
        async wake(id) {
            const m = await json({ method: "GET", path: machinePath(id) });
            const action = m.state === "suspended" || m.state === "suspending" ? "resume" : m.state === "stopped" ? "start" : undefined;
            if (action)
                await settle(await json({ method: "POST", path: `${machinePath(id)}/${action}`, idempotent: true }));
        },
        async exec(id, script, { timeoutMs }) {
            const stdout = [];
            const stderr = [];
            let exit;
            let failure;
            const parser = new SseParser((event, data) => {
                let value;
                try {
                    value = JSON.parse(data);
                }
                catch {
                    return;
                }
                if (event === "stdout" || event === "stderr") {
                    if (typeof value.data === "string")
                        (event === "stdout" ? stdout : stderr).push(value.data);
                }
                else if (event === "exit") {
                    const timedOut = value.timedOut === true;
                    exit = { code: !timedOut && typeof value.exitCode === "number" ? value.exitCode : null, timedOut };
                }
                else if (event === "error") {
                    const e = (value.error ?? value);
                    failure = typeof e.code === "string" ? e.code : "unknown";
                }
            });
            const client = new AbortController();
            const timer = setTimeout(() => client.abort(), timeoutMs);
            const timedOut = () => ({ code: null, stdout: stdout.join(""), stderr: stderr.join(""), timedOut: true });
            try {
                let res;
                try {
                    res = await send({
                        method: "POST",
                        path: `${machinePath(id)}/exec`,
                        // The server's own limit backs up the client deadline; closing the stream kills the command.
                        json: { argv: ["bash", "-c", script], timeoutSeconds: Math.min(EXEC_CAP_SECONDS, Math.ceil(timeoutMs / 1000) + 1) },
                        accept: "text/event-stream",
                        signal: client.signal,
                        timeoutMs: timeoutMs + 30_000,
                    });
                }
                catch (error) {
                    if (client.signal.aborted)
                        return timedOut();
                    throw error;
                }
                const reader = res.body?.getReader();
                if (!reader)
                    throw fail("Instabox exec returned no stream", "provider");
                const decoder = new TextDecoder();
                try {
                    while (!exit && !failure) {
                        const chunk = await reader.read();
                        if (chunk.done)
                            break;
                        parser.push(decoder.decode(chunk.value, { stream: true }));
                    }
                }
                catch (error) {
                    if (client.signal.aborted)
                        return timedOut();
                    throw fail("Instabox exec stream broke", "unavailable", error);
                }
                finally {
                    await reader.cancel().catch(() => undefined);
                }
                if (failure)
                    throw fail(`Instabox exec failed (${failure})`, "provider");
                if (!exit) {
                    if (client.signal.aborted)
                        return timedOut();
                    throw fail("Instabox exec stream ended without an exit code", "unavailable");
                }
                return { code: exit.code, stdout: stdout.join(""), stderr: stderr.join(""), timedOut: exit.timedOut };
            }
            finally {
                clearTimeout(timer);
            }
        },
        async write(id, path, data) {
            await send({ method: "PUT", path: `${machinePath(id)}/files`, query: { path, parents: "true" }, raw: data, timeoutMs: 300_000 });
        },
        async read(id, path) {
            try {
                const res = await send({ method: "GET", path: `${machinePath(id)}/files/content`, query: { path }, timeoutMs: 300_000 });
                return new Uint8Array(await res.arrayBuffer());
            }
            catch (error) {
                if (error instanceof ProviderError && error.code === "not_found")
                    throw fail(`No such file: ${path}`, "not_found");
                throw error;
            }
        },
        destroy,
    };
}
//# sourceMappingURL=instabox.js.map