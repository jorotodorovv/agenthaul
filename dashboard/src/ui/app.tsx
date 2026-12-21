import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { COLORS, DailyChart, MetricCard, TaskRing, dayLabel, fmt, sum } from "./charts.js";
import { RunsTable } from "./runs-table.js";
import type { Run, StatusSnapshot } from "./types.js";

const UNIT_LABELS: Record<string, string> = {
  vcpuHours: "vCPU-h",
  machineMinutes: "min",
  phoneHours: "phone-h",
  usd: "USD",
};

export function App() {
  const [token, setToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState("");
  const [data, setData] = useState<StatusSnapshot | null>(null);
  const [period, setPeriod] = useState(14);
  const [measure, setMeasure] = useState("machineMinutes");
  const [inventory, setInventory] = useState<string | null>(null);

  // Filters
  const [find, setFind] = useState("");
  const [provider, setProvider] = useState("");
  const [tool, setTool] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Set<string> | null>(null);
  const searchSerial = useRef(0);

  // Selected run & logs
  const [selected, setSelected] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useState("");
  const [logText, setLogText] = useState("");
  const logState = useRef({ id: null as string | null, offset: 0, serial: 0, reading: false, text: "" });
  const detailRef = useRef<HTMLElement>(null);
  const logRef = useRef<HTMLPreElement>(null);

  const request = useCallback(
    async (path: string, authToken: string, root?: string) => {
      const headers: Record<string, string> = { Authorization: "Bearer " + authToken };
      if (root) headers["X-Agenthaul-Workspace"] = root;
      const r = await fetch(path, { headers, method: root ? "POST" : "GET", cache: "no-store" });
      if (!r.ok) throw Error(`Request failed (${r.status})`);
      return r;
    },
    [],
  );

  const runAction = useCallback(
    async (label: string, kind: string, owner: { root: string; id?: string }) => {
      if (kind !== "inventory" && !confirm(`${label} on ${owner.root}?`)) return;
      try {
        const r = await request(
          "/api/action?" + new URLSearchParams({ action: kind, id: owner.id || "" }),
          token,
          owner.root,
        );
        setInventory(JSON.stringify(await r.json(), null, 2));
      } catch (e) {
        setNotice((e as Error).message);
      }
    },
    [request, token],
  );

  const readLog = useCallback(
    async (id: string, authToken: string) => {
      const st = logState.current;
      if (st.id !== id) {
        st.id = id;
        st.serial++;
        st.offset = 0;
        st.text = "";
        setLogText("");
      }
      if (st.reading) return;
      const reqSerial = st.serial;
      st.reading = true;
      try {
        const bytes = await (await request(`/api/logs/${id}?offset=${st.offset}`, authToken)).arrayBuffer();
        if (st.id === id && st.serial === reqSerial) {
          st.offset += bytes.byteLength;
          st.text += new TextDecoder().decode(bytes);
          setLogText(st.text);
        }
      } catch (e) {
        setNotice((e as Error).message);
      } finally {
        st.reading = false;
      }
    },
    [request],
  );

  const refreshSearch = useCallback(
    async (q: string, authToken: string) => {
      const n = ++searchSerial.current;
      const trimmed = q.trim();
      try {
        const ids: string[] | null = trimmed
          ? await (await request("/api/search?q=" + encodeURIComponent(trimmed), authToken)).json()
          : null;
        if (n !== searchSerial.current) return;
        setMatches(ids ? new Set(ids) : null);
      } catch (err) {
        if (n === searchSerial.current) setNotice((err as Error).message);
      }
    },
    [request],
  );

  useEffect(() => {
    if (!connected || !token) return;
    if (query.trim()) void refreshSearch(query, token);
    else {
      searchSerial.current++;
      setMatches(null);
    }
  }, [query, connected, token, refreshSearch]);

  useEffect(() => {
    if (connected && token && selected) {
      void readLog(selected, token);
    }
  }, [connected, token, selected, readLog]);

  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop <= el.clientHeight + 10;
    if (bottom) el.scrollTop = el.scrollHeight;
  }, [logText, logFilter]);

  const onLogin = async (e: Event) => {
    e.preventDefault();
    const authToken = tokenInput;
    setTokenInput("");
    setNotice("");
    setToken(authToken);
    try {
      const stream = await request("/api/events", authToken);
      setConnected(true);
      let buffer = "";
      if (!stream.body) throw Error("Empty event stream");
      const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const event of parts) {
          if (event.startsWith("data: ")) {
            setData(JSON.parse(event.slice(6)));
          }
        }
      }
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setToken("");
      setConnected(false);
    }
  };

  const days = useMemo(
    () => Array.from({ length: period }, (_, i) => new Date(Date.now() - (period - i - 1) * 86400000).toISOString().slice(0, 10)),
    [period, data],
  );

  const chartData = useMemo(() => {
    if (!data) return null;
    const sessions = data.daily.filter((r) => days.includes(r.day));
    const daily = days.map((day) => sessions.filter((s) => s.day === day));
    const outcomes = days.map((day) =>
      data.runs.filter((r) => new Date(r.started).toISOString().slice(0, 10) === day && ["done", "failed"].includes(r.status)),
    );
    const known = outcomes.flat();
    const rate = (rs: Run[]) => (rs.length ? (100 * rs.filter((r) => r.status === "done").length) / rs.length : null);
    const providers = [...new Set(sessions.map((s) => s.provider))].sort();
    const series = (key: "machineMinutes" | "phoneHours" | "vcpuHours" | "count", prov?: string) =>
      daily.map((rows) => sum(rows.filter((r) => !prov || r.provider === prov).map((r) => r[key] ?? 0)));
    const count = sum(series("count"));

    let groups: Record<string, (number | null)[]> = {};
    let palette = COLORS;
    if (measure === "outcomes") {
      palette = [COLORS[0], "#ff8196"];
      if (known.length) {
        groups = Object.fromEntries(
          ["done", "failed"].map((st) => [st, outcomes.map((rs) => rs.filter((r) => r.status === st).length)]),
        );
      }
    } else if (measure === "steps") {
      palette = [COLORS[2]];
      const steps = outcomes.map((rs) => rs.flatMap((r) => r.details?.steps ?? []));
      if (steps.flat().length) {
        groups = {
          "Average seconds": steps.map((list) => (list.length ? sum(list.map((s) => s.ms)) / list.length / 1000 : null)),
        };
      }
    } else {
      const key = measure as "machineMinutes" | "phoneHours" | "vcpuHours" | "count";
      groups = Object.fromEntries(
        providers
          .filter((p) => sessions.some((r) => r.provider === p && r[key] != null))
          .map((p) => [p, series(key, p)]),
      );
    }

    const tasks = new Map<string, number>();
    for (const s of sessions) tasks.set(s.purpose, (tasks.get(s.purpose) || 0) + s.count);
    const top = [...tasks].sort((a, b) => b[1] - a[1]);
    if (top.length > 4) top.push(["Other", sum(top.splice(3).map((t) => t[1]))]);

    return { sessions, outcomes, known, rate, series, count, groups, palette, top };
  }, [data, days, measure]);

  const filterOptions = useMemo(() => {
    const runs = data?.runs ?? [];
    return {
      providers: [...new Set(runs.map((r) => r.provider).filter(Boolean) as string[])],
      tools: [...new Set(runs.map((r) => r.tool).filter(Boolean))],
      statuses: [...new Set(runs.map((r) => r.status).filter(Boolean))],
    };
  }, [data]);

  const filteredRuns = useMemo(() => {
    if (!data) return [];
    const findLower = find.toLowerCase();
    const fromMs = from ? Date.parse(from) : NaN;
    const toMs = to ? Date.parse(to) : NaN;
    return data.runs.filter((r) => {
      if (provider && r.provider !== provider) return false;
      if (tool && r.tool !== tool) return false;
      if (status && r.status !== status) return false;
      if (findLower && ![r.project, r.root, r.branch, r.sha].join(" ").toLowerCase().includes(findLower)) return false;
      if (!Number.isNaN(fromMs) && r.started < fromMs) return false;
      if (!Number.isNaN(toMs) && r.started > toMs) return false;
      if (matches && !matches.has(r.id)) return false;
      return true;
    });
  }, [data, provider, tool, status, find, from, to, matches]);

  const selectedRun = useMemo(() => data?.runs.find((r) => r.id === selected) ?? null, [data, selected]);

  const filteredLog = useMemo(() => {
    const q = logFilter.toLowerCase();
    return (
      logText
        .split("\n")
        .filter((l) => l.toLowerCase().includes(q))
        .join("\n") || (q ? "No matching output" : "No output recorded")
    );
  }, [logText, logFilter]);

  const now = new Date();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const dayOfMonth = now.getUTCDate();

  return (
    <>
      <header>
        <div>
          <svg
            width="32"
            height="32"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width={2.8}
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M4 19 19 4M6 4h13v13M4 11l7-7M12 19l7-7" />
          </svg>
          <strong>Agenthaul</strong>
          <span class="sub">/ &nbsp; Local dashboard</span>
          <span id="state" class={connected ? "live" : ""}>
            {connected ? "● Live" : "Disconnected"}
          </span>
        </div>
      </header>
      <main>
        {!connected && (
          <form id="login" onSubmit={onLogin}>
            <h1>Connect to the daemon</h1>
            <label>
              Bearer token
              <input
                id="token"
                type="password"
                required
                autoComplete="off"
                value={tokenInput}
                onInput={(e) => setTokenInput((e.target as HTMLInputElement).value)}
              />
            </label>
            <button>Connect</button>
            <small>Kept in this tab until reload</small>
          </form>
        )}
        <p id="notice" role="alert">
          {notice}
        </p>
        {connected && data && chartData && (
          <div id="app">
            <div class="spread">
              <div>
                <h1>Activity overview</h1>
                <small id="range">
                  {dayLabel(days[0])} – {dayLabel(days[days.length - 1])} · UTC
                </small>
              </div>
              <div id="period" aria-label="Chart range">
                {[7, 14, 30].map((d) => (
                  <button key={d} data-days={d} aria-pressed={period === d} onClick={() => setPeriod(d)}>
                    {d} days
                  </button>
                ))}
              </div>
            </div>
            <div class="grid" id="charts">
              <MetricCard
                index={0}
                label="Machine time"
                unit="min"
                values={chartData.series("machineMinutes")}
                total={sum(chartData.series("machineMinutes"))}
                caption={`${chartData.count} sessions`}
              />
              <MetricCard
                index={1}
                label="Phone time"
                unit="h"
                values={chartData.series("phoneHours")}
                total={sum(chartData.series("phoneHours"))}
                caption={`${sum(chartData.sessions.filter((s) => s.purpose === "phone").map((s) => s.count))} phone sessions`}
              />
              <MetricCard
                index={2}
                label="Compute"
                unit="vCPU-h"
                values={chartData.series("vcpuHours")}
                total={chartData.sessions.some((r) => r.vcpuHours != null) ? sum(chartData.series("vcpuHours")) : null}
                caption="Estimated usage"
              />
              <MetricCard
                index={3}
                label="Success rate"
                unit="%"
                values={chartData.outcomes.map(chartData.rate)}
                total={chartData.rate(chartData.known)}
                caption={
                  chartData.known.length
                    ? `${chartData.known.filter((r) => r.status === "done").length} of ${chartData.known.length} known`
                    : "No known results"
                }
              />
            </div>
            <div class="graphs">
              <article>
                <div class="spread">
                  <h2>Daily activity</h2>
                  <select
                    id="measure"
                    aria-label="Chart metric"
                    value={measure}
                    onChange={(e) => setMeasure((e.target as HTMLSelectElement).value)}
                  >
                    <option value="machineMinutes">Machine minutes</option>
                    <option value="count">Sessions</option>
                    <option value="phoneHours">Phone hours</option>
                    <option value="vcpuHours">vCPU-hours</option>
                    <option value="outcomes">Run outcomes</option>
                    <option value="steps">Avg. check step (s)</option>
                  </select>
                </div>
                <DailyChart days={days} groups={chartData.groups} palette={chartData.palette} />
              </article>
              <article id="breakdown">
                <h2>Sessions by task</h2>
                <TaskRing count={chartData.count} top={chartData.top} />
              </article>
            </div>
            <section>
              <h2>Monthly usage · UTC</h2>
              <div id="usage">
                {[...new Set([...Object.keys(data.plans), ...data.usage.providers.map((p) => p.provider)])].map((name) => {
                  const p = data.usage.providers.find((x) => x.provider === name);
                  const b = p?.budget || data.plans[name] || {};
                  return (
                    <div key={name} class="bar">
                      <b>{name}</b>
                      <span>{b.label || ""}</span>
                      {b.limit ? (
                        <>
                          <progress max={b.limit} value={b.used || 0} />
                          <span class={p?.status}>
                            {b.used || 0} / {b.limit} {UNIT_LABELS[b.unit || ""] || b.unit} · {b.remaining ?? b.limit} left ·
                            warn at {100 * (b.warnAt || 0.8)}%
                          </span>
                          <small>
                            Projected {(((b.used || 0) * daysInMonth) / dayOfMonth).toFixed(2)} by month end
                          </small>
                        </>
                      ) : (
                        <>
                          {p && <span>{fmt(p.machineMinutes)} min</span>}
                          {b.note && <small>{b.note}</small>}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
            <section>
              <h2 id="capacity">
                Resources · {data.phones.length} / {data.maxPhones} phone slots
              </h2>
              <div id="resources">
                {data.runs
                  .filter((r) => !r.ended && r.machine)
                  .map((r) => (
                    <div key={r.id} class="bar">
                      {[r.provider, r.machine, r.owned ? "ephemeral" : "attached / runner", r.stages.at(-1)?.name]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  ))}
                {data.phones.map((p, i) => (
                  <div key={p.id || `boot-${i}`} class="bar">
                    {(p.id || "Booting") + " · " + p.root}
                    {p.id && (
                      <button type="button" onClick={() => runAction("Close phone", "down", p)}>
                        Close phone
                      </button>
                    )}
                  </div>
                ))}
                {data.projects.map((root) => (
                  <div key={root} class="bar">
                    {root}
                    <button type="button" onClick={() => runAction("Inspect machines", "inventory", { root })}>
                      Inspect machines
                    </button>
                    <button type="button" onClick={() => runAction("Reap expired", "reap", { root })}>
                      Reap expired
                    </button>
                  </div>
                ))}
              </div>
              {inventory != null && <pre id="inventory">{inventory}</pre>}
            </section>
            <section>
              <h2>Runs</h2>
              <small id="archive">
                {filteredRuns.length} matching runs
                {data.runs.some((r) => !r.root) ? " · Older records have no checkout attribution." : ""}
              </small>
              <div class="bar" id="filters">
                <input
                  id="find"
                  placeholder="Project, path, branch or SHA"
                  aria-label="Project, path, branch or SHA"
                  value={find}
                  onInput={(e) => setFind((e.target as HTMLInputElement).value)}
                />
                <select id="provider" aria-label="Provider" value={provider} onChange={(e) => setProvider((e.target as HTMLSelectElement).value)}>
                  <option value="">All providers</option>
                  {filterOptions.providers.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
                <select id="tool" aria-label="Tool" value={tool} onChange={(e) => setTool((e.target as HTMLSelectElement).value)}>
                  <option value="">All tools</option>
                  {filterOptions.tools.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <select id="status" aria-label="Status" value={status} onChange={(e) => setStatus((e.target as HTMLSelectElement).value)}>
                  <option value="">All statuses</option>
                  {filterOptions.statuses.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
                <label>
                  From <input id="from" type="datetime-local" value={from} onInput={(e) => setFrom((e.target as HTMLInputElement).value)} />
                </label>
                <label>
                  To <input id="to" type="datetime-local" value={to} onInput={(e) => setTo((e.target as HTMLInputElement).value)} />
                </label>
                <input
                  id="query"
                  type="search"
                  placeholder="Search all logs"
                  aria-label="Search all logs"
                  value={query}
                  onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                />
              </div>
              <RunsTable
                runs={filteredRuns}
                selected={selected}
                onSelect={(id) => {
                  setSelected(id);
                  setLogFilter(query);
                  setTimeout(() => detailRef.current?.scrollIntoView(), 0);
                }}
                onCancel={(r) => runAction("Cancel", "cancel", r)}
              />
            </section>
            {selectedRun && (
              <section id="detail" ref={detailRef}>
                <h2 id="title">
                  {selectedRun.tool} · {selectedRun.root || "Legacy session"}
                </h2>
                <div id="steps" class="bar">
                  {!selectedRun.root && selectedRun.details?.association && (
                    <small>{selectedRun.details.association}</small>
                  )}
                  {selectedRun.stages
                    .filter((s) => s.durationMs != null && !selectedRun.details?.steps)
                    .map((stage) => (
                      <button
                        key={`${stage.name}-${stage.at}`}
                        type="button"
                        class={stage.status === "failed" ? "failed" : ""}
                        onClick={() => setLogFilter(stage.name)}
                      >
                        {stage.name} · {fmt((stage.durationMs ?? 0) / 1000)}s
                      </button>
                    ))}
                  {(selectedRun.details?.steps ?? []).map((step) => (
                    <button
                      key={step.name}
                      type="button"
                      class={step.ok ? "done" : "failed"}
                      onClick={() => setLogFilter(`check-${step.name}-`)}
                    >
                      {step.ok ? "✓ " : "Failed · "}
                      {step.name} {step.ms} ms
                    </button>
                  ))}
                </div>
                <div id="links">
                  {[
                    selectedRun.details?.url,
                    selectedRun.details?.prCommentUrl,
                    ...(selectedRun.details?.published ?? []).map((p) => p.url),
                  ]
                    .filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u))
                    .map((url) => (
                      <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                        {url}
                      </a>
                    ))}
                </div>
                <details>
                  <summary>Run metadata and timings</summary>
                  <pre id="metadata">{JSON.stringify(selectedRun, null, 2)}</pre>
                </details>
                <div class="bar">
                  <input
                    id="filter"
                    placeholder="Filter log lines"
                    aria-label="Filter log lines"
                    value={logFilter}
                    onInput={(e) => setLogFilter((e.target as HTMLInputElement).value)}
                  />
                  <button id="clear" type="button" onClick={() => setLogFilter("")}>
                    Show all
                  </button>
                </div>
                <pre id="log" ref={logRef}>
                  {filteredLog}
                </pre>
              </section>
            )}
          </div>
        )}
      </main>
    </>
  );
}
