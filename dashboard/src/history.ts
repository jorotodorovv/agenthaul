import { existsSync, readFileSync } from "node:fs";
import { appendLog, insertRun, type Run } from "./store.js";
import type { Dashboard, DashboardHost } from "../../src/mcp/dashboard.js";

interface SecretRedactor {
  clean(line: string): string;
  multiline: readonly (readonly string[])[];
}

const SECRET_NAME_RE = /secret|password|token|key|credential|auth/i;
const MIN_SECRET_LENGTH = 4;

function redactor(root: string, { envFiles, parseEnvFile, scanContent }: DashboardHost): SecretRedactor {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (value && SECRET_NAME_RE.test(name)) secrets.push(value);
  }
  for (const file of envFiles(root)) {
    if (!existsSync(file)) continue;
    for (const value of Object.values(parseEnvFile(readFileSync(file, "utf8")))) {
      if (value) secrets.push(value);
    }
  }
  const expanded = new Set<string>();
  const multi = new Set<string>();
  for (const raw of secrets) {
    if (!raw) continue;
    if (raw.length >= MIN_SECRET_LENGTH) expanded.add(raw);
    const normalized = raw.replace(/\r\n/g, "\n");
    if (normalized.length >= MIN_SECRET_LENGTH) expanded.add(normalized);
    const trimmed = normalized.replace(/^\n+|\n+$/g, "");
    if (trimmed.length >= MIN_SECRET_LENGTH) expanded.add(trimmed);
    for (const candidate of [normalized, trimmed]) {
      if (candidate.includes("\n") && candidate.length >= MIN_SECRET_LENGTH) {
        multi.add(candidate);
        expanded.add(candidate.replaceAll("\n", "\r\n"));
      }
    }
  }
  const values = [...expanded].sort((a, b) => b.length - a.length);
  const multiline = [...multi]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.split("\n"));
  return {
    multiline,
    clean(line: string) {
      for (const value of values) line = line.replaceAll(value, "[redacted]");
      line = line.replace(/Bearer\s+\S+|https?:\/\/[^\s/]+@|[?][^\s"]+/gi, "[redacted]");
      return scanContent("output", line).length ? "[redacted]" : line;
    },
  };
}

export const track: Dashboard["track"] = async (host, db, scope, id, tool, signal, cancellable, admit, fn) => {
  const root = process.cwd();
  const { git, observer } = host;
  const { clean, multiline } = redactor(root, host);
  let offset = 0;
  const run: Run = {
    id,
    tool,
    root,
    cancellable,
    project: process.env.AGENTHAUL_PROJECT ?? root,
    pid: process.pid,
    branch: git(root, ["branch", "--show-current"], { allowFail: true }).trim(),
    sha: git(root, ["rev-parse", "--verify", "HEAD"], { allowFail: true }).trim(),
    started: Date.now(),
    status: "running",
    stages: [],
  };
  db.transaction(() => insertRun(db, scope, run));
  const update = () => {
    try {
      db.run(
        "UPDATE runs SET metadata=?,provider=?,status=?,ended=? WHERE id=?",
        JSON.stringify(run),
        run.provider ?? null,
        run.status,
        run.ended ?? null,
        id,
      );
    } catch {
      /* A logging failure must never prevent remote cleanup. */
    }
  };
  // Batch chatty streams, but flush stages immediately so detached jobs stay visible.
  let failed = false;
  const pending: { stream: string; label: string; text: string }[] = [];
  let timer: NodeJS.Timeout | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    try {
      db.transaction(() => {
        for (const row of pending) offset = appendLog(db, id, row.stream, row.label, offset, row.text);
      });
    } catch {
      failed = true;
    }
    pending.length = 0;
  }
  type BufferedLine = { at: string; text: string };
  const buffers = new Map<string, { stream: string; step: string; lines: BufferedLine[] }>();
  function emit(stream: string, step: string, at: string, message: string) {
    const text = clean(message);
    if (stream === "stage") {
      db.run("INSERT INTO steps(run,at,name) VALUES(?,?,?)", id, Date.now(), text.slice(0, 200));
    }
    const label = clean(step);
    pending.push({ stream, label, text: `${at} [${stream}] ${label} ${text}\n` });
    if (stream === "stage" || pending.length >= 128) flush();
    else timer ??= setTimeout(flush, 100);
  }
  function couldPrefixAt(lines: readonly BufferedLine[], i: number) {
    const len = lines.length - i;
    const head = lines[i];
    if (!head) return false;
    for (const parts of multiline) {
      const firstPart = parts[0];
      if (firstPart === undefined || len >= parts.length || !head.text.endsWith(firstPart)) continue;
      let ok = true;
      for (let m = 1; m < len; m++) {
        if (lines[i + m]?.text !== parts[m]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }
  function matchAt(lines: readonly BufferedLine[], i: number, parts: readonly string[]) {
    if (i + parts.length > lines.length) return false;
    const firstPart = parts[0];
    const lastPart = parts[parts.length - 1];
    if (firstPart === undefined || lastPart === undefined) return false;
    if (!lines[i]?.text.endsWith(firstPart)) return false;
    for (let m = 1; m < parts.length - 1; m++) {
      if (lines[i + m]?.text !== parts[m]) return false;
    }
    return Boolean(lines[i + parts.length - 1]?.text.startsWith(lastPart));
  }
  function drainBuffer(entry: { stream: string; step: string; lines: BufferedLine[] }, final: boolean) {
    const { stream, step, lines } = entry;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (!final && couldPrefixAt(lines, i)) break;
        for (const parts of multiline) {
          if (!matchAt(lines, i, parts)) continue;
          const first = lines[i];
          const last = lines[i + parts.length - 1];
          const firstPart = parts[0];
          const lastPart = parts[parts.length - 1];
          if (!first || !last || firstPart === undefined || lastPart === undefined) continue;
          const before = first.text.slice(0, first.text.length - firstPart.length);
          const after = last.text.slice(lastPart.length);
          lines.splice(i, parts.length, { at: first.at, text: `${before}[redacted]${after}` });
          changed = true;
          break;
        }
        if (changed) break;
      }
    }
    while (lines.length > 0) {
      if (!final && couldPrefixAt(lines, 0)) break;
      const item = lines.shift();
      if (item) emit(stream, step, item.at, item.text);
    }
  }
  function line(stream: string, message: string, step = "") {
    if (failed || run.ended) return;
    try {
      const at = new Date().toISOString();
      if (!multiline.length) {
        emit(stream, step, at, message);
        return;
      }
      const key = `${stream}\0${step}`;
      let entry = buffers.get(key);
      if (!entry) {
        entry = { stream, step, lines: [] };
        buffers.set(key, entry);
      }
      for (const part of message.replace(/\r\n/g, "\n").split("\n")) {
        entry.lines.push({ at, text: part });
      }
      drainBuffer(entry, false);
      if (!entry.lines.length) buffers.delete(key);
    } catch {
      failed = true;
    }
  }
  try {
    const result = await observer.run(
      {
        signal,
        line,
        lease(state, ahead) {
          try {
            db.run("INSERT OR REPLACE INTO leases VALUES(?,?,?,?)", id, state, ahead ?? null, Date.now());
          } catch {
            /* best effort */
          }
        },
        admit(provider) {
          run.provider = provider;
          delete run.machine;
          delete run.owned;
          admit(provider);
          db.run("UPDATE runs SET provider=?,metadata=? WHERE id=?", provider, JSON.stringify(run), id);
        },
        machine(provider, machine, owned) {
          Object.assign(run, { provider, machine, owned });
          try {
            db.run("INSERT OR REPLACE INTO machines VALUES(?,?,?,?)", id, provider, machine, Number(owned));
          } catch {
            /* Cleanup must still run. */
          }
          update();
        },
        sync(files, bytes) {
          Object.assign(run, { files, bytes });
          update();
        },
      },
      fn,
    );
    run.status = result.isError ? "failed" : "done";
    const block = result.content[0];
    if (block?.type === "text" && !tool.startsWith("agenthaul_tool_")) {
      try {
        const data = JSON.parse(block.text);
        if (tool === "agenthaul_ios_run" && (data.status === "cancelled" || data.status === "unknown")) {
          run.status = data.status;
        }
        if (data.phone?.snapshot && data.phone.image) {
          db.run(
            "INSERT OR REPLACE INTO snapshots VALUES(?,?,?,?)",
            root,
            clean(data.phone.image),
            clean(data.phone.snapshot.label),
            Date.now(),
          );
        }
        for (const step of data.steps ?? []) {
          if (typeof step.name === "string" && typeof step.ms === "number")
            db.run(
              "INSERT INTO steps VALUES(?,?,?,?,?)",
              id,
              Date.now(),
              clean(step.name),
              step.ms,
              step.ok ? "done" : "failed",
            );
        }
        const details = Object.fromEntries(
          Object.entries(data).filter(([key]) =>
            [
              "code",
              "steps",
              "logsDir",
              "artifactsDir",
              "outDir",
              "error",
              "logcat",
              "maestro",
              "published",
              "url",
              "screenshots",
              "prCommentUrl",
            ].includes(key),
          ),
        );
        run.details = JSON.parse(JSON.stringify(details, (_, v) => (typeof v === "string" ? clean(v) : v)));
        if (data.logcat?.text) line("logcat", data.logcat.text);
        if (data.error) line("error", String(data.error));
      } catch {
        if (result.isError) line("error", block.text);
      }
    }
    return result;
  } catch (error) {
    run.status = "failed";
    line("error", String(error));
    throw error;
  } finally {
    if (signal.aborted && !(tool === "agenthaul_ios_run" && run.machine)) run.status = "cancelled";
    for (const entry of buffers.values()) {
      try {
        drainBuffer(entry, true);
      } catch {
        failed = true;
      }
    }
    buffers.clear();
    flush();
    run.ended = Date.now();
    update();
  }
};
