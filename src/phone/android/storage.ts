export { DEFAULT_QUICK_BOOT_MIN_THROUGHPUT_MBPS, DEFAULT_QUICK_BOOT_TIMEOUT_SECONDS } from "../../shared/sdk/defaults.js";

const MIN_PROBE_BYTES = 16 * 1024 * 1024;
const PROJECTED_BUDGET_RATIO = 0.75;
const FALLBACK_SLOW_FIRST_EXEC_MS = 3_000;
const FALLBACK_SLOW_VM_CREATE_MS = 10_000;

export interface StorageProbeResult {
  status: "ok" | "small" | "timeout" | "missing" | "unavailable";
  sizeBytes: number;
  allocatedBytes: number;
  readBytes: number;
  elapsedMs: number;
}

export interface StorageWarmthOptions {
  /** Minimum sequential read throughput in MB/s required to attempt Quick Boot, or `false` to disable gating. */
  minThroughputMBps: number | false;
  /** Configured Quick Boot timeout in seconds, used to check projected `ram.bin` read time. */
  quickBootTimeoutSeconds: number;
  /** Measured latency of `first exec (KVM)` in milliseconds (secondary fallback if disk probe is unavailable). */
  firstExecMs?: number;
  /** Measured latency of `VM create` in milliseconds (secondary fallback if disk probe is unavailable). */
  vmCreateMs?: number;
}

export interface StorageWarmthDecision {
  cold: boolean;
  reason?: string;
  probe?: StorageProbeResult;
  throughputMBps?: number;
  projectedReadSeconds?: number;
}

/**
 * Check that `snapshot.pb` exists and probe sequential read throughput across distributed non-sparse
 * regions of `ram.bin` in under ~1s so cold copy-on-write snapshot storage is detected before QEMU starts.
 */
export function storageWarmthProbeScript(snapDirExpr: string): string {
  return `snap_dir=${snapDirExpr}
snap_pb="$snap_dir/snapshot.pb"
test -f "$snap_pb" || exit 1
echo "AGENTHAUL-SNAPSHOT-EXISTS"
ram_bin="$snap_dir/ram.bin"
if [ ! -s "$ram_bin" ] && [ -s "$snap_dir/ram.img" ]; then
  ram_bin="$snap_dir/ram.img"
fi
if [ ! -s "$ram_bin" ]; then
  echo "AGENTHAUL-STORAGE-PROBE status=missing size=0 alloc=0 read=0 ms=0"
  exit 0
fi
if command -v python3 >/dev/null 2>&1; then
  timeout 3 python3 - "$ram_bin" <<'PY' || echo "AGENTHAUL-STORAGE-PROBE status=timeout size=$(stat -c %s "$ram_bin" 2>/dev/null || echo 0) alloc=0 read=0 ms=3000"
import errno, os, sys, time

path = sys.argv[1]
try:
    st = os.stat(path)
except OSError:
    print("AGENTHAUL-STORAGE-PROBE status=unavailable size=0 alloc=0 read=0 ms=0")
    sys.exit(0)

size = st.st_size
alloc = min(size, st.st_blocks * 512) if getattr(st, "st_blocks", 0) > 0 else size
sample_target = 16 * 1024 * 1024
if size < sample_target or alloc < sample_target:
    print(f"AGENTHAUL-STORAGE-PROBE status=small size={size} alloc={alloc} read=0 ms=0")
    sys.exit(0)

chunk_size = 512 * 1024
per_region = 4 * 1024 * 1024
deadline = 1.0
seek_data = getattr(os, "SEEK_DATA", None)
offsets = [((size * pct) // 100) & ~4095 for pct in (10, 35, 60, 85)]
t0 = time.monotonic()
total_read = 0
last_end = 0
first_pos = None

def read_region(fd, want, limit):
    global total_read, last_end, first_pos
    pos = want
    if seek_data is not None:
        try:
            pos = os.lseek(fd, want, seek_data)
        except OSError as e:
            if e.errno == errno.ENXIO:
                return
            pos = want
            os.lseek(fd, pos, os.SEEK_SET)
    else:
        os.lseek(fd, pos, os.SEEK_SET)
    if pos < last_end:
        pos = last_end
        os.lseek(fd, pos, os.SEEK_SET)
    region_read = 0
    while region_read < limit and total_read < sample_target and (time.monotonic() - t0) < deadline:
        to_read = min(chunk_size, limit - region_read, sample_target - total_read)
        buf = os.read(fd, to_read)
        if not buf:
            break
        n = len(buf)
        if first_pos is None:
            first_pos = pos
        region_read += n
        total_read += n
    if region_read > 0:
        last_end = max(last_end, pos + region_read)

try:
    with open(path, "rb", buffering=0) as f:
        fd = f.fileno()
        for want in offsets:
            if time.monotonic() - t0 >= deadline or total_read >= sample_target:
                break
            if want < last_end:
                want = last_end
            if want >= size:
                break
            read_region(fd, want, per_region)
        if total_read < per_region and (time.monotonic() - t0) < deadline:
            fallback_cap = first_pos if first_pos is not None and first_pos > 0 else sample_target
            fallback_limit = min(sample_target - total_read, fallback_cap)
            if fallback_limit > 0:
                last_end = 0
                read_region(fd, 0, fallback_limit)
except OSError:
    print(f"AGENTHAUL-STORAGE-PROBE status=unavailable size={size} alloc={alloc} read=0 ms=0")
    sys.exit(0)

elapsed_ms = max(0.1, round((time.monotonic() - t0) * 1000, 2))
print(f"AGENTHAUL-STORAGE-PROBE status=ok size={size} alloc={alloc} read={total_read} ms={elapsed_ms}")
PY
else
  size="$(stat -c %s "$ram_bin" 2>/dev/null || echo 0)"
  if [ "$size" -lt 16777216 ] 2>/dev/null; then
    echo "AGENTHAUL-STORAGE-PROBE status=small size=$size alloc=$size read=0 ms=0"
  else
    read -r t0 _ < /proc/uptime 2>/dev/null || t0=0
    if timeout 2 dd if="$ram_bin" of=/dev/null bs=1M count=16 >/dev/null 2>&1; then
      read -r t1 _ < /proc/uptime 2>/dev/null || t1=0
      ms="$(awk -v a="$t0" -v b="$t1" 'BEGIN { d = (b - a) * 1000; if (d < 1) d = 1; printf "%.2f", d }')"
      echo "AGENTHAUL-STORAGE-PROBE status=ok size=$size alloc=$size read=16777216 ms=$ms"
    else
      echo "AGENTHAUL-STORAGE-PROBE status=timeout size=$size alloc=$size read=0 ms=2000"
    fi
  fi
fi`;
}

/** Parse the `AGENTHAUL-STORAGE-PROBE` line emitted by `storageWarmthProbeScript`. */
export function parseStorageProbeOutput(stdout: string): StorageProbeResult | undefined {
  const match = stdout.match(
    /^AGENTHAUL-STORAGE-PROBE status=(ok|small|timeout|missing|unavailable) size=(\d+) alloc=(\d+) read=(\d+) ms=(\d+(?:\.\d+)?)$/m,
  );
  if (!match) return undefined;
  const status = match[1] as StorageProbeResult["status"];
  const sizeBytes = Number(match[2]);
  const allocatedBytes = Number(match[3]);
  const readBytes = Number(match[4]);
  const elapsedMs = Number(match[5]);
  if (
    !Number.isFinite(sizeBytes) ||
    !Number.isFinite(allocatedBytes) ||
    !Number.isFinite(readBytes) ||
    !Number.isFinite(elapsedMs)
  ) {
    return undefined;
  }
  return { status, sizeBytes, allocatedBytes, readBytes, elapsedMs };
}

/** Decide whether snapshot storage is too cold for Quick Boot to beat cold boot reliably. */
export function evaluateStorageWarmth(
  probe: StorageProbeResult | undefined,
  options: StorageWarmthOptions,
): StorageWarmthDecision {
  if (options.minThroughputMBps === false) {
    return probe ? { cold: false, probe } : { cold: false };
  }
  if (!probe) {
    return { cold: false };
  }
  if (probe.status === "small" || probe.status === "missing") {
    return { cold: false, probe };
  }
  if (probe.status === "timeout") {
    return { cold: true, reason: "storage probe timed out reading ram.bin", probe };
  }
  if (probe.status === "unavailable") {
    if (
      options.firstExecMs !== undefined &&
      options.firstExecMs >= FALLBACK_SLOW_FIRST_EXEC_MS &&
      options.vmCreateMs !== undefined &&
      options.vmCreateMs >= FALLBACK_SLOW_VM_CREATE_MS
    ) {
      return {
        cold: true,
        reason: `slow VM startup (VM create ${(options.vmCreateMs / 1000).toFixed(1)}s, first exec ${(options.firstExecMs / 1000).toFixed(1)}s)`,
        probe,
      };
    }
    return { cold: false, probe };
  }

  const effectiveBytes =
    probe.allocatedBytes > 0 ? Math.min(probe.sizeBytes, probe.allocatedBytes) : probe.sizeBytes;
  if (effectiveBytes < MIN_PROBE_BYTES) {
    return { cold: false, probe };
  }
  if (probe.readBytes <= 0) {
    if (probe.elapsedMs >= 900) {
      return { cold: true, reason: `read 0 B from ram.bin in ${Math.round(probe.elapsedMs)}ms`, probe };
    }
    return { cold: false, probe };
  }

  const elapsedSec = Math.max(probe.elapsedMs, 0.1) / 1000;
  const bytesPerSec = probe.readBytes / elapsedSec;
  const throughputMBps = bytesPerSec / (1024 * 1024);
  const projectedReadSeconds = effectiveBytes / bytesPerSec;
  const sizeGiB = (effectiveBytes / (1024 * 1024 * 1024)).toFixed(2);

  if (throughputMBps < options.minThroughputMBps) {
    return {
      cold: true,
      reason: `${throughputMBps.toFixed(0)} MB/s < ${options.minThroughputMBps} MB/s threshold on ${sizeGiB} GiB ram.bin (est. ${projectedReadSeconds.toFixed(0)}s)`,
      probe,
      throughputMBps,
      projectedReadSeconds,
    };
  }
  const projectedLimit = options.quickBootTimeoutSeconds * PROJECTED_BUDGET_RATIO;
  if (projectedReadSeconds > projectedLimit) {
    return {
      cold: true,
      reason: `est. ${projectedReadSeconds.toFixed(0)}s to read ${sizeGiB} GiB ram.bin at ${throughputMBps.toFixed(0)} MB/s exceeds ${Math.round(projectedLimit)}s budget`,
      probe,
      throughputMBps,
      projectedReadSeconds,
    };
  }

  return { cold: false, probe, throughputMBps, projectedReadSeconds };
}

/**
 * Shell snippet that sequentially streams `ram.bin` into the Linux page cache in a detached
 * background session while QEMU initializes, turning random 4 KiB page faults into sequential
 * 4 MiB reads without blocking QEMU startup.
 */
export function ramPrewarmSnippet(ramBinExpr: string): string {
  return `ram_bin=${ramBinExpr}; if [ -s "$ram_bin" ]; then setsid bash -c 'exec -a agenthaul-ram-prewarm dd if="$1" of=/dev/null bs=4M' _ "$ram_bin" </dev/null >/dev/null 2>&1 & fi; `;
}
