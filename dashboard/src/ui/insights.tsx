import { useMemo, useState } from "preact/hooks";
import {
  PALETTE,
  STATUS_COLORS,
  dayLabel,
  fmtNum,
  formatDuration,
  formatMinutes,
  isCoreWorkloadTool,
  percentile,
  sum,
  toolLabel,
} from "./format.js";
import type { Run, StatusSnapshot } from "./types.js";

type ChartMetric = "outcomes" | "providerMinutes" | "purposeMinutes" | "checkLatency" | "reapedSplit";
type BreakdownMode = "time" | "runs" | "failures";

interface StackedBarSeries {
  key: string;
  label: string;
  color: string;
  values: number[];
}

function StackedBarChart({
  days,
  series,
  valueFormat,
  unitLabel,
  onSelectDay,
}: {
  days: string[];
  series: StackedBarSeries[];
  valueFormat: (n: number) => string;
  unitLabel: string;
  onSelectDay?: (day: string) => void;
}) {
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visible = series.filter((s) => !hidden.has(s.key));
  const totals = days.map((_, i) => visible.reduce((acc, s) => acc + (s.values[i] ?? 0), 0));
  const maxVal = Math.max(...totals, 0);
  const hasData = maxVal > 0;

  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const width = 760;
  const height = 230;
  const padLeft = 56;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const stepX = days.length ? plotW / days.length : plotW;
  const barW = Math.max(6, Math.min(34, stepX * 0.64));
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const labelEvery = days.length > 20 ? 5 : days.length > 10 ? 2 : 1;

  const hoverDay = hoverIdx !== null ? days[hoverIdx] : null;
  const hoverTotal = hoverIdx !== null ? (totals[hoverIdx] ?? 0) : 0;

  return (
    <div class="chart-box">
      <div class="chart-legend">
        {series.map((s) => {
          const isOff = hidden.has(s.key);
          const total = sum(s.values);
          return (
            <button
              key={s.key}
              type="button"
              class={`legend-pill ${isOff ? "off" : ""}`}
              onClick={() => toggleSeries(s.key)}
              title="Click to toggle series"
            >
              <i class="dot" style={{ background: s.color }} />
              <span>{s.label}</span>
              <span class="muted">{valueFormat(total)}</span>
            </button>
          );
        })}
      </div>

      {!hasData ? (
        <div class="chart-empty">No recorded activity for this metric in the selected range.</div>
      ) : (
        <div class="svg-wrap" onMouseLeave={() => setHoverIdx(null)}>
          <svg viewBox={`0 0 ${width} ${height}`} class="svg-chart" role="img" aria-label={`Daily ${unitLabel}`}>
            {ticks.map((t) => {
              const y = padTop + plotH * (1 - t);
              const val = maxVal * t;
              return (
                <g key={t}>
                  <line x1={padLeft} x2={width - padRight} y1={y} y2={y} class="grid-line" />
                  <text x={padLeft - 8} y={y + 4} text-anchor="end" class="axis-label">
                    {valueFormat(val)}
                  </text>
                </g>
              );
            })}

            {days.map((day, idx) => {
              const cx = padLeft + idx * stepX + stepX / 2;
              const x = cx - barW / 2;
              let acc = 0;
              const isHover = hoverIdx === idx;
              return (
                <g
                  key={day}
                  class={onSelectDay ? "bar-group clickable" : "bar-group"}
                  onMouseEnter={() => setHoverIdx(idx)}
                  onClick={() => onSelectDay?.(day)}
                >
                  <rect
                    x={padLeft + idx * stepX}
                    y={padTop}
                    width={stepX}
                    height={plotH}
                    class={isHover ? "bar-hover-bg" : "bar-hit"}
                  />
                  {visible.map((s) => {
                    const v = s.values[idx] ?? 0;
                    if (v <= 0) return null;
                    const segH = (v / maxVal) * plotH;
                    const y = padTop + plotH - ((acc + v) / maxVal) * plotH;
                    acc += v;
                    return (
                      <rect
                        key={s.key}
                        x={x}
                        y={y}
                        width={barW}
                        height={Math.max(1.5, segH)}
                        rx={2}
                        fill={s.color}
                        opacity={hoverIdx === null || isHover ? 0.92 : 0.45}
                      />
                    );
                  })}
                  {(idx % labelEvery === 0 || idx === days.length - 1) && (
                    <text x={cx} y={height - 8} text-anchor="middle" class="axis-label">
                      {dayLabel(day)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {hoverIdx !== null && hoverDay && (
            <div
              class="chart-tooltip"
              style={{
                left: `${Math.min(72, Math.max(4, ((hoverIdx + 0.5) / days.length) * 100 - 12))}%`,
              }}
            >
              <div class="tt-head">
                <strong>{dayLabel(hoverDay)}</strong>
                <span>{valueFormat(hoverTotal)}</span>
              </div>
              <div class="tt-rows">
                {visible
                  .map((s) => ({ ...s, val: s.values[hoverIdx] ?? 0 }))
                  .filter((s) => s.val > 0)
                  .sort((a, b) => b.val - a.val)
                  .map((s) => (
                    <div key={s.key} class="tt-row">
                      <i class="dot" style={{ background: s.color }} />
                      <span>{s.label}</span>
                      <strong>{valueFormat(s.val)}</strong>
                    </div>
                  ))}
              </div>
              {onSelectDay && <div class="tt-hint">Click bar to filter runs for this day</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function LatencyChart({
  days,
  p50,
  p95,
  counts,
  onSelectDay,
}: {
  days: string[];
  p50: (number | null)[];
  p95: (number | null)[];
  counts: number[];
  onSelectDay?: (day: string) => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const allVals = [...p50, ...p95].filter((v): v is number => v !== null);
  const maxVal = Math.max(...allVals, 0);
  if (!allVals.length) {
    return <div class="chart-empty">No completed check runs in this range.</div>;
  }

  const width = 760;
  const height = 230;
  const padLeft = 56;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const stepX = days.length ? plotW / days.length : plotW;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const labelEvery = days.length > 20 ? 5 : days.length > 10 ? 2 : 1;

  const pointsFor = (arr: (number | null)[]) =>
    arr
      .map((v, i) => (v === null ? null : { i, x: padLeft + i * stepX + stepX / 2, y: padTop + plotH * (1 - v / maxVal), v }))
      .filter((pt): pt is { i: number; x: number; y: number; v: number } => pt !== null);

  const p50Pts = pointsFor(p50);
  const p95Pts = pointsFor(p95);
  const pathFrom = (pts: { x: number; y: number }[]) =>
    pts.map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");

  return (
    <div class="chart-box">
      <div class="chart-legend">
        <span class="legend-pill static">
          <i class="dot" style={{ background: PALETTE[0] }} />
          <span>Median (p50)</span>
        </span>
        <span class="legend-pill static">
          <i class="dot" style={{ background: PALETTE[3] }} />
          <span>95th pct (p95)</span>
        </span>
      </div>
      <div class="svg-wrap" onMouseLeave={() => setHoverIdx(null)}>
        <svg viewBox={`0 0 ${width} ${height}`} class="svg-chart" role="img" aria-label="Daily check duration">
          {ticks.map((t) => {
            const y = padTop + plotH * (1 - t);
            return (
              <g key={t}>
                <line x1={padLeft} x2={width - padRight} y1={y} y2={y} class="grid-line" />
                <text x={padLeft - 8} y={y + 4} text-anchor="end" class="axis-label">
                  {formatDuration(maxVal * t)}
                </text>
              </g>
            );
          })}
          {days.map((day, idx) => {
            const cx = padLeft + idx * stepX + stepX / 2;
            const isHover = hoverIdx === idx;
            return (
              <g
                key={day}
                class={onSelectDay ? "clickable" : ""}
                onMouseEnter={() => setHoverIdx(idx)}
                onClick={() => onSelectDay?.(day)}
              >
                <rect
                  x={padLeft + idx * stepX}
                  y={padTop}
                  width={stepX}
                  height={plotH}
                  class={isHover ? "bar-hover-bg" : "bar-hit"}
                />
                {(idx % labelEvery === 0 || idx === days.length - 1) && (
                  <text x={cx} y={height - 8} text-anchor="middle" class="axis-label">
                    {dayLabel(day)}
                  </text>
                )}
              </g>
            );
          })}
          {p95Pts.length > 1 && <path d={pathFrom(p95Pts)} fill="none" stroke={PALETTE[3]} stroke-width={2} stroke-dasharray="4 3" />}
          {p50Pts.length > 1 && <path d={pathFrom(p50Pts)} fill="none" stroke={PALETTE[0]} stroke-width={2.5} />}
          {p95Pts.map((pt) => (
            <circle key={`95-${pt.i}`} cx={pt.x} cy={pt.y} r={hoverIdx === pt.i ? 5 : 3.5} fill={PALETTE[3]} />
          ))}
          {p50Pts.map((pt) => (
            <circle key={`50-${pt.i}`} cx={pt.x} cy={pt.y} r={hoverIdx === pt.i ? 5.5 : 4} fill={PALETTE[0]} />
          ))}
        </svg>
        {hoverIdx !== null && days[hoverIdx] && (() => {
          const hoveredDay = days[hoverIdx] ?? "";
          const p50Val = p50[hoverIdx];
          const p95Val = p95[hoverIdx];
          return (
            <div
              class="chart-tooltip"
              style={{
                left: `${Math.min(72, Math.max(4, ((hoverIdx + 0.5) / days.length) * 100 - 12))}%`,
              }}
            >
              <div class="tt-head">
                <strong>{dayLabel(hoveredDay)}</strong>
                <span>{counts[hoverIdx]} checks</span>
              </div>
              <div class="tt-rows">
                <div class="tt-row">
                  <i class="dot" style={{ background: PALETTE[0] }} />
                  <span>Median (p50)</span>
                  <strong>{p50Val != null ? formatDuration(p50Val) : "—"}</strong>
                </div>
                <div class="tt-row">
                  <i class="dot" style={{ background: PALETTE[3] }} />
                  <span>p95</span>
                  <strong>{p95Val != null ? formatDuration(p95Val) : "—"}</strong>
                </div>
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}

export function InsightsView({
  data,
  periodDays,
  projectFilter,
  onChangePeriod,
  onJumpToLogs,
  onOpenUsage,
}: {
  data: StatusSnapshot;
  periodDays: number;
  projectFilter: string;
  onChangePeriod: (days: number) => void;
  onJumpToLogs: (preset: { day?: string; tool?: string; status?: string; search?: string }) => void;
  onOpenUsage: () => void;
}) {
  const [metric, setMetric] = useState<ChartMetric>("outcomes");
  const [breakdownMode, setBreakdownMode] = useState<BreakdownMode>("time");
  const [coreOnlyRate, setCoreOnlyRate] = useState(true);

  const days = useMemo(
    () =>
      Array.from({ length: periodDays }, (_, i) =>
        new Date(Date.now() - (periodDays - i - 1) * 86_400_000).toISOString().slice(0, 10),
      ),
    [periodDays, data],
  );
  const daySet = useMemo(() => new Set(days), [days]);

  const scopedRuns = useMemo(() => {
    const startMs = Date.parse(`${days[0]}T00:00:00Z`);
    const prevStartMs = startMs - periodDays * 86_400_000;
    const all = projectFilter ? data.runs.filter((r) => r.root === projectFilter || r.project === projectFilter) : data.runs;
    const current = all.filter((r) => r.started >= startMs);
    const previous = all.filter((r) => r.started >= prevStartMs && r.started < startMs);
    return { current, previous };
  }, [data.runs, days, periodDays, projectFilter]);

  const dailyInRange = useMemo(() => data.daily.filter((r) => daySet.has(r.day)), [data.daily, daySet]);

  const kpis = useMemo(() => {
    const pickKnown = (list: Run[]) =>
      list.filter((r) => ["done", "failed"].includes(r.status) && (!coreOnlyRate || isCoreWorkloadTool(r.tool)));
    const curKnown = pickKnown(scopedRuns.current);
    const prevKnown = pickKnown(scopedRuns.previous);
    const curRate = curKnown.length ? (100 * curKnown.filter((r) => r.status === "done").length) / curKnown.length : null;
    const prevRate = prevKnown.length ? (100 * prevKnown.filter((r) => r.status === "done").length) / prevKnown.length : null;
    const rateDelta = curRate !== null && prevRate !== null ? curRate - prevRate : null;

    const totalMinutes = sum(dailyInRange.map((d) => d.machineMinutes));
    const reapedMinutes = sum(dailyInRange.map((d) => d.reapedMinutes ?? 0));
    const totalSessions = sum(dailyInRange.map((d) => d.count));

    const checkDurs = scopedRuns.current
      .filter((r) => r.tool === "agenthaul_check" && r.ended != null && r.status === "done")
      .map((r) => (r.ended ?? r.started) - r.started);
    const prevCheckDurs = scopedRuns.previous
      .filter((r) => r.tool === "agenthaul_check" && r.ended != null && r.status === "done")
      .map((r) => (r.ended ?? r.started) - r.started);
    const p50Check = percentile(checkDurs, 0.5);
    const p95Check = percentile(checkDurs, 0.95);
    const prevP50Check = percentile(prevCheckDurs, 0.5);

    const runningCount = scopedRuns.current.filter((r) => !r.ended).length;
    const staleActive = (data.activeSessions ?? []).filter((s) => s.expired).length;
    const budgetAlerts = data.usage.warnings.length;

    return {
      curKnown,
      curRate,
      rateDelta,
      totalMinutes,
      reapedMinutes,
      totalSessions,
      checkCount: checkDurs.length,
      p50Check,
      p95Check,
      p50Delta: p50Check !== null && prevP50Check !== null ? p50Check - prevP50Check : null,
      runningCount,
      staleActive,
      budgetAlerts,
    };
  }, [scopedRuns, dailyInRange, coreOnlyRate, data.activeSessions, data.usage.warnings.length]);

  const outcomeSeries = useMemo<StackedBarSeries[]>(() => {
    const statuses = [
      { key: "done", label: "Passed", color: STATUS_COLORS.done ?? "#3dd9b8" },
      { key: "failed", label: "Failed", color: STATUS_COLORS.failed ?? "#f87171" },
      { key: "cancelled", label: "Cancelled", color: STATUS_COLORS.cancelled ?? "#94a3b8" },
      { key: "other", label: "Other", color: STATUS_COLORS.unknown ?? "#c084fc" },
    ];
    return statuses
      .map((st) => ({
        ...st,
        values: days.map(
          (day) =>
            scopedRuns.current.filter((r) => {
              if (new Date(r.started).toISOString().slice(0, 10) !== day) return false;
              if (st.key === "other") return !["done", "failed", "cancelled"].includes(r.status);
              return r.status === st.key;
            }).length,
        ),
      }))
      .filter((s) => sum(s.values) > 0);
  }, [days, scopedRuns.current]);

  const providerMinuteSeries = useMemo<StackedBarSeries[]>(() => {
    const providers = [...new Set(dailyInRange.map((d) => d.provider))].sort();
    return providers.map((prov, i) => ({
      key: prov,
      label: prov,
      color: PALETTE[i % PALETTE.length] ?? "#3dd9b8",
      values: days.map((day) =>
        sum(dailyInRange.filter((d) => d.day === day && d.provider === prov).map((d) => d.machineMinutes)),
      ),
    }));
  }, [days, dailyInRange]);

  const purposeMinuteSeries = useMemo<StackedBarSeries[]>(() => {
    const normalizePurpose = (p: string) => (p.startsWith("phone-diag") ? "phone-diag" : p);
    const totalsByP = new Map<string, number>();
    for (const d of dailyInRange) {
      const p = normalizePurpose(d.purpose);
      totalsByP.set(p, (totalsByP.get(p) ?? 0) + d.machineMinutes);
    }
    const ordered = [...totalsByP.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
    return ordered.map((purp, i) => ({
      key: purp,
      label: purp,
      color: PALETTE[i % PALETTE.length] ?? "#3dd9b8",
      values: days.map((day) =>
        sum(
          dailyInRange
            .filter((d) => d.day === day && normalizePurpose(d.purpose) === purp)
            .map((d) => d.machineMinutes),
        ),
      ),
    }));
  }, [days, dailyInRange]);

  const reapedSeries = useMemo<StackedBarSeries[]>(
    () => [
      {
        key: "normal",
        label: "Completed compute",
        color: PALETTE[0] ?? "#3dd9b8",
        values: days.map((day) =>
          sum(
            dailyInRange
              .filter((d) => d.day === day)
              .map((d) => Math.max(0, d.machineMinutes - (d.reapedMinutes ?? 0))),
          ),
        ),
      },
      {
        key: "reaped",
        label: "Reaped / leaked",
        color: PALETTE[3] ?? "#f5b762",
        values: days.map((day) => sum(dailyInRange.filter((d) => d.day === day).map((d) => d.reapedMinutes ?? 0))),
      },
    ],
    [days, dailyInRange],
  );

  const checkLatencyByDay = useMemo(() => {
    const p50: (number | null)[] = [];
    const p95: (number | null)[] = [];
    const counts: number[] = [];
    for (const day of days) {
      const durs = scopedRuns.current
        .filter((r) => r.tool === "agenthaul_check" && r.ended != null && new Date(r.started).toISOString().slice(0, 10) === day)
        .map((r) => (r.ended ?? r.started) - r.started);
      counts.push(durs.length);
      p50.push(percentile(durs, 0.5));
      p95.push(percentile(durs, 0.95));
    }
    return { p50, p95, counts };
  }, [days, scopedRuns.current]);

  const stepStats = useMemo(() => {
    const map = new Map<string, { durs: number[]; ok: number; failed: number }>();
    for (const r of scopedRuns.current) {
      for (const s of r.details?.steps ?? []) {
        let entry = map.get(s.name);
        if (!entry) {
          entry = { durs: [], ok: 0, failed: 0 };
          map.set(s.name, entry);
        }
        entry.durs.push(s.ms);
        if (s.ok) entry.ok++;
        else entry.failed++;
      }
    }
    return [...map.entries()]
      .map(([name, info]) => ({
        name,
        runs: info.ok + info.failed,
        ok: info.ok,
        failed: info.failed,
        failRate: (100 * info.failed) / Math.max(1, info.ok + info.failed),
        p50: percentile(info.durs, 0.5) ?? 0,
        p95: percentile(info.durs, 0.95) ?? 0,
        avg: sum(info.durs) / Math.max(1, info.durs.length),
      }))
      .sort((a, b) => b.p50 - a.p50);
  }, [scopedRuns.current]);

  const workloadRows = useMemo(() => {
    if (breakdownMode === "time") {
      const byP = new Map<string, { minutes: number; sessions: number; reaped: number }>();
      for (const d of dailyInRange) {
        const key = d.purpose.startsWith("phone-diag") ? "phone-diag" : d.purpose;
        const cur = byP.get(key) ?? { minutes: 0, sessions: 0, reaped: 0 };
        cur.minutes += d.machineMinutes;
        cur.sessions += d.count;
        cur.reaped += d.reapedMinutes ?? 0;
        byP.set(key, cur);
      }
      const total = sum([...byP.values()].map((v) => v.minutes)) || 1;
      return [...byP.entries()]
        .map(([label, v]) => ({
          key: label,
          label,
          value: v.minutes,
          display: formatMinutes(v.minutes),
          sub: `${v.sessions} sessions${v.reaped > 0 ? ` · ${formatMinutes(v.reaped)} reaped` : ""}`,
          pct: (v.minutes / total) * 100,
          tool: undefined as string | undefined,
          status: undefined as string | undefined,
        }))
        .sort((a, b) => b.value - a.value);
    }

    const byTool = new Map<string, { total: number; failed: number; done: number; durMs: number }>();
    for (const r of scopedRuns.current) {
      const cur = byTool.get(r.tool) ?? { total: 0, failed: 0, done: 0, durMs: 0 };
      cur.total++;
      if (r.status === "failed") cur.failed++;
      if (r.status === "done") cur.done++;
      if (r.ended) cur.durMs += r.ended - r.started;
      byTool.set(r.tool, cur);
    }

    if (breakdownMode === "failures") {
      const failing = [...byTool.entries()].filter(([, v]) => v.failed > 0);
      const maxFail = Math.max(...failing.map(([, v]) => v.failed), 1);
      return failing
        .map(([tool, v]) => ({
          key: tool,
          label: toolLabel(tool),
          value: v.failed,
          display: `${v.failed} failed`,
          sub: `${((100 * v.failed) / Math.max(1, v.done + v.failed)).toFixed(0)}% fail rate (${v.total} runs)`,
          pct: (v.failed / maxFail) * 100,
          tool,
          status: "failed",
        }))
        .sort((a, b) => b.value - a.value);
    }

    const total = scopedRuns.current.length || 1;
    return [...byTool.entries()]
      .map(([tool, v]) => ({
        key: tool,
        label: toolLabel(tool),
        value: v.total,
        display: `${v.total} runs`,
        sub: `${v.failed ? `${v.failed} failed · ` : ""}avg ${formatDuration(v.durMs / Math.max(1, v.total))}`,
        pct: (v.total / total) * 100,
        tool,
        status: undefined as string | undefined,
      }))
      .sort((a, b) => b.value - a.value);
  }, [breakdownMode, dailyInRange, scopedRuns.current]);

  const maxStepP95 = Math.max(...stepStats.map((s) => s.p95), 1);

  return (
    <div class="view-stack">
      <div class="view-head">
        <div>
          <h1>Overview & Insights</h1>
          <p class="muted">
            {days[0] ? dayLabel(days[0]) : ""} – {days[days.length - 1] ? dayLabel(days[days.length - 1] ?? "") : ""} UTC · Click any bar or row to jump into filtered logs
          </p>
        </div>
        <div class="segmented" role="group" aria-label="Insights period">
          {[7, 14, 30].map((d) => (
            <button key={d} type="button" aria-pressed={periodDays === d} onClick={() => onChangePeriod(d)}>
              {d}d
            </button>
          ))}
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">{coreOnlyRate ? "Core workload pass rate" : "All-tool pass rate"}</span>
            <button
              type="button"
              class="mini-btn"
              onClick={() => setCoreOnlyRate((v) => !v)}
              title="Toggle excluding small helper & tap calls from pass rate"
            >
              {coreOnlyRate ? "Core" : "All"}
            </button>
          </div>
          <div class="kpi-val">
            {kpis.curRate === null ? "—" : `${kpis.curRate.toFixed(1)}%`}
            {kpis.rateDelta !== null && (
              <span class={`delta ${kpis.rateDelta >= 0 ? "good" : "bad"}`}>
                {kpis.rateDelta >= 0 ? "+" : ""}
                {kpis.rateDelta.toFixed(1)}pp
              </span>
            )}
          </div>
          <div class="kpi-sub">
            {kpis.curKnown.length
              ? `${kpis.curKnown.filter((r) => r.status === "done").length} passed · ${kpis.curKnown.filter((r) => r.status === "failed").length} failed`
              : "No completed runs in range"}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Compute time</span>
            <span class="muted">{kpis.totalSessions} sessions</span>
          </div>
          <div class="kpi-val">{formatMinutes(kpis.totalMinutes)}</div>
          <div class="kpi-sub">
            {kpis.reapedMinutes > 0 ? (
              <span class="warn-text">
                Includes {formatMinutes(kpis.reapedMinutes)} ({((100 * kpis.reapedMinutes) / Math.max(1, kpis.totalMinutes)).toFixed(0)}%) reaped
              </span>
            ) : (
              "Zero reaped waste in this period"
            )}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Check speed (p50)</span>
            <span class="muted">{kpis.checkCount} checks</span>
          </div>
          <div class="kpi-val">
            {kpis.p50Check === null ? "—" : formatDuration(kpis.p50Check)}
            {kpis.p50Delta !== null && Math.abs(kpis.p50Delta) >= 500 && (
              <span class={`delta ${kpis.p50Delta <= 0 ? "good" : "bad"}`}>
                {kpis.p50Delta <= 0 ? "−" : "+"}
                {formatDuration(Math.abs(kpis.p50Delta))}
              </span>
            )}
          </div>
          <div class="kpi-sub">
            {kpis.p95Check !== null ? `p95: ${formatDuration(kpis.p95Check)}` : "No passing checks in range"}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Live & alerts</span>
            {kpis.budgetAlerts > 0 && (
              <button type="button" class="mini-btn warn-chip" onClick={onOpenUsage}>
                {kpis.budgetAlerts} quota alert
              </button>
            )}
          </div>
          <div class="kpi-val">
            {kpis.runningCount} <span class="kpi-unit">running</span>
          </div>
          <div class="kpi-sub">
            Phones {data.phones.length}/{data.maxPhones}
            {kpis.staleActive > 0 ? ` · ${kpis.staleActive} expired active session` : " · All clear"}
          </div>
        </div>
      </div>

      <section class="panel">
        <div class="panel-head">
          <div>
            <h2>Daily activity</h2>
            <p class="muted">
              {metric === "outcomes" && "Run outcomes per UTC day — spot failure spikes immediately"}
              {metric === "providerMinutes" && "Total compute time stacked by provider"}
              {metric === "purposeMinutes" && "Total compute time stacked by workload purpose"}
              {metric === "checkLatency" && "Daily median (p50) and 95th percentile duration of agenthaul_check runs"}
              {metric === "reapedSplit" && "Completed machine time vs time wasted by expired/reaped VMs"}
            </p>
          </div>
          <div class="segmented" role="group" aria-label="Chart metric">
            {(
              [
                ["outcomes", "Outcomes"],
                ["providerMinutes", "By provider"],
                ["purposeMinutes", "By purpose"],
                ["checkLatency", "Check speed"],
                ["reapedSplit", "Reaped waste"],
              ] as const
            ).map(([id, label]) => (
              <button key={id} type="button" aria-pressed={metric === id} onClick={() => setMetric(id)}>
                {label}
              </button>
            ))}
          </div>
        </div>

        {metric === "outcomes" && (
          <StackedBarChart
            days={days}
            series={outcomeSeries}
            valueFormat={(n) => `${Math.round(n)}`}
            unitLabel="runs"
            onSelectDay={(day) => onJumpToLogs({ day })}
          />
        )}
        {metric === "providerMinutes" && (
          <StackedBarChart
            days={days}
            series={providerMinuteSeries}
            valueFormat={(n) => formatMinutes(n)}
            unitLabel="compute minutes"
            onSelectDay={(day) => onJumpToLogs({ day })}
          />
        )}
        {metric === "purposeMinutes" && (
          <StackedBarChart
            days={days}
            series={purposeMinuteSeries}
            valueFormat={(n) => formatMinutes(n)}
            unitLabel="compute minutes"
            onSelectDay={(day) => onJumpToLogs({ day })}
          />
        )}
        {metric === "reapedSplit" && (
          <StackedBarChart
            days={days}
            series={reapedSeries}
            valueFormat={(n) => formatMinutes(n)}
            unitLabel="compute minutes"
            onSelectDay={(day) => onJumpToLogs({ day })}
          />
        )}
        {metric === "checkLatency" && (
          <LatencyChart
            days={days}
            p50={checkLatencyByDay.p50}
            p95={checkLatencyByDay.p95}
            counts={checkLatencyByDay.counts}
            onSelectDay={(day) => onJumpToLogs({ day, tool: "agenthaul_check" })}
          />
        )}
      </section>

      <div class="two-col">
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Check step performance</h2>
              <p class="muted">Median (solid) and p95 (translucent) duration per step</p>
            </div>
          </div>
          {!stepStats.length ? (
            <div class="chart-empty">No check step timings recorded in this period.</div>
          ) : (
            <div class="hbar-list">
              {stepStats.map((st) => (
                <button
                  key={st.name}
                  type="button"
                  class="hbar-row clickable"
                  onClick={() =>
                    onJumpToLogs({
                      tool: "agenthaul_check",
                      status: st.failed > 0 ? "failed" : undefined,
                      search: st.name,
                    })
                  }
                  title={`Avg ${formatDuration(st.avg)} · ${st.ok} passed, ${st.failed} failed`}
                >
                  <div class="hbar-meta">
                    <span class="hbar-name">
                      <strong>{st.name}</strong>
                      {st.failed > 0 && (
                        <span class="pill status-failed mini-pill">
                          {st.failed} failed ({st.failRate.toFixed(0)}%)
                        </span>
                      )}
                    </span>
                    <span class="mono hbar-nums">
                      <strong>{formatDuration(st.p50)}</strong>
                      <span class="muted"> p95 {formatDuration(st.p95)} · {st.runs}×</span>
                    </span>
                  </div>
                  <div class="hbar-track">
                    <div
                      class="hbar-fill p95"
                      style={{ width: `${Math.min(100, (st.p95 / maxStepP95) * 100)}%` }}
                    />
                    <div
                      class={`hbar-fill p50 ${st.failed > 0 ? "has-fail" : ""}`}
                      style={{ width: `${Math.min(100, (st.p50 / maxStepP95) * 100)}%` }}
                    />
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section class="panel">
          <div class="panel-head">
            <div>
              <h2>Workload & failure breakdown</h2>
              <p class="muted">Click a row to open matching runs</p>
            </div>
            <div class="segmented" role="group" aria-label="Breakdown mode">
              {(
                [
                  ["time", "By time"],
                  ["runs", "By runs"],
                  ["failures", "Failures"],
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" aria-pressed={breakdownMode === id} onClick={() => setBreakdownMode(id)}>
                  {label}
                </button>
              ))}
            </div>
          </div>

          {!workloadRows.length ? (
            <div class="chart-empty">
              {breakdownMode === "failures" ? "No failures in this period!" : "No activity recorded in this period."}
            </div>
          ) : (
            <div class="hbar-list">
              {workloadRows.slice(0, 10).map((row, i) => (
                <button
                  key={row.key}
                  type="button"
                  class="hbar-row clickable"
                  onClick={() => {
                    if (row.tool) onJumpToLogs({ tool: row.tool, status: row.status });
                    else onJumpToLogs({ search: row.label });
                  }}
                >
                  <div class="hbar-meta">
                    <span class="hbar-name">
                      <i
                        class="dot"
                        style={{
                          background: breakdownMode === "failures" ? STATUS_COLORS.failed : PALETTE[i % PALETTE.length],
                        }}
                      />
                      <strong>{row.label}</strong>
                      <span class="muted">{row.sub}</span>
                    </span>
                    <span class="mono hbar-nums">
                      <strong>{row.display}</strong>
                      {breakdownMode !== "failures" && <span class="muted"> ({fmtNum(row.pct, 0)}%)</span>}
                    </span>
                  </div>
                  <div class="hbar-track">
                    <div
                      class="hbar-fill"
                      style={{
                        width: `${Math.max(2, Math.min(100, row.pct))}%`,
                        background: breakdownMode === "failures" ? STATUS_COLORS.failed : PALETTE[i % PALETTE.length],
                      }}
                    />
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
