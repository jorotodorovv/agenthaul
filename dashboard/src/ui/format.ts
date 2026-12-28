import type { AnsiSegment, BudgetUnit, ParsedLogLine, Run, ToolCategory } from "./types.js";

export const PALETTE = [
  "#3dd9b8", // teal
  "#6ea8fe", // blue
  "#a78bfa", // purple
  "#f5b762", // amber
  "#f472b6", // pink
  "#38bdf8", // sky
  "#fb7185", // rose
  "#94a3b8", // slate
];

export const STATUS_COLORS: Record<string, string> = {
  done: "#3dd9b8",
  failed: "#f87171",
  running: "#6ea8fe",
  cancelled: "#94a3b8",
  interrupted: "#fb923c",
  unknown: "#c084fc",
};

export function fmtNum(n: number, maxDecimals = 2): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: maxDecimals });
}

export function sum(values: (number | null | undefined)[]): number {
  let total = 0;
  for (const v of values) total += v ?? 0;
  return total;
}

export function dayLabel(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
}

export function formatMonthLabel(month: string): string {
  if (month === "all") return "All time";
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return dt.toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const totalSec = Math.round(sec);
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (mins < 60) return remSec ? `${mins}m ${remSec}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

export function formatMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "0m";
  if (minutes < 1) return `${Math.round(minutes * 60)}s`;
  if (minutes < 60) return `${minutes < 10 ? minutes.toFixed(1) : Math.round(minutes)}m`;
  const totalMin = Math.round(minutes);
  const hrs = Math.floor(totalMin / 60);
  const rem = totalMin % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes === 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(tsMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.round((nowMs - tsMs) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(tsMs).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function formatUnitValue(value: number, unit?: BudgetUnit | string): string {
  switch (unit) {
    case "usd":
      return value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
    case "vcpuHours":
      return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} vCPU-h`;
    case "phoneHours":
      return `${value.toFixed(value >= 10 ? 1 : 2)} phone-h`;
    case "machineMinutes":
      return formatMinutes(value);
    default:
      return `${fmtNum(value, 1)}${unit ? ` ${unit}` : ""}`;
  }
}

export function formatUnitLimit(limit: number, unit?: BudgetUnit | string): string {
  switch (unit) {
    case "usd":
      return `$${Number.isInteger(limit) ? limit : limit.toFixed(2)}`;
    case "vcpuHours":
      return `${Number.isInteger(limit) ? limit : limit.toFixed(1)} vCPU-h`;
    case "phoneHours":
      return `${Number.isInteger(limit) ? limit : limit.toFixed(1)} phone-h`;
    case "machineMinutes":
      return `${Number.isInteger(limit) ? limit : limit.toFixed(0)}m`;
    default:
      return `${fmtNum(limit, 1)}${unit ? ` ${unit}` : ""}`;
  }
}

export function shortPath(fullPath: string): string {
  if (!fullPath) return "—";
  const parts = fullPath.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return parts.slice(-2).join("/");
}

export function projectName(run: Run): string {
  const src = run.project || run.root;
  if (!src) return "unknown";
  const parts = src.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts.at(-1) ?? src;
}

export function toolCategory(tool: string): Exclude<ToolCategory, "all"> {
  const clean = tool.replace(/^agenthaul_/, "");
  if (clean === "check") return "check";
  if (clean === "run") return "run";
  if (clean.startsWith("phone") || clean === "phone") return "phone";
  if (clean.startsWith("ios")) return "ios";
  if (clean.startsWith("tool_")) return "tool";
  return "ops";
}

export function toolLabel(tool: string): string {
  const clean = tool.replace(/^agenthaul_/, "");
  if (clean.startsWith("tool_")) return clean.slice(5).replaceAll("_", " ");
  return clean.replaceAll("_", " ");
}

export function isCoreWorkloadTool(tool: string): boolean {
  const cat = toolCategory(tool);
  return cat === "check" || cat === "run" || cat === "ios" || tool === "agenthaul_phone_verify" || tool === "agenthaul_phone_maestro" || tool === "agenthaul_phone_shard";
}

export function cleanStepName(rawStep: string): string {
  if (!rawStep) return "";
  const checkMatch = /^check-(.+)-\d{10,}$/.exec(rawStep);
  if (checkMatch?.[1]) return checkMatch[1];
  const runMatch = /^run-\d{10,}$/.exec(rawStep);
  if (runMatch) return "run";
  return rawStep;
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (idx - lo);
}

export interface MonthPacing {
  elapsedDays: number;
  totalDays: number;
  elapsedPercent: number;
  dailyRate: number;
  projected: number | null;
  projectedPercent: number | null;
  daysUntilLimit: number | null;
  reliable: boolean;
}

export function computeMonthPacing(used: number, limit: number | undefined, month: string, nowMs = Date.now()): MonthPacing | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return null;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const startMs = Date.UTC(year, monthIdx, 1);
  const endMs = Date.UTC(year, monthIdx + 1, 1);
  const totalMs = endMs - startMs;
  const totalDays = Math.round(totalMs / 86_400_000);

  if (nowMs < startMs || nowMs >= endMs) return null;

  const elapsedMs = Math.max(60_000, nowMs - startMs);
  const elapsedDays = elapsedMs / 86_400_000;
  const elapsedPercent = Math.min(100, (elapsedMs / totalMs) * 100);
  const reliable = elapsedDays >= 1;
  const dailyRate = used / Math.max(elapsedDays, 1);
  const projected = reliable && used > 0 ? dailyRate * totalDays : null;
  const projectedPercent = projected !== null && limit && limit > 0 ? (projected / limit) * 100 : null;
  let daysUntilLimit: number | null = null;
  if (reliable && limit && limit > 0 && used < limit && dailyRate > 0) {
    const days = (limit - used) / dailyRate;
    if (days <= totalDays - elapsedDays) daysUntilLimit = days;
  }

  return {
    elapsedDays,
    totalDays,
    elapsedPercent,
    dailyRate,
    projected,
    projectedPercent,
    daysUntilLimit,
    reliable,
  };
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RE = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");
const STRIP_OTHER_ANSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[A-LN-Za-ln-z]|${ESC}\\][^${BEL}]*${BEL}`, "g");
const LINE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[([a-zA-Z0-9_-]+)\] (\S*) (.*)$/;
const ERROR_HINT_RE = /\b(error|failed|exception|fatal|panic|traceback|enoent|assertionerror)\b|✗|✕|ERR!/i;

const ANSI_FG: Record<number, string> = {
  30: "ansi-black",
  31: "ansi-red",
  32: "ansi-green",
  33: "ansi-yellow",
  34: "ansi-blue",
  35: "ansi-magenta",
  36: "ansi-cyan",
  37: "ansi-white",
  90: "ansi-bright-black",
  91: "ansi-bright-red",
  92: "ansi-bright-green",
  93: "ansi-bright-yellow",
  94: "ansi-bright-blue",
  95: "ansi-bright-magenta",
  96: "ansi-bright-cyan",
  97: "ansi-bright-white",
};

export function parseAnsi(input: string): { plain: string; segments: AnsiSegment[] } {
  const sanitized = input.replace(STRIP_OTHER_ANSI_RE, "");
  if (!sanitized.includes("\x1b[")) {
    return { plain: sanitized, segments: [{ text: sanitized }] };
  }
  const segments: AnsiSegment[] = [];
  let plain = "";
  let fg = "";
  let bold = false;
  let dim = false;
  let lastIndex = 0;

  ANSI_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_RE.exec(sanitized)) !== null) {
    if (match.index > lastIndex) {
      const text = sanitized.slice(lastIndex, match.index);
      plain += text;
      const cls = [fg, bold ? "ansi-bold" : "", dim ? "ansi-dim" : ""].filter(Boolean).join(" ");
      segments.push(cls ? { text, cls } : { text });
    }
    const codes = (match[1] || "0").split(";").map((n) => Number(n));
    for (const code of codes) {
      if (code === 0) {
        fg = "";
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) {
        fg = "";
      } else if (ANSI_FG[code]) {
        fg = ANSI_FG[code];
      }
    }
    lastIndex = ANSI_RE.lastIndex;
  }

  if (lastIndex < sanitized.length) {
    const text = sanitized.slice(lastIndex);
    plain += text;
    const cls = [fg, bold ? "ansi-bold" : "", dim ? "ansi-dim" : ""].filter(Boolean).join(" ");
    segments.push(cls ? { text, cls } : { text });
  }

  return { plain, segments: segments.length ? segments : [{ text: "" }] };
}

export function parseLogText(text: string): ParsedLogLine[] {
  if (!text) return [];
  const rawLines = text.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const out: ParsedLogLine[] = new Array(rawLines.length);

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const m = LINE_PREFIX_RE.exec(raw);
    if (m) {
      const tsRaw = m[1] ?? "";
      const stream = m[2] ?? "stdout";
      const rawStep = m[3] ?? "";
      const body = m[4] ?? "";
      const tsMs = Date.parse(tsRaw);
      const { plain, segments } = parseAnsi(body);
      const isErrorLike = stream === "error" || stream === "stderr" || ERROR_HINT_RE.test(plain);
      out[i] = {
        index: i + 1,
        raw,
        tsRaw,
        tsMs: Number.isFinite(tsMs) ? tsMs : null,
        stream,
        rawStep,
        step: cleanStepName(rawStep),
        body,
        plain,
        segments,
        isErrorLike,
      };
    } else {
      const { plain, segments } = parseAnsi(raw);
      out[i] = {
        index: i + 1,
        raw,
        tsRaw: "",
        tsMs: null,
        stream: "stdout",
        rawStep: "",
        step: "",
        body: raw,
        plain,
        segments,
        isErrorLike: ERROR_HINT_RE.test(plain),
      };
    }
  }
  return out;
}

export function formatClock(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
