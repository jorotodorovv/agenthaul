// Detached jobs: a script runs in its own session on the machine, writing stdout, stderr, its
// pid and finally its exit code under ~/.agenthaul/jobs/<id>. agenthaul starts it with one short
// exec and then long-polls for new output with more short execs, so a job can outlive any
// provider's per-command cap, a dropped connection, or the exec that started it.

/** Most output bytes (per stream) one poll returns, so a poll answer stays small. */
export const POLL_CHUNK_BYTES = 2 * 1024 * 1024;

const dirOf = (id: string) => {
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`Invalid job id: ${id}`);
  return `"$HOME/.agenthaul/jobs/${id}"`;
};

/** Starts the job and prints its pid. Job directories older than a day are swept first. */
export function startScript(id: string, script: string): string {
  const d = dirOf(id);
  const payload = Buffer.from(script).toString("base64");
  return `set -e
mkdir -p "$HOME/.agenthaul/jobs"
find "$HOME/.agenthaul/jobs" -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
d=${d}
rm -rf "$d" && mkdir -p "$d"
printf %s '${payload}' | base64 -d > "$d/script"
setsid bash -c 'echo $$ > "$1/pid"; bash "$1/script"; echo $? > "$1/exit.tmp"; mv "$1/exit.tmp" "$1/exit"' _ "$d" > "$d/out" 2> "$d/err" < /dev/null &
for _ in $(seq 1 100); do [ -s "$d/pid" ] && break; sleep 0.05; done
cat "$d/pid"`;
}

/**
 * Waits up to `waitSeconds` for new output or the exit code, then prints a header line and the
 * new bytes of each stream (base64, at most POLL_CHUNK_BYTES each) after the given offsets.
 */
export function pollScript(id: string, outOffset: number, errOffset: number, waitSeconds: number): string {
  const d = dirOf(id);
  return `d=${d}
[ -d "$d" ] || { echo "AGENTHAUL-JOB missing"; exit 0; }
o=${outOffset}; e=${errOffset}; end=$((SECONDS + ${Math.max(0, Math.round(waitSeconds))}))
size() { stat -c %s "$1" 2>/dev/null || echo 0; }
while :; do
  [ -d "$d" ] || { echo "AGENTHAUL-JOB missing"; exit 0; }
  x=$(cat "$d/exit" 2>/dev/null || true)
  so=$(size "$d/out"); se=$(size "$d/err")
  if [ -n "$x" ] || [ "$so" -gt "$o" ] || [ "$se" -gt "$e" ] || [ "$SECONDS" -ge "$end" ]; then break; fi
  p=$(cat "$d/pid" 2>/dev/null || true)
  if [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null; then break; fi
  sleep 0.3
done
alive=1
if [ -z "$x" ] && ! kill -0 "$(cat "$d/pid" 2>/dev/null)" 2>/dev/null; then
  x=$(cat "$d/exit" 2>/dev/null || true)
  [ -n "$x" ] || alive=0
  so=$(size "$d/out"); se=$(size "$d/err")
fi
chunk() { n=$(($2 - $3)); [ "$n" -gt ${POLL_CHUNK_BYTES} ] && n=${POLL_CHUNK_BYTES}; [ "$n" -gt 0 ] && tail -c +$(($3 + 1)) "$d/$1" | head -c "$n" | base64 -w0; echo; }
echo "AGENTHAUL-JOB \${x:--} $so $se $alive"
chunk out "$so" "$o"
chunk err "$se" "$e"`;
}

/** Kills the job's whole process group: TERM, then KILL after a short grace. */
export function killScript(id: string): string {
  const d = dirOf(id);
  return `d=${d}
p=$(cat "$d/pid" 2>/dev/null) || exit 0
kill -TERM -- "-$p" 2>/dev/null || exit 0
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$p" 2>/dev/null || exit 0; sleep 0.2; done
kill -KILL -- "-$p" 2>/dev/null; true`;
}

export function cleanupScript(id: string): string {
  return `rm -rf ${dirOf(id)}`;
}

export type Poll =
  | { kind: "missing" }
  | {
      kind: "state";
      /** Exit code once the job ended, else undefined. */
      exit: number | undefined;
      outSize: number;
      errSize: number;
      /** False when the job is gone without an exit code (killed, or the machine restarted). */
      alive: boolean;
      out: Uint8Array;
      err: Uint8Array;
    };

/** Parses a poll's answer; throws on anything else, so a garbled answer is retried, not trusted. */
export function parsePoll(stdout: string): Poll {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => l.startsWith("AGENTHAUL-JOB "));
  if (at < 0) throw new Error(`Unexpected job poll answer: ${stdout.slice(0, 200)}`);
  const header = (lines[at] ?? "").split(" ");
  if (header[1] === "missing") return { kind: "missing" };
  const [, exit, outSize, errSize, alive] = header;
  const code = exit === "-" ? undefined : Number(exit);
  if (code !== undefined && !Number.isInteger(code)) throw new Error(`Unexpected job exit code: ${exit}`);
  const bytes = (b64: string | undefined) => new Uint8Array(Buffer.from((b64 ?? "").trim(), "base64"));
  return {
    kind: "state",
    exit: code,
    outSize: Number(outSize),
    errSize: Number(errSize),
    alive: alive !== "0",
    out: bytes(lines[at + 1]),
    err: bytes(lines[at + 2]),
  };
}

/** Splits streamed bytes into lines, keeping a partial last line until more arrives. */
export class LineSplitter {
  #decoder = new TextDecoder();
  #rest = "";

  constructor(private readonly onLine: (line: string) => void) {}

  push(bytes: Uint8Array): string {
    const text = this.#decoder.decode(bytes, { stream: true });
    const parts = (this.#rest + text).split("\n");
    this.#rest = parts.pop() ?? "";
    for (const line of parts) this.onLine(line.replace(/\r$/, ""));
    return text;
  }

  end(): string {
    const text = this.#decoder.decode();
    const last = this.#rest + text;
    this.#rest = "";
    if (last) this.onLine(last.replace(/\r$/, ""));
    return text;
  }
}
