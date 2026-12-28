import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  formatBytes,
  formatClock,
  formatDuration,
  parseLogText,
  projectName,
  shortPath,
  toolLabel,
} from "./format.js";
import type { AnsiSegment, ParsedLogLine, Run } from "./types.js";

type TsMode = "relative" | "clock" | "off";
type FilterMode = "filter" | "highlight";

const STREAM_ORDER = ["stdout", "stderr", "stage", "error", "logcat", "legacy"];
const DEFAULT_MAX_RENDER = 2000;

function renderHighlightedSegments(
  segments: AnsiSegment[],
  matcher: RegExp | null,
  activeLine: boolean,
) {
  if (!matcher) {
    return segments.map((seg, i) =>
      seg.cls ? (
        <span key={i} class={seg.cls}>
          {seg.text}
        </span>
      ) : (
        <span key={i}>{seg.text}</span>
      ),
    );
  }
  return segments.map((seg, i) => {
    const parts: (string | { hit: string })[] = [];
    matcher.lastIndex = 0;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = matcher.exec(seg.text)) !== null) {
      if (m[0].length === 0) {
        matcher.lastIndex++;
        continue;
      }
      if (m.index > last) parts.push(seg.text.slice(last, m.index));
      parts.push({ hit: m[0] });
      last = m.index + m[0].length;
    }
    if (last < seg.text.length) parts.push(seg.text.slice(last));
    if (!parts.length) return <span key={i} class={seg.cls}>{seg.text}</span>;
    return (
      <span key={i} class={seg.cls}>
        {parts.map((part, j) =>
          typeof part === "string" ? (
            part
          ) : (
            <mark key={j} class={activeLine ? "active-mark" : ""}>
              {part.hit}
            </mark>
          ),
        )}
      </span>
    );
  });
}

export function LogViewer({
  run,
  logText,
  loading,
  initialQuery,
  maximized,
  nowMs,
  onToggleMaximize,
  onClose,
  onCancel,
}: {
  run: Run;
  logText: string;
  loading: boolean;
  initialQuery: string;
  maximized: boolean;
  nowMs: number;
  onToggleMaximize: () => void;
  onClose: () => void;
  onCancel: (run: Run) => void;
}) {
  const [textQuery, setTextQuery] = useState(initialQuery);
  const [filterMode, setFilterMode] = useState<FilterMode>("filter");
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [invertMatch, setInvertMatch] = useState(false);
  const [activeStream, setActiveStream] = useState<string>("all"); // "all" | "errors" | stream name
  const [activeStep, setActiveStep] = useState<string>("");
  const [tsMode, setTsMode] = useState<TsMode>("relative");
  const [wrap, setWrap] = useState(true);
  const [follow, setFollow] = useState(true);
  const [showMeta, setShowMeta] = useState(false);
  const [showAllLines, setShowAllLines] = useState(false);
  const [matchCursor, setMatchCursor] = useState(0);
  const [copied, setCopied] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setActiveStep("");
    setActiveStream("all");
    setShowAllLines(false);
    setMatchCursor(0);
    setConfirmCancel(false);
    setTextQuery(initialQuery);
    setFollow(!run.ended);
  }, [run.id]);

  const parsedLines = useMemo(() => parseLogText(logText), [logText]);

  const streamCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    let errorCount = 0;
    for (const line of parsedLines) {
      counts[line.stream] = (counts[line.stream] ?? 0) + 1;
      if (line.isErrorLike) errorCount++;
    }
    return { counts, errorCount };
  }, [parsedLines]);

  const distinctSteps = useMemo(() => {
    const seen = new Set<string>();
    for (const line of parsedLines) {
      if (line.step) seen.add(line.step);
    }
    return [...seen];
  }, [parsedLines]);

  const { matcher, regexError } = useMemo(() => {
    const q = textQuery.trim();
    if (!q) return { matcher: null, regexError: "" };
    try {
      const source = useRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return { matcher: new RegExp(source, caseSensitive ? "g" : "gi"), regexError: "" };
    } catch (e) {
      return { matcher: null, regexError: (e as Error).message };
    }
  }, [textQuery, useRegex, caseSensitive]);

  const { visibleLines, matchedIndices } = useMemo(() => {
    const base: ParsedLogLine[] = [];
    for (const line of parsedLines) {
      if (activeStream === "errors") {
        if (!line.isErrorLike) continue;
      } else if (activeStream !== "all" && line.stream !== activeStream) {
        continue;
      }
      if (activeStep && line.step !== activeStep) continue;
      base.push(line);
    }

    if (!matcher) {
      return { visibleLines: base, matchedIndices: [] as number[] };
    }

    const hits: number[] = [];
    if (filterMode === "filter") {
      const kept: ParsedLogLine[] = [];
      for (const line of base) {
        matcher.lastIndex = 0;
        const ok = matcher.test(line.plain);
        if (invertMatch ? !ok : ok) {
          kept.push(line);
          if (!invertMatch) hits.push(line.index);
        }
      }
      return { visibleLines: kept, matchedIndices: hits };
    }

    for (const line of base) {
      matcher.lastIndex = 0;
      if (matcher.test(line.plain)) hits.push(line.index);
    }
    return { visibleLines: base, matchedIndices: hits };
  }, [parsedLines, activeStream, activeStep, matcher, filterMode, invertMatch]);

  const activeMatchLineIndex = matchedIndices.length
    ? matchedIndices[((matchCursor % matchedIndices.length) + matchedIndices.length) % matchedIndices.length]
    : null;

  const truncated = !showAllLines && visibleLines.length > DEFAULT_MAX_RENDER;
  const renderedLines = truncated ? visibleLines.slice(visibleLines.length - DEFAULT_MAX_RENDER) : visibleLines;

  useEffect(() => {
    if (!follow) return;
    const el = viewportRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [renderedLines.length, follow, run.id]);

  const scrollToLine = (lineIndex: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const target = el.querySelector(`[data-line="${lineIndex}"]`);
    if (target) {
      setFollow(false);
      target.scrollIntoView({ block: "center" });
    }
  };

  const jumpToMatch = (delta: number) => {
    if (!matchedIndices.length) return;
    const next = ((matchCursor + delta) % matchedIndices.length + matchedIndices.length) % matchedIndices.length;
    setMatchCursor(next);
    const lineIndex = matchedIndices[next];
    if (lineIndex !== undefined) {
      if (truncated && lineIndex < (renderedLines[0]?.index ?? 0)) {
        setShowAllLines(true);
        setTimeout(() => scrollToLine(lineIndex), 20);
      } else {
        scrollToLine(lineIndex);
      }
    }
  };

  const jumpToFirstError = () => {
    const firstErr = visibleLines.find((l) => l.stream === "error" || l.stream === "stderr") ?? visibleLines.find((l) => l.isErrorLike);
    if (!firstErr) return;
    if (truncated && firstErr.index < (renderedLines[0]?.index ?? 0)) {
      setShowAllLines(true);
      setTimeout(() => scrollToLine(firstErr.index), 20);
    } else {
      scrollToLine(firstErr.index);
    }
  };

  const copyLogs = async () => {
    const payload = visibleLines.map((l) => l.raw).join("\n");
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* Clipboard unavailable */
    }
  };

  const downloadLogs = () => {
    const blob = new Blob([visibleLines.map((l) => l.raw).join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${run.id}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const links = useMemo(
    () =>
      [
        run.details?.url,
        run.details?.prCommentUrl,
        ...(run.details?.published ?? []).map((p) => p.url),
      ].filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u)),
    [run],
  );

  const checkSteps = run.details?.steps ?? [];
  const totalStepMs = useMemo(() => checkSteps.reduce((acc, s) => acc + Math.max(s.ms, 0), 0), [checkSteps]);
  const durationMs = (run.ended ?? nowMs) - run.started;
  const availableStreams = STREAM_ORDER.filter((s) => (streamCounts.counts[s] ?? 0) > 0);
  const firstTs = parsedLines.find((l) => l.tsMs !== null)?.tsMs ?? run.started;

  return (
    <div class={`inspector ${maximized ? "maximized" : ""}`} id="detail">
      <div class="inspector-head">
        <div class="inspector-title-row">
          <div class="inspector-title">
            <span class={`pill status-${run.status}`}>
              <span class={run.status === "running" ? "pulse-dot" : ""}>
                {run.status === "done" ? "✓" : run.status === "failed" ? "✕" : run.status === "running" ? "●" : "⊘"}
              </span>
              {run.status}
            </span>
            <h2 id="title">{toolLabel(run.tool)}</h2>
            {run.provider && <span class="tag">{run.provider}</span>}
            {run.machine && <span class="tag tag-mono" title="Machine ID">{run.machine}</span>}
          </div>
          <div class="inspector-actions">
            {!run.ended && run.cancellable && (
              confirmCancel ? (
                <>
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    onClick={() => {
                      setConfirmCancel(false);
                      onCancel(run);
                    }}
                  >
                    Confirm cancel
                  </button>
                  <button type="button" class="btn btn-sm" onClick={() => setConfirmCancel(false)}>
                    Keep
                  </button>
                </>
              ) : (
                <button type="button" class="btn btn-danger-ghost btn-sm" onClick={() => setConfirmCancel(true)}>
                  Cancel
                </button>
              )
            )}
            <button
              type="button"
              class={`btn btn-sm ${showMeta ? "btn-active" : ""}`}
              onClick={() => setShowMeta((v) => !v)}
              title="Inspect run metadata & timings"
            >
              Details
            </button>
            <button
              type="button"
              class="btn btn-sm"
              onClick={onToggleMaximize}
              title={maximized ? "Restore split view (f)" : "Focus full logs (f)"}
            >
              {maximized ? "Restore" : "Expand"}
            </button>
            <button type="button" class="btn btn-sm" onClick={onClose} title="Close inspector (Esc)">
              ✕
            </button>
          </div>
        </div>

        <div class="inspector-meta-strip">
          <span title={run.root}>
            <strong>{projectName(run)}</strong>
            {run.root ? ` (${shortPath(run.root)})` : ""}
          </span>
          {(run.branch || run.sha) && (
            <span class="mono">
              {run.branch || "detached"}
              {run.sha ? ` @ ${run.sha.slice(0, 7)}` : ""}
            </span>
          )}
          <span title={new Date(run.started).toLocaleString()}>
            {new Date(run.started).toLocaleTimeString()} · <strong>{formatDuration(durationMs)}</strong>
          </span>
          {run.files !== undefined && (
            <span>
              Sync: {run.files} {run.files === 1 ? "file" : "files"}
              {run.bytes !== undefined ? ` (${formatBytes(run.bytes)})` : ""}
            </span>
          )}
          <span class="mono muted">{run.id}</span>
        </div>

        {run.details?.error && (
          <div class="error-banner" role="status">
            <strong>Error:</strong> {String(run.details.error)}
          </div>
        )}

        {links.length > 0 && (
          <div id="links" class="link-strip">
            {links.map((url) => (
              <a key={url} href={url} target="_blank" rel="noopener noreferrer" class="ext-link">
                ↗ {url.replace(/^https?:\/\//, "").slice(0, 72)}
              </a>
            ))}
          </div>
        )}

        {checkSteps.length > 0 && (
          <div class="step-waterfall" id="steps">
            <div class="step-waterfall-bars">
              {checkSteps.map((step) => {
                const share = totalStepMs > 0 ? Math.max(4, (step.ms / totalStepMs) * 100) : 100 / checkSteps.length;
                const isSelected = activeStep === step.name;
                return (
                  <button
                    key={step.name}
                    type="button"
                    class={`step-seg ${step.ok ? "ok" : "bad"} ${isSelected ? "active" : ""}`}
                    style={{ width: `${share}%` }}
                    title={`Click to filter logs to "${step.name}" (${formatDuration(step.ms)})`}
                    onClick={() => setActiveStep((prev) => (prev === step.name ? "" : step.name))}
                  >
                    <span class="step-seg-name">
                      {step.ok ? "✓" : "✕"} {step.name}
                    </span>
                    <span class="step-seg-ms">{formatDuration(step.ms)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {!checkSteps.length && run.stages.length > 0 && (
          <div class="stage-strip" id="steps">
            {run.stages.slice(-8).map((st, idx) => (
              <span key={`${st.at}-${idx}`} class={`stage-pill ${st.status === "failed" ? "bad" : ""}`}>
                {st.name}
                {st.durationMs != null ? ` · ${formatDuration(st.durationMs)}` : ""}
              </span>
            ))}
          </div>
        )}
      </div>

      {showMeta && (
        <div class="meta-drawer">
          <div class="meta-grid">
            <div><span class="muted">Run ID</span><div class="mono">{run.id}</div></div>
            <div><span class="muted">Started</span><div>{new Date(run.started).toLocaleString()}</div></div>
            <div><span class="muted">Ended</span><div>{run.ended ? new Date(run.ended).toLocaleString() : "In progress"}</div></div>
            <div><span class="muted">Mode</span><div>{run.owned === undefined ? "—" : run.owned ? "Ephemeral" : "Persistent / attached"}</div></div>
            {run.details?.logsDir && <div><span class="muted">Logs dir</span><div class="mono truncate">{String(run.details.logsDir)}</div></div>}
            {run.details?.outDir && <div><span class="muted">Out dir</span><div class="mono truncate">{String(run.details.outDir)}</div></div>}
          </div>
          <details>
            <summary>Raw JSON metadata</summary>
            <pre id="metadata">{JSON.stringify(run, null, 2)}</pre>
          </details>
        </div>
      )}

      <div class="log-toolbar">
        <div class="log-toolbar-row">
          <div class="chip-group" role="group" aria-label="Filter by stream">
            <button
              type="button"
              class={`chip ${activeStream === "all" ? "active-chip" : ""}`}
              onClick={() => setActiveStream("all")}
            >
              All <span class="chip-count">{parsedLines.length}</span>
            </button>
            {streamCounts.errorCount > 0 && (
              <button
                type="button"
                class={`chip chip-danger ${activeStream === "errors" ? "active-chip" : ""}`}
                onClick={() => setActiveStream((s) => (s === "errors" ? "all" : "errors"))}
                title="Show stderr, error streams, and lines matching error keywords"
              >
                Errors <span class="chip-count">{streamCounts.errorCount}</span>
              </button>
            )}
            {availableStreams.map((stream) => (
              <button
                key={stream}
                type="button"
                class={`chip stream-chip-${stream} ${activeStream === stream ? "active-chip" : ""}`}
                onClick={() => setActiveStream((s) => (s === stream ? "all" : stream))}
              >
                {stream} <span class="chip-count">{streamCounts.counts[stream]}</span>
              </button>
            ))}
          </div>

          {distinctSteps.length > 1 && (
            <select
              class="select-sm"
              aria-label="Filter by log step"
              value={activeStep}
              onChange={(e) => setActiveStep((e.target as HTMLSelectElement).value)}
            >
              <option value="">All steps ({distinctSteps.length})</option>
              {distinctSteps.map((st) => (
                <option key={st} value={st}>
                  Step: {st}
                </option>
              ))}
            </select>
          )}
          {activeStep && distinctSteps.length <= 1 && (
            <button type="button" class="chip active-chip" onClick={() => setActiveStep("")}>
              Step: {activeStep} ×
            </button>
          )}
        </div>

        <div class="log-toolbar-row">
          <div class="log-search-box">
            <input
              ref={searchInputRef}
              id="filter"
              placeholder="Filter or highlight log lines..."
              aria-label="Filter log lines"
              value={textQuery}
              onInput={(e) => {
                setTextQuery((e.target as HTMLInputElement).value);
                setMatchCursor(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matchedIndices.length) {
                  e.preventDefault();
                  jumpToMatch(e.shiftKey ? -1 : 1);
                }
              }}
            />
            {textQuery && (
              <button
                id="clear"
                type="button"
                class="icon-clear"
                onClick={() => {
                  setTextQuery("");
                  setMatchCursor(0);
                }}
                title="Clear search"
              >
                ×
              </button>
            )}
          </div>

          <div class="btn-group">
            <button
              type="button"
              class={`mini-btn ${filterMode === "filter" ? "active-chip" : ""}`}
              onClick={() => setFilterMode("filter")}
              title="Show only matching lines"
            >
              Filter
            </button>
            <button
              type="button"
              class={`mini-btn ${filterMode === "highlight" ? "active-chip" : ""}`}
              onClick={() => setFilterMode("highlight")}
              title="Keep all lines and highlight matches"
            >
              Highlight
            </button>
          </div>

          <div class="btn-group">
            <button
              type="button"
              class={`mini-btn mono ${useRegex ? "active-chip" : ""}`}
              onClick={() => setUseRegex((v) => !v)}
              title="Regular expression"
            >
              .*
            </button>
            <button
              type="button"
              class={`mini-btn mono ${caseSensitive ? "active-chip" : ""}`}
              onClick={() => setCaseSensitive((v) => !v)}
              title="Match case"
            >
              Aa
            </button>
            {filterMode === "filter" && (
              <button
                type="button"
                class={`mini-btn mono ${invertMatch ? "active-chip" : ""}`}
                onClick={() => setInvertMatch((v) => !v)}
                title="Exclude matching lines"
              >
                !
              </button>
            )}
          </div>

          {textQuery.trim() && !regexError && (
            <div class="match-nav">
              <span class="muted mono">
                {matchedIndices.length
                  ? `${((matchCursor % matchedIndices.length) + matchedIndices.length) % matchedIndices.length + 1}/${matchedIndices.length}`
                  : "0 hits"}
              </span>
              <button type="button" class="mini-btn" disabled={!matchedIndices.length} onClick={() => jumpToMatch(-1)} title="Previous match (Shift+Enter)">
                ↑
              </button>
              <button type="button" class="mini-btn" disabled={!matchedIndices.length} onClick={() => jumpToMatch(1)} title="Next match (Enter)">
                ↓
              </button>
            </div>
          )}

          <div class="log-view-controls">
            {streamCounts.errorCount > 0 && (
              <button type="button" class="mini-btn danger-ghost" onClick={jumpToFirstError} title="Scroll to first error line">
                1st error
              </button>
            )}
            <button
              type="button"
              class="mini-btn"
              onClick={() => setTsMode((m) => (m === "relative" ? "clock" : m === "clock" ? "off" : "relative"))}
              title="Cycle timestamp display"
            >
              Time: {tsMode === "relative" ? "+rel" : tsMode === "clock" ? "clock" : "off"}
            </button>
            <button
              type="button"
              class={`mini-btn ${wrap ? "active-chip" : ""}`}
              onClick={() => setWrap((v) => !v)}
            >
              Wrap
            </button>
            <button
              type="button"
              class={`mini-btn ${follow ? "active-chip" : ""}`}
              onClick={() => {
                setFollow((v) => !v);
                if (!follow && viewportRef.current) {
                  viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
                }
              }}
              title="Auto-scroll as new log lines arrive"
            >
              {run.status === "running" && follow ? "● Tail" : "Tail"}
            </button>
            <button type="button" class="mini-btn" onClick={copyLogs}>
              {copied ? "Copied ✓" : "Copy"}
            </button>
            <button type="button" class="mini-btn" onClick={downloadLogs} title="Download visible logs">
              .log
            </button>
          </div>
        </div>

        {regexError && <div class="regex-error">Invalid regex: {regexError}</div>}
      </div>

      <div
        id="log"
        ref={viewportRef}
        class={`log-viewport ${wrap ? "log-wrap" : "log-nowrap"}`}
        onScroll={() => {
          const el = viewportRef.current;
          if (!el) return;
          const atBottom = el.scrollHeight - el.scrollTop <= el.clientHeight + 24;
          if (!atBottom && follow) setFollow(false);
        }}
      >
        {truncated && (
          <div class="log-trunc-banner">
            <span>
              Showing latest {DEFAULT_MAX_RENDER.toLocaleString()} of {visibleLines.length.toLocaleString()} lines for speed.
            </span>
            <button type="button" class="mini-btn" onClick={() => setShowAllLines(true)}>
              Render all {visibleLines.length.toLocaleString()} lines
            </button>
          </div>
        )}
        {!renderedLines.length ? (
          <div class="log-empty">
            {loading
              ? "Loading logs..."
              : parsedLines.length
                ? "No log lines match the active filters."
                : "No output recorded for this run."}
          </div>
        ) : (
          renderedLines.map((line, i) => {
            const prev = i > 0 ? renderedLines[i - 1] : null;
            const showStepBadge = line.step && line.step !== prev?.step;
            const isActiveMatch = activeMatchLineIndex === line.index;
            const tsText =
              tsMode === "off" || line.tsMs === null
                ? ""
                : tsMode === "clock"
                  ? formatClock(line.tsMs)
                  : `+${((Math.max(0, line.tsMs - firstTs)) / 1000).toFixed(1)}s`;
            return (
              <div
                key={line.index}
                data-line={line.index}
                class={`log-line stream-${line.stream} ${isActiveMatch ? "log-line-active" : ""}`}
              >
                <span class="log-ln">{line.index}</span>
                {tsMode !== "off" && <span class="log-ts">{tsText}</span>}
                <span class={`log-stream-tag st-${line.stream}`}>{line.stream}</span>
                {showStepBadge ? (
                  <button
                    type="button"
                    class="log-step-tag"
                    title={`Filter to step "${line.step}"`}
                    onClick={() => setActiveStep((s) => (s === line.step ? "" : line.step))}
                  >
                    {line.step}
                  </button>
                ) : (
                  <span class="log-step-spacer" />
                )}
                <span class="log-body">
                  {renderHighlightedSegments(line.segments, invertMatch ? null : matcher, isActiveMatch)}
                </span>
              </div>
            );
          })
        )}
      </div>

      <div class="log-footer">
        <span>
          Showing <strong>{visibleLines.length.toLocaleString()}</strong> of {parsedLines.length.toLocaleString()} lines
          {activeStep ? ` · step: ${activeStep}` : ""}
          {activeStream !== "all" ? ` · stream: ${activeStream}` : ""}
        </span>
        <span class="muted">
          {run.status === "running" ? "Live streaming every 1.5s" : `Finished · ${formatBytes(logText.length)}`}
        </span>
      </div>
    </div>
  );
}
