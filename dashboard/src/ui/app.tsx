import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { projectName, toolCategory, toolLabel } from "./format.js";
import { InsightsView } from "./insights.js";
import { LogViewer } from "./log-viewer.js";
import { ResourcesView } from "./resources-view.js";
import { RunsTable } from "./runs-table.js";
import type {
  DensityMode,
  LayoutMode,
  SearchHit,
  SearchScope,
  StatusSnapshot,
  ThemeMode,
  TimePreset,
  ToolCategory,
  UsageResponse,
  ViewTab,
} from "./types.js";
import { UsageView } from "./usage-view.js";

function readPref<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  try {
    const val = localStorage.getItem(key) as T | null;
    if (val && allowed.includes(val)) return val;
  } catch {
    /* ignore storage errors */
  }
  return fallback;
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

const TIME_PRESET_MS: Partial<Record<TimePreset, number>> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "14d": 14 * 86_400_000,
  "30d": 30 * 86_400_000,
};

export function App() {
  // Auth & live stream state (token lives strictly in React state, never persisted)
  const [token, setToken] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [connected, setConnected] = useState(false);
  const [streamState, setStreamState] = useState<"disconnected" | "live" | "paused" | "reconnecting">("disconnected");
  const [paused, setPaused] = useState(false);
  const [notice, setNotice] = useState("");
  const [data, setData] = useState<StatusSnapshot | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Navigation & flexible UX prefs
  const [tab, setTab] = useState<ViewTab>(() => readPref("ah.tab", "logs", ["logs", "insights", "usage", "resources"] as const));
  const [layout, setLayout] = useState<LayoutMode>(() => readPref("ah.layout", "split", ["split", "stacked", "focus"] as const));
  const [density, setDensity] = useState<DensityMode>(() => readPref("ah.density", "comfortable", ["comfortable", "compact"] as const));
  const [theme, setTheme] = useState<ThemeMode>(() => readPref("ah.theme", "dark", ["dark", "light"] as const));
  const [splitPct, setSplitPct] = useState<number>(() => {
    try {
      const n = Number(localStorage.getItem("ah.split"));
      if (Number.isFinite(n) && n >= 26 && n <= 65) return n;
    } catch {
      /* ignore */
    }
    return 40;
  });
  const [periodDays, setPeriodDays] = useState<number>(14);
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [hostFilter, setHostFilter] = useState<string>("");
  const [showShortcuts, setShowShortcuts] = useState(false);

  // Run filters
  const [searchInput, setSearchInput] = useState("");
  const [searchScope, setSearchScope] = useState<SearchScope>("both");
  const [statusFilter, setStatusFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<ToolCategory>("all");
  const [providerFilter, setProviderFilter] = useState("");
  const [toolFilter, setToolFilter] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [timePreset, setTimePreset] = useState<TimePreset>("all");
  const [fromCustom, setFromCustom] = useState("");
  const [toCustom, setToCustom] = useState("");
  const [showMoreFilters, setShowMoreFilters] = useState(false);

  // Full-text log search results
  const [searchHits, setSearchHits] = useState<Map<string, SearchHit> | null>(null);
  const [searchingLogs, setSearchingLogs] = useState(false);
  const searchSerial = useRef(0);

  // Selected run & live log streaming
  const [selected, setSelected] = useState<string | null>(null);
  const [logText, setLogText] = useState("");
  const [logLoading, setLogLoading] = useState(false);
  const logState = useRef({ id: null as string | null, offset: 0, serial: 0, reading: false, text: "" });

  // Actions & inventory
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [inventoryResult, setInventoryResult] = useState<{ root: string; kind: string; raw: unknown } | null>(null);

  const abortStreamRef = useRef<AbortController | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const searchBoxRef = useRef<HTMLInputElement>(null);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writePref("ah.theme", theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
    writePref("ah.density", density);
  }, [density]);

  useEffect(() => writePref("ah.tab", tab), [tab]);
  useEffect(() => writePref("ah.layout", layout), [layout]);

  // Keep relative timestamps & live run timers ticking every second while connected
  useEffect(() => {
    if (!connected) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [connected]);

  const request = useCallback(async (path: string, authToken: string, root?: string, signal?: AbortSignal) => {
    const headers: Record<string, string> = { Authorization: "Bearer " + authToken };
    if (root) headers["X-Agenthaul-Workspace"] = root;
    const r = await fetch(path, { headers, method: root ? "POST" : "GET", cache: "no-store", signal });
    if (r.status === 401) throw Object.assign(new Error("Invalid or expired bearer token (401)"), { authError: true });
    if (!r.ok) throw new Error(`Request failed (${r.status})`);
    return r;
  }, []);

  const disconnect = useCallback(() => {
    abortStreamRef.current?.abort();
    abortStreamRef.current = null;
    setToken("");
    setConnected(false);
    setStreamState("disconnected");
    setData(null);
    setSelected(null);
    setLogText("");
  }, []);

  // Resilient SSE event loop (auto-reconnects on transient drop; only logs out on 401 or explicit disconnect)
  const connectStream = useCallback(
    async (authToken: string) => {
      abortStreamRef.current?.abort();
      const controller = new AbortController();
      abortStreamRef.current = controller;
      let attempt = 0;

      while (!controller.signal.aborted) {
        try {
          const stream = await request("/api/events", authToken, undefined, controller.signal);
          attempt = 0;
          setConnected(true);
          setNotice("");
          setStreamState(pausedRef.current ? "paused" : "live");
          if (!stream.body) throw new Error("Empty event stream");
          const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = "";
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += value;
            const parts = buffer.split("\n\n");
            buffer = parts.pop() ?? "";
            for (const event of parts) {
              if (event.startsWith("data: ") && !pausedRef.current) {
                setData(JSON.parse(event.slice(6)) as StatusSnapshot);
              }
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          const isAuth = Boolean((err as { authError?: boolean }).authError);
          setNotice((err as Error).message);
          if (isAuth || attempt >= 5) {
            setToken("");
            setConnected(false);
            setStreamState("disconnected");
            return;
          }
          attempt++;
          setStreamState("reconnecting");
          await new Promise((r) => setTimeout(r, Math.min(5000, 500 * 2 ** attempt)));
        }
      }
    },
    [request],
  );

  useEffect(() => {
    if (connected) setStreamState(paused ? "paused" : "live");
  }, [paused, connected]);

  useEffect(() => {
    return () => abortStreamRef.current?.abort();
  }, []);

  const onLogin = (e: Event) => {
    e.preventDefault();
    const authToken = tokenInput.trim();
    if (!authToken) return;
    setTokenInput("");
    setNotice("");
    setToken(authToken);
    void connectStream(authToken);
  };

  const runAction = useCallback(
    async (label: string, kind: string, owner: { root: string; id?: string }) => {
      const busyId = `${kind}:${owner.id ?? owner.root}`;
      setActionBusy(busyId);
      setNotice("");
      try {
        const r = await request(
          "/api/action?" + new URLSearchParams({ action: kind, id: owner.id || "" }),
          token,
          owner.root,
        );
        const body = await r.json();
        if (kind === "inventory" || kind === "reap") {
          setInventoryResult({ root: owner.root, kind, raw: body });
        }
      } catch (e) {
        setNotice(`${label}: ${(e as Error).message}`);
      } finally {
        setActionBusy(null);
      }
    },
    [request, token],
  );

  const fetchUsageMonth = useCallback(
    async (month: string): Promise<UsageResponse> => {
      const r = await request(`/api/usage?month=${encodeURIComponent(month)}`, token);
      return (await r.json()) as UsageResponse;
    },
    [request, token],
  );

  const readLog = useCallback(
    async (id: string, authToken: string, initial = false) => {
      const st = logState.current;
      if (st.id !== id) {
        st.id = id;
        st.serial++;
        st.offset = 0;
        st.text = "";
        setLogText("");
        setLogLoading(true);
      }
      if (st.reading) return;
      const reqSerial = st.serial;
      st.reading = true;
      try {
        const bytes = await (await request(`/api/logs/${id}?offset=${st.offset}`, authToken)).arrayBuffer();
        if (st.id === id && st.serial === reqSerial) {
          if (bytes.byteLength > 0) {
            st.offset += bytes.byteLength;
            st.text += new TextDecoder().decode(bytes);
            setLogText(st.text);
          } else if (initial) {
            setLogText(st.text);
          }
        }
      } catch (e) {
        setNotice((e as Error).message);
      } finally {
        st.reading = false;
        if (st.id === id && st.serial === reqSerial) setLogLoading(false);
      }
    },
    [request],
  );

  // Debounced full-text log search via /api/search?q=...&detailed=1
  useEffect(() => {
    if (!connected || !token || searchScope === "meta") {
      searchSerial.current++;
      setSearchHits(null);
      setSearchingLogs(false);
      return;
    }
    const trimmed = searchInput.trim();
    if (!trimmed) {
      searchSerial.current++;
      setSearchHits(null);
      setSearchingLogs(false);
      return;
    }
    const n = ++searchSerial.current;
    setSearchingLogs(true);
    const timer = setTimeout(async () => {
      try {
        const res = await request(`/api/search?detailed=1&q=${encodeURIComponent(trimmed)}`, token);
        const list = (await res.json()) as SearchHit[];
        if (n !== searchSerial.current) return;
        const map = new Map<string, SearchHit>();
        for (const hit of list) map.set(hit.id, hit);
        setSearchHits(map);
      } catch (err) {
        if (n === searchSerial.current) setNotice((err as Error).message);
      } finally {
        if (n === searchSerial.current) setSearchingLogs(false);
      }
    }, 220);
    return () => clearTimeout(timer);
  }, [searchInput, searchScope, connected, token, request]);

  // Fetch initial log on select + live poll every 1.5s while the selected run is still running!
  const selectedRun = useMemo(() => data?.runs.find((r) => r.id === selected) ?? null, [data, selected]);
  const selectedIsRunning = Boolean(selectedRun && !selectedRun.ended);

  useEffect(() => {
    if (!connected || !token || !selected) return;
    void readLog(selected, token, true);
  }, [connected, token, selected, readLog]);

  useEffect(() => {
    if (!connected || !token || !selected || !selectedIsRunning || paused) return;
    const poll = setInterval(() => {
      void readLog(selected, token, false);
    }, 1500);
    return () => clearInterval(poll);
  }, [connected, token, selected, selectedIsRunning, paused, readLog]);

  // Also do one final log fetch when a selected run transitions from running -> finished
  const prevEndedRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (selectedRun && selectedRun.ended !== undefined && prevEndedRef.current === undefined && connected && token) {
      void readLog(selectedRun.id, token, false);
    }
    prevEndedRef.current = selectedRun?.ended;
  }, [selectedRun?.id, selectedRun?.ended, connected, token, readLog]);

  // Project options
  const projectOptions = useMemo(() => {
    const runs = data?.runs ?? [];
    const map = new Map<string, string>();
    for (const r of runs) {
      if (r.root) map.set(r.root, projectName(r));
    }
    return [...map.entries()];
  }, [data]);

  const filterOptions = useMemo(() => {
    const runs = data?.runs ?? [];
    const providers = new Map<string, number>();
    const tools = new Map<string, number>();
    const branches = new Map<string, number>();
    const statuses = new Map<string, number>();
    const categories = new Map<ToolCategory, number>();
    for (const r of runs) {
      if (projectFilter && r.root !== projectFilter && r.project !== projectFilter) continue;
      if (r.provider) providers.set(r.provider, (providers.get(r.provider) ?? 0) + 1);
      tools.set(r.tool, (tools.get(r.tool) ?? 0) + 1);
      if (r.branch) branches.set(r.branch, (branches.get(r.branch) ?? 0) + 1);
      statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
      const cat = toolCategory(r.tool);
      categories.set(cat, (categories.get(cat) ?? 0) + 1);
    }
    return {
      providers: [...providers.entries()].sort((a, b) => b[1] - a[1]),
      tools: [...tools.entries()].sort((a, b) => b[1] - a[1]),
      branches: [...branches.entries()].sort((a, b) => b[1] - a[1]),
      statuses,
      categories,
    };
  }, [data, projectFilter]);

  const filteredRuns = useMemo(() => {
    if (!data) return [];
    const q = searchInput.trim().toLowerCase();
    const presetMs = TIME_PRESET_MS[timePreset];
    const cutoffMs = presetMs ? Date.now() - presetMs : null;
    const fromMs = timePreset === "custom" && fromCustom ? Date.parse(fromCustom) : NaN;
    const toMs = timePreset === "custom" && toCustom ? Date.parse(toCustom) : NaN;

    return data.runs.filter((r) => {
      if (hostFilter && r.host !== hostFilter) return false;
      if (projectFilter && r.root !== projectFilter && r.project !== projectFilter) return false;
      if (providerFilter && r.provider !== providerFilter) return false;
      if (toolFilter && r.tool !== toolFilter) return false;
      if (branchFilter && r.branch !== branchFilter) return false;
      if (statusFilter && r.status !== statusFilter) return false;
      if (categoryFilter !== "all" && toolCategory(r.tool) !== categoryFilter) return false;
      if (cutoffMs !== null && r.started < cutoffMs) return false;
      if (!Number.isNaN(fromMs) && r.started < fromMs) return false;
      if (!Number.isNaN(toMs) && r.started > toMs) return false;

      if (q) {
        const metaHit = [
          r.host ?? "",
          r.hostLabel ?? "",
          r.project,
          r.root,
          r.branch,
          r.sha,
          r.tool,
          toolLabel(r.tool),
          r.provider ?? "",
          r.machine ?? "",
          r.id,
        ]
          .join(" ")
          .toLowerCase()
          .includes(q);
        const logHit = searchHits ? searchHits.has(r.id) : false;
        if (searchScope === "meta") return metaHit;
        if (searchScope === "logs") return searchHits ? logHit : true;
        return metaHit || logHit;
      }
      return true;
    });
  }, [
    data,
    hostFilter,
    projectFilter,
    providerFilter,
    toolFilter,
    branchFilter,
    statusFilter,
    categoryFilter,
    timePreset,
    fromCustom,
    toCustom,
    searchInput,
    searchScope,
    searchHits,
  ]);

  // Auto-select the most recent run on first load in split mode so the inspector isn't blank
  useEffect(() => {
    const first = filteredRuns[0];
    if (connected && data && tab === "logs" && layout === "split" && !selected && first) {
      setSelected(first.id);
    }
  }, [connected, data, tab, layout, selected, filteredRuns]);

  // Global keyboard shortcuts
  useEffect(() => {
    if (!connected) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");
      if (e.key === "Escape") {
        if (showShortcuts) setShowShortcuts(false);
        else if (layout === "focus") setLayout("split");
        else if (typing) target.blur();
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "1") setTab("logs");
      else if (e.key === "2") setTab("insights");
      else if (e.key === "3") setTab("usage");
      else if (e.key === "4") setTab("resources");
      else if (e.key === "/") {
        e.preventDefault();
        setTab("logs");
        setTimeout(() => searchBoxRef.current?.focus(), 0);
      } else if (e.key === "f" && tab === "logs" && selected) {
        setLayout((cur) => (cur === "focus" ? "split" : "focus"));
      } else if (e.key === "?") {
        setShowShortcuts((v) => !v);
      } else if ((e.key === "j" || e.key === "k") && tab === "logs" && filteredRuns.length) {
        e.preventDefault();
        const curIdx = filteredRuns.findIndex((r) => r.id === selected);
        const nextIdx =
          curIdx < 0
            ? 0
            : e.key === "j"
              ? Math.min(filteredRuns.length - 1, curIdx + 1)
              : Math.max(0, curIdx - 1);
        const nextRun = filteredRuns[nextIdx];
        if (nextRun) setSelected(nextRun.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [connected, tab, layout, selected, filteredRuns, showShortcuts]);

  const resetAllFilters = () => {
    setSearchInput("");
    setStatusFilter("");
    setCategoryFilter("all");
    setProviderFilter("");
    setToolFilter("");
    setBranchFilter("");
    setTimePreset("all");
    setFromCustom("");
    setToCustom("");
  };

  const activeFilterCount =
    (searchInput.trim() ? 1 : 0) +
    (statusFilter ? 1 : 0) +
    (categoryFilter !== "all" ? 1 : 0) +
    (providerFilter ? 1 : 0) +
    (toolFilter ? 1 : 0) +
    (branchFilter ? 1 : 0) +
    (timePreset !== "all" ? 1 : 0);

  const jumpToLogs = (preset: { day?: string; provider?: string; tool?: string; status?: string; search?: string }) => {
    resetAllFilters();
    if (preset.provider) setProviderFilter(preset.provider);
    if (preset.tool) setToolFilter(preset.tool);
    if (preset.status) setStatusFilter(preset.status);
    if (preset.search) setSearchInput(preset.search);
    if (preset.day) {
      setTimePreset("custom");
      setFromCustom(`${preset.day}T00:00`);
      setToCustom(`${preset.day}T23:59`);
    }
    setTab("logs");
  };

  // Resizable split divider drag handler
  const startSplitDrag = (e: MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.min(62, Math.max(26, Math.round(pct)));
      setSplitPct(clamped);
      writePref("ah.split", String(clamped));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const runningTotal = data?.runs.filter((r) => !r.ended).length ?? 0;
  const failedRecent = data?.runs.filter((r) => r.status === "failed" && r.started >= Date.now() - 86_400_000).length ?? 0;
  const usageAlertCount = data?.usage.warnings.length ?? 0;

  return (
    <div class="shell">
      <header class="topbar">
        <div class="topbar-inner">
          <div class="brand">
            <svg
              class="brand-mark"
              width="28"
              height="28"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width={2.6}
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M4 19 19 4M6 4h13v13M4 11l7-7M12 19l7-7" />
            </svg>
            <strong>Agenthaul</strong>
            {data?.controlPlane?.mode === "remote" && <span class="tag tag-subtle">Control Plane</span>}
          </div>

          {connected && (
            <nav class="nav-tabs" aria-label="Dashboard sections">
              <button type="button" class={tab === "logs" ? "active" : ""} onClick={() => setTab("logs")}>
                Runs & Logs
                {runningTotal > 0 && <span class="nav-badge live">{runningTotal}</span>}
                {runningTotal === 0 && failedRecent > 0 && <span class="nav-badge bad">{failedRecent}</span>}
              </button>
              <button type="button" class={tab === "insights" ? "active" : ""} onClick={() => setTab("insights")}>
                Insights
              </button>
              <button type="button" class={tab === "usage" ? "active" : ""} onClick={() => setTab("usage")}>
                Tier Usage
                {usageAlertCount > 0 && <span class="nav-badge warn">{usageAlertCount}</span>}
              </button>
              <button type="button" class={tab === "resources" ? "active" : ""} onClick={() => setTab("resources")}>
                Resources
                {(data?.phones.length ?? 0) > 0 && <span class="nav-badge">{data?.phones.length}</span>}
              </button>
            </nav>
          )}

          <div class="topbar-right">
            {connected && (data?.hosts?.length ?? 0) > 0 && (
              <select
                class="select-sm"
                aria-label="Filter by host"
                value={hostFilter}
                onChange={(e) => setHostFilter((e.target as HTMLSelectElement).value)}
              >
                <option value="">All hosts ({data?.hosts?.length ?? 0})</option>
                {(data?.hosts ?? []).map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.label} {h.online ? "●" : "○"}
                  </option>
                ))}
              </select>
            )}

            {connected && projectOptions.length > 1 && (
              <select
                class="select-sm"
                aria-label="Filter by workspace"
                value={projectFilter}
                onChange={(e) => setProjectFilter((e.target as HTMLSelectElement).value)}
              >
                <option value="">All workspaces ({projectOptions.length})</option>
                {projectOptions.map(([root, label]) => (
                  <option key={root} value={root}>
                    {label}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              class="icon-btn"
              onClick={() => setDensity((d) => (d === "comfortable" ? "compact" : "comfortable"))}
              title={`Switch to ${density === "comfortable" ? "compact" : "comfortable"} density`}
            >
              {density === "comfortable" ? "Compact" : "Comfy"}
            </button>

            <button
              type="button"
              class="icon-btn"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              title="Toggle light/dark theme"
            >
              {theme === "dark" ? "Light" : "Dark"}
            </button>

            {connected && (
              <>
                <button
                  type="button"
                  class="icon-btn"
                  onClick={() => setShowShortcuts((v) => !v)}
                  title="Keyboard shortcuts (?)"
                >
                  ?
                </button>
                <button
                  id="state"
                  type="button"
                  class={`state-pill ${streamState}`}
                  onClick={() => setPaused((p) => !p)}
                  title={paused ? "Resume live SSE updates" : "Pause live SSE updates"}
                >
                  {streamState === "live" && "● Live"}
                  {streamState === "paused" && "❚❚ Paused"}
                  {streamState === "reconnecting" && "↻ Reconnecting"}
                </button>
                <button type="button" class="icon-btn" onClick={disconnect} title="Disconnect">
                  Logout
                </button>
              </>
            )}

            {!connected && (
              <span id="state" class="state-pill disconnected">
                Disconnected
              </span>
            )}
          </div>
        </div>
      </header>

      <main class={tab === "logs" && connected ? "main-wide" : "main-centered"}>
        {notice && (
          <div id="notice" class="notice-banner" role="alert">
            <span>{notice}</span>
            <button type="button" class="mini-btn" onClick={() => setNotice("")}>
              Dismiss
            </button>
          </div>
        )}

        {!connected && (
          <form id="login" class="login-card" onSubmit={onLogin}>
            <div class="login-head">
              <h1>Connect to Agenthaul</h1>
              <p class="muted">Enter the daemon bearer token (`AGENTHAUL_MCP_TOKEN`) to stream live runs, logs, and usage.</p>
            </div>
            <label class="field">
              <span>Bearer token</span>
              <input
                id="token"
                type="password"
                required
                autoComplete="off"
                placeholder="Paste bearer token..."
                value={tokenInput}
                onInput={(e) => setTokenInput((e.target as HTMLInputElement).value)}
              />
            </label>
            <button type="submit" class="btn btn-primary btn-full">
              Connect
            </button>
            <div class="muted login-foot">Held in memory only for this tab · never written to storage.</div>
          </form>
        )}

        {connected && !data && (
          <div class="empty-state">
            <div class="empty-title">Loading daemon snapshot...</div>
          </div>
        )}

        {connected && data && (
          <div id="app">
            {tab === "logs" && (
              <div class="logs-workspace">
                <div class="filter-panel">
                  <div class="filter-row-main">
                    <div class="unified-search">
                      <input
                        ref={searchBoxRef}
                        id="query"
                        type="search"
                        placeholder="Search runs, branches, tools, or full logs...  (press /)"
                        aria-label="Search runs and logs"
                        value={searchInput}
                        onInput={(e) => setSearchInput((e.target as HTMLInputElement).value)}
                      />
                      {searchingLogs && <span class="search-spinner">searching…</span>}
                      {searchInput && (
                        <button type="button" class="icon-clear" onClick={() => setSearchInput("")} title="Clear search">
                          ×
                        </button>
                      )}
                    </div>

                    <div class="btn-group" role="group" aria-label="Search scope">
                      {(
                        [
                          ["both", "All"],
                          ["logs", "Logs"],
                          ["meta", "Meta"],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          class={`mini-btn ${searchScope === id ? "active-chip" : ""}`}
                          onClick={() => setSearchScope(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div class="btn-group" role="group" aria-label="Time window">
                      {(["1h", "24h", "7d", "30d", "all", "custom"] as const).map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          class={`mini-btn ${timePreset === preset ? "active-chip" : ""}`}
                          onClick={() => setTimePreset(preset)}
                        >
                          {preset === "all" ? "All" : preset === "custom" ? "Custom" : preset}
                        </button>
                      ))}
                    </div>

                    <div class="layout-switch">
                      <div class="btn-group" role="group" aria-label="Workspace layout">
                        <button
                          type="button"
                          class={`mini-btn ${layout === "split" ? "active-chip" : ""}`}
                          onClick={() => setLayout("split")}
                          title="Side-by-side runs & logs"
                        >
                          Split
                        </button>
                        <button
                          type="button"
                          class={`mini-btn ${layout === "stacked" ? "active-chip" : ""}`}
                          onClick={() => setLayout("stacked")}
                          title="Table on top, logs below"
                        >
                          Table
                        </button>
                        <button
                          type="button"
                          class={`mini-btn ${layout === "focus" ? "active-chip" : ""}`}
                          disabled={!selectedRun}
                          onClick={() => setLayout("focus")}
                          title="Maximize logs (f)"
                        >
                          Focus
                        </button>
                      </div>
                    </div>
                  </div>

                  <div class="filter-row-chips">
                    <div class="chip-group" role="group" aria-label="Filter by status">
                      <button
                        type="button"
                        class={`chip ${statusFilter === "" ? "active-chip" : ""}`}
                        onClick={() => setStatusFilter("")}
                      >
                        All <span class="chip-count">{data.runs.length}</span>
                      </button>
                      {(["running", "failed", "done", "cancelled", "unknown", "interrupted"] as const).map((st) => {
                        const cnt = filterOptions.statuses.get(st) ?? 0;
                        if (cnt === 0 && statusFilter !== st) return null;
                        return (
                          <button
                            key={st}
                            type="button"
                            class={`chip chip-status-${st} ${statusFilter === st ? "active-chip" : ""}`}
                            onClick={() => setStatusFilter((cur) => (cur === st ? "" : st))}
                          >
                            {st} <span class="chip-count">{cnt}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div class="divider-v" />

                    <div class="chip-group" role="group" aria-label="Filter by workload category">
                      {(
                        [
                          ["check", "Checks"],
                          ["run", "Runs"],
                          ["phone", "Phone"],
                          ["ios", "iOS"],
                          ["tool", "Tools"],
                          ["ops", "Ops"],
                        ] as const
                      ).map(([cat, label]) => {
                        const cnt = filterOptions.categories.get(cat) ?? 0;
                        if (cnt === 0 && categoryFilter !== cat) return null;
                        return (
                          <button
                            key={cat}
                            type="button"
                            class={`chip ${categoryFilter === cat ? "active-chip" : ""}`}
                            onClick={() => setCategoryFilter((cur) => (cur === cat ? "all" : cat))}
                          >
                            <span class={`cat-dot cat-${cat}`} />
                            {label} <span class="chip-count">{cnt}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div class="filter-row-right">
                      <button
                        type="button"
                        class={`mini-btn ${showMoreFilters || providerFilter || toolFilter || branchFilter ? "active-chip" : ""}`}
                        onClick={() => setShowMoreFilters((v) => !v)}
                      >
                        More filters
                        {(providerFilter ? 1 : 0) + (toolFilter ? 1 : 0) + (branchFilter ? 1 : 0) > 0
                          ? ` (${(providerFilter ? 1 : 0) + (toolFilter ? 1 : 0) + (branchFilter ? 1 : 0)})`
                          : ""}
                      </button>
                      {activeFilterCount > 0 && (
                        <button type="button" class="mini-btn danger-ghost" onClick={resetAllFilters}>
                          Reset ({activeFilterCount})
                        </button>
                      )}
                      <span class="muted result-count" id="archive">
                        {filteredRuns.length} matching
                      </span>
                    </div>
                  </div>

                  {(showMoreFilters || timePreset === "custom" || providerFilter || toolFilter || branchFilter) && (
                    <div class="filter-row-extra" id="filters">
                      <select
                        id="provider"
                        aria-label="Provider"
                        value={providerFilter}
                        onChange={(e) => setProviderFilter((e.target as HTMLSelectElement).value)}
                      >
                        <option value="">All providers</option>
                        {filterOptions.providers.map(([p, cnt]) => (
                          <option key={p} value={p}>
                            {p} ({cnt})
                          </option>
                        ))}
                      </select>

                      <select
                        id="tool"
                        aria-label="Tool"
                        value={toolFilter}
                        onChange={(e) => setToolFilter((e.target as HTMLSelectElement).value)}
                      >
                        <option value="">All tools</option>
                        {filterOptions.tools.map(([t, cnt]) => (
                          <option key={t} value={t}>
                            {toolLabel(t)} ({cnt})
                          </option>
                        ))}
                      </select>

                      {filterOptions.branches.length > 0 && (
                        <select
                          aria-label="Branch"
                          value={branchFilter}
                          onChange={(e) => setBranchFilter((e.target as HTMLSelectElement).value)}
                        >
                          <option value="">All branches</option>
                          {filterOptions.branches.map(([b, cnt]) => (
                            <option key={b} value={b}>
                              {b} ({cnt})
                            </option>
                          ))}
                        </select>
                      )}

                      {timePreset === "custom" && (
                        <>
                          <label class="date-field">
                            <span>From</span>
                            <input
                              id="from"
                              type="datetime-local"
                              value={fromCustom}
                              onInput={(e) => setFromCustom((e.target as HTMLInputElement).value)}
                            />
                          </label>
                          <label class="date-field">
                            <span>To</span>
                            <input
                              id="to"
                              type="datetime-local"
                              value={toCustom}
                              onInput={(e) => setToCustom((e.target as HTMLInputElement).value)}
                            />
                          </label>
                        </>
                      )}
                    </div>
                  )}
                </div>

                <div
                  ref={splitContainerRef}
                  class={`workspace-body layout-${layout}`}
                  style={layout === "split" ? { gridTemplateColumns: `${splitPct}% 6px minmax(0, 1fr)` } : undefined}
                >
                  {layout !== "focus" && (
                    <div class="runs-pane">
                      <RunsTable
                        runs={filteredRuns}
                        selected={selected}
                        compactList={layout === "split"}
                        nowMs={nowMs}
                        searchHits={searchHits}
                        searchQuery={searchInput.trim()}
                        onSelect={(id) => setSelected(id)}
                        onCancel={(r) => void runAction("Cancel", "cancel", { root: r.root, id: r.id })}
                      />
                    </div>
                  )}

                  {layout === "split" && (
                    <div
                      class="split-handle"
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="Resize runs and log panes"
                      onMouseDown={startSplitDrag}
                    />
                  )}

                  <div class="inspector-pane">
                    {selectedRun ? (
                      <LogViewer
                        run={selectedRun}
                        logText={logText}
                        loading={logLoading}
                        initialQuery={searchScope !== "meta" ? searchInput.trim() : ""}
                        maximized={layout === "focus"}
                        nowMs={nowMs}
                        onToggleMaximize={() => setLayout((cur) => (cur === "focus" ? "split" : "focus"))}
                        onClose={() => {
                          setSelected(null);
                          if (layout === "focus") setLayout("split");
                        }}
                        onCancel={(r) => void runAction("Cancel", "cancel", { root: r.root, id: r.id })}
                      />
                    ) : (
                      <div class="empty-state inspector-empty">
                        <div class="empty-title">Select a run to inspect logs</div>
                        <div class="empty-sub">Use j / k to step through runs, or / to search across all logs.</div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {tab === "insights" && (
              <InsightsView
                data={data}
                periodDays={periodDays}
                projectFilter={projectFilter}
                onChangePeriod={setPeriodDays}
                onJumpToLogs={jumpToLogs}
                onOpenUsage={() => setTab("usage")}
              />
            )}

            {tab === "usage" && (
              <UsageView
                data={data}
                nowMs={nowMs}
                fetchUsageMonth={fetchUsageMonth}
                onJumpToProviderRuns={(prov) => jumpToLogs({ provider: prov })}
              />
            )}

            {tab === "resources" && (
              <ResourcesView
                data={data}
                nowMs={nowMs}
                actionBusy={actionBusy}
                inventoryResult={inventoryResult}
                onRunAction={runAction}
                onInspectRun={(id) => {
                  setSelected(id);
                  setTab("logs");
                }}
              />
            )}
          </div>
        )}
      </main>

      {showShortcuts && (
        <div class="modal-backdrop" onClick={() => setShowShortcuts(false)}>
          <div class="modal-card" onClick={(e) => e.stopPropagation()}>
            <div class="panel-head compact">
              <h2>Keyboard shortcuts</h2>
              <button type="button" class="mini-btn" onClick={() => setShowShortcuts(false)}>
                Esc
              </button>
            </div>
            <div class="shortcut-list">
              <div><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd><span>Switch dashboard views</span></div>
              <div><kbd>/</kbd><span>Focus unified runs & log search</span></div>
              <div><kbd>j</kbd> / <kbd>k</kbd><span>Select next / previous run</span></div>
              <div><kbd>f</kbd><span>Expand / restore log inspector</span></div>
              <div><kbd>Enter</kbd> / <kbd>Shift+Enter</kbd><span>Next / previous match inside log search</span></div>
              <div><kbd>?</kbd><span>Toggle this help</span></div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
