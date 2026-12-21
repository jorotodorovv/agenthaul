import { useEffect, useRef } from "preact/hooks";
import uPlot from "uplot";

export const COLORS = ["#54dac2", "#9485ff", "#62adff", "#f6ba72", "#f183b1", "#7f92ab"];
export const ICONS = [
  "M4 4h16v12H4z M8 20h8 M12 16v4",
  "M7 2h10v20H7z M11 18h2",
  "M5 5h14v14H5z M9 9h6v6H9z M9 2v3 M15 2v3 M9 19v3 M15 19v3 M2 9h3 M2 15h3 M19 9h3 M19 15h3",
  "M21 12a9 9 0 1 1-9-9 M8 11l4 4L21 5",
];

export const dayLabel = (d: string) =>
  new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

export const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
export const sum = (values: (number | null | undefined)[]) => values.reduce<number>((a, b) => a + (b ?? 0), 0);

function Sparkline({ values, color, dots }: { values: (number | null)[]; color: string; dots?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !values.some((v) => v != null)) return;
    const x = values.map((_, i) => i);
    const width = el.clientWidth || 160;
    const plot = new uPlot(
      {
        width,
        height: 44,
        cursor: { show: false },
        legend: { show: false },
        axes: [{ show: false }, { show: false }],
        padding: [4, 2, 2, 2],
        series: [
          {},
          {
            stroke: color,
            width: 2,
            fill: color + "28",
            points: { show: Boolean(dots), size: 5, fill: color, stroke: color },
          },
        ],
      },
      [x, values],
      el,
    );
    return () => plot.destroy();
  }, [values, color, dots]);

  return <div ref={ref} class="spark" aria-hidden="true" />;
}

export function MetricCard({
  index,
  label,
  unit,
  values,
  total,
  caption,
}: {
  index: number;
  label: string;
  unit: string;
  values: (number | null)[];
  total: number | null;
  caption: string;
}) {
  const color = COLORS[index % COLORS.length];
  return (
    <article>
      <div class="metric">
        <svg viewBox="0 0 24 24" fill="none" stroke={color} stroke-width={1.8} stroke-linecap="round" stroke-linejoin="round">
          <path d={ICONS[index]} />
        </svg>
        <span>{label}</span>
      </div>
      <div class="value">
        {total == null ? "—" : fmt(total)}
        {total != null && <span> {unit}</span>}
      </div>
      <small>{caption}</small>
      {values.some((v) => v != null) && <Sparkline values={values} color={color} dots={index === 3} />}
    </article>
  );
}

export function DailyChart({
  days,
  groups,
  palette,
}: {
  days: string[];
  groups: Record<string, (number | null)[]>;
  palette: string[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const names = Object.keys(groups);
  const hasData = names.length > 0 && days.some((_, i) => names.some((n) => groups[n][i] != null && groups[n][i]! > 0));

  useEffect(() => {
    const el = ref.current;
    if (!el || !hasData) return;

    const x = days.map((_, i) => i);
    const data: uPlot.AlignedData = [x, ...names.map((n) => groups[n])];
    const width = el.clientWidth || 560;

    const plot = new uPlot(
      {
        width,
        height: 220,
        cursor: { drag: { x: false, y: false } },
        legend: { show: false },
        scales: { x: { time: false } },
        axes: [
          {
            stroke: "#9aa5b4",
            grid: { stroke: "rgba(255,255,255,0.06)" },
            values: (_, splits) => splits.map((s) => (days[s] ? dayLabel(days[s]) : "")),
          },
          {
            stroke: "#9aa5b4",
            grid: { stroke: "rgba(255,255,255,0.06)" },
            values: (_, splits) => splits.map((v) => fmt(v)),
          },
        ],
        series: [
          { label: "Day", value: (_, v) => (v != null && days[v] ? dayLabel(days[v]) : "") },
          ...names.map((name, i) => ({
            label: name,
            stroke: palette[i % palette.length],
            width: 2,
            fill: palette[i % palette.length] + "22",
            points: { show: true, size: 5 },
          })),
        ],
      },
      data,
      el,
    );

    const onResize = () => {
      if (el.clientWidth) plot.setSize({ width: el.clientWidth, height: 220 });
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      plot.destroy();
    };
  }, [days, groups, palette, hasData, names.join("\0")]);

  return (
    <>
      <div class="legend">
        {names.map((name, i) => (
          <span key={name}>
            <i class="dot" style={{ background: palette[i % palette.length] }} />
            <span>{name}</span>
          </span>
        ))}
      </div>
      {hasData ? <div ref={ref} class="uplot-host" /> : <small>No measurements in this period</small>}
    </>
  );
}

export function TaskRing({ count, top }: { count: number; top: [string, number][] }) {
  let at = 0;
  const segments: string[] = [];
  top.forEach(([, n], i) => {
    const portion = count ? (n / count) * 100 : 0;
    const gap = Math.min(0.12, portion / 2);
    segments.push(
      `${COLORS[i % COLORS.length]} ${at}% ${at + portion - gap}%`,
      `var(--card) ${at + portion - gap}% ${at + portion}%`,
    );
    at += portion;
  });

  return (
    <>
      <div id="ring" style={{ background: count ? `conic-gradient(${segments.join(",")})` : "var(--edge)" }}>
        <div>
          <strong>{count}</strong>
          <small>sessions</small>
        </div>
      </div>
      <div id="mix">
        {top.map(([label, n], i) => (
          <div key={label}>
            <i class="dot" style={{ background: COLORS[i % COLORS.length] }} />
            <span>{label}</span>
            <b>{n}</b>
            <small>{count ? ((n / count) * 100).toFixed(1) : "0.0"}%</small>
          </div>
        ))}
      </div>
    </>
  );
}
