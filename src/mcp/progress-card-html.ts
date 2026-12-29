/**
 * Self-contained HTML/CSS/JS MCP Apps progress card (`ui://agenthaul/progress-card`).
 * Zero external dependencies or frontend frameworks; speaks standard MCP Apps
 * JSON-RPC 2.0 over `window.postMessage` (`ui/initialize`, `ui/notifications/tool-input`,
 * `ui/notifications/tool-result`, and `tools/call` polling of `agenthaul_progress_state`).
 */
export function renderProgressCardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agenthaul Progress</title>
<style>
  :root {
    --ah-bg: var(--card, #14161a);
    --ah-fg: var(--foreground, #e8ecf2);
    --ah-muted: var(--muted-foreground, #8e98a8);
    --ah-surface: var(--muted, rgba(255, 255, 255, 0.04));
    --ah-border: var(--border, rgba(255, 255, 255, 0.1));
    --ah-primary: var(--primary, #3b82f6);
    --ah-success: var(--success, #22c55e);
    --ah-danger: var(--destructive, #ef4444);
    --ah-warn: var(--warning, #f59e0b);
    --ah-radius: var(--radius, 10px);
    --ah-font: var(--font-sans, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    --ah-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  }
  @media (prefers-color-scheme: light) {
    :root {
      --ah-bg: var(--card, #ffffff);
      --ah-fg: var(--foreground, #111827);
      --ah-muted: var(--muted-foreground, #6b7280);
      --ah-surface: var(--muted, rgba(17, 24, 39, 0.04));
      --ah-border: var(--border, rgba(17, 24, 39, 0.12));
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: var(--ah-font);
    color: var(--ah-fg);
    background: transparent;
    font-size: 13px;
    line-height: 1.45;
  }
  .card {
    background: var(--ah-bg);
    border: 1px solid var(--ah-border);
    border-radius: var(--ah-radius);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--ah-primary);
  }
  .dot.running {
    animation: pulse 1.4s ease-in-out infinite;
  }
  .dot.done { background: var(--ah-success); }
  .dot.failed { background: var(--ah-danger); }
  .dot.cancelled { background: var(--ah-muted); }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.85); }
  }
  .title {
    font-weight: 600;
    font-size: 14px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pill {
    font-family: var(--ah-mono);
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--ah-surface);
    border: 1px solid var(--ah-border);
    color: var(--ah-muted);
    white-space: nowrap;
  }
  .pill.status-running { color: var(--ah-primary); border-color: color-mix(in srgb, var(--ah-primary) 35%, transparent); }
  .pill.status-done { color: var(--ah-success); border-color: color-mix(in srgb, var(--ah-success) 35%, transparent); }
  .pill.status-failed { color: var(--ah-danger); border-color: color-mix(in srgb, var(--ah-danger) 40%, transparent); }
  .stage-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    background: var(--ah-surface);
    border: 1px solid var(--ah-border);
    border-radius: 8px;
    padding: 8px 10px;
  }
  .stage-text {
    font-family: var(--ah-mono);
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .phase-tag {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--ah-muted);
    flex-shrink: 0;
  }
  .progress-wrap {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .progress-meta {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    color: var(--ah-muted);
  }
  .progress-track {
    height: 6px;
    border-radius: 999px;
    background: var(--ah-surface);
    overflow: hidden;
  }
  .progress-fill {
    height: 100%;
    background: var(--ah-primary);
    border-radius: 999px;
    transition: width 240ms ease;
  }
  .progress-fill.done { background: var(--ah-success); }
  .progress-fill.failed { background: var(--ah-danger); }
  .error-box {
    background: color-mix(in srgb, var(--ah-danger) 10%, transparent);
    border: 1px solid color-mix(in srgb, var(--ah-danger) 35%, transparent);
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .error-title {
    font-weight: 600;
    color: var(--ah-danger);
    font-size: 12px;
  }
  .error-msg {
    font-family: var(--ah-mono);
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .steps {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .step {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 6px;
    border-radius: 6px;
    font-size: 12px;
  }
  .step.running { background: var(--ah-surface); }
  .step-left {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .step-icon {
    width: 14px;
    text-align: center;
    flex-shrink: 0;
    font-family: var(--ah-mono);
    font-size: 11px;
  }
  .step-icon.done { color: var(--ah-success); }
  .step-icon.failed { color: var(--ah-danger); }
  .step-icon.running { color: var(--ah-primary); }
  .step-icon.pending, .step-icon.skipped { color: var(--ah-muted); }
  .step-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .step-dur {
    font-family: var(--ah-mono);
    font-size: 11px;
    color: var(--ah-muted);
    flex-shrink: 0;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--ah-muted);
  }
  .toggle-btn {
    background: none;
    border: 1px solid var(--ah-border);
    color: var(--ah-muted);
    border-radius: 6px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
    font-family: var(--ah-font);
  }
  .toggle-btn:hover { color: var(--ah-fg); }
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: 8px;
  }
  .thumb {
    background: var(--ah-surface);
    border: 1px solid var(--ah-border);
    border-radius: 8px;
    overflow: hidden;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    transition: border-color 150ms ease;
  }
  .thumb:hover { border-color: var(--ah-primary); }
  .thumb.highlight { border-color: var(--ah-danger); }
  .thumb img {
    width: 100%;
    height: 120px;
    object-fit: cover;
    display: block;
    background: #0b0d10;
  }
  .thumb-cap {
    padding: 5px 7px;
    font-size: 11px;
    color: var(--ah-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .link-btn {
    color: var(--ah-primary);
    text-decoration: none;
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid color-mix(in srgb, var(--ah-primary) 35%, transparent);
    background: color-mix(in srgb, var(--ah-primary) 8%, transparent);
  }
  .link-btn:hover { text-decoration: underline; }
  .lightbox {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.78);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 99;
  }
  .lightbox.open { display: flex; }
  .lightbox-inner {
    max-width: 92%;
    max-height: 520px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: center;
  }
  .lightbox img {
    max-width: 100%;
    max-height: 440px;
    border-radius: 8px;
    border: 1px solid var(--ah-border);
  }
  .lightbox-cap {
    color: #e8ecf2;
    font-size: 12px;
    font-family: var(--ah-mono);
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="card" id="card">
  <div class="header">
    <div class="title-row">
      <span class="dot running" id="dot"></span>
      <span class="title" id="title">Agenthaul</span>
    </div>
    <div class="badges" id="badges"></div>
  </div>
  <div class="stage-bar" id="stageBar">
    <span class="stage-text" id="stageText">Waiting for run...</span>
    <span class="phase-tag" id="phaseTag">starting</span>
  </div>
  <div class="progress-wrap hidden" id="progressWrap">
    <div class="progress-meta">
      <span id="progressLabel"></span>
      <span id="progressPct"></span>
    </div>
    <div class="progress-track"><div class="progress-fill" id="progressFill" style="width:0%"></div></div>
  </div>
  <div class="error-box hidden" id="errorBox">
    <div class="error-title" id="errorTitle"></div>
    <div class="error-msg" id="errorMsg"></div>
  </div>
  <div class="hidden" id="stepsSection">
    <div class="section-head">
      <span id="stepsHeading">Steps</span>
      <button type="button" class="toggle-btn hidden" id="stepsToggle">Show steps</button>
    </div>
    <div class="steps" id="stepsList"></div>
  </div>
  <div class="hidden" id="capturesSection">
    <div class="section-head">
      <span id="capturesHeading">Evidence</span>
    </div>
    <div class="gallery" id="gallery"></div>
  </div>
  <div class="links hidden" id="links"></div>
</div>
<div class="lightbox" id="lightbox" role="dialog" aria-modal="true">
  <div class="lightbox-inner">
    <img id="lightboxImg" alt="" />
    <div class="lightbox-cap" id="lightboxCap"></div>
  </div>
</div>
<script>
(function () {
  var state = {
    runId: "",
    jobId: "",
    tool: "",
    title: "Agenthaul",
    status: "running",
    phase: "starting",
    stage: "Starting...",
    startedAt: Date.now(),
    elapsedMs: 0,
    steps: [],
    captures: [],
    links: []
  };
  var stepsCollapsed = false;
  var pollTimer = null;
  var tickTimer = null;
  var rpcId = 1;
  var pendingRpc = Object.create(null);

  var $ = function (id) { return document.getElementById(id); };
  var elDot = $("dot");
  var elTitle = $("title");
  var elBadges = $("badges");
  var elStageBar = $("stageBar");
  var elStageText = $("stageText");
  var elPhaseTag = $("phaseTag");
  var elProgressWrap = $("progressWrap");
  var elProgressLabel = $("progressLabel");
  var elProgressPct = $("progressPct");
  var elProgressFill = $("progressFill");
  var elErrorBox = $("errorBox");
  var elErrorTitle = $("errorTitle");
  var elErrorMsg = $("errorMsg");
  var elStepsSection = $("stepsSection");
  var elStepsHeading = $("stepsHeading");
  var elStepsToggle = $("stepsToggle");
  var elStepsList = $("stepsList");
  var elCapturesSection = $("capturesSection");
  var elCapturesHeading = $("capturesHeading");
  var elGallery = $("gallery");
  var elLinks = $("links");
  var elLightbox = $("lightbox");
  var elLightboxImg = $("lightboxImg");
  var elLightboxCap = $("lightboxCap");

  elLightbox.addEventListener("click", function () {
    elLightbox.classList.remove("open");
  });
  elStepsToggle.addEventListener("click", function () {
    stepsCollapsed = !stepsCollapsed;
    render();
  });

  function formatDuration(ms) {
    var sec = Math.max(0, Math.round((ms || 0) / 1000));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m > 0 ? m + "m " + (s < 10 ? "0" : "") + s + "s" : sec + "s";
  }

  function formatCost(cost) {
    if (!cost) return "";
    var parts = [];
    if (typeof cost.estimatedUsd === "number") {
      parts.push("$" + cost.estimatedUsd.toFixed(cost.estimatedUsd < 0.1 ? 3 : 2));
    }
    if (typeof cost.phoneHours === "number" && cost.phoneHours > 0) {
      parts.push(cost.phoneHours.toFixed(2) + " phone-h");
    } else if (typeof cost.machineMinutes === "number" && cost.machineMinutes > 0) {
      parts.push(cost.machineMinutes.toFixed(1) + " min");
    }
    return parts.join(" · ");
  }

  function makePill(text, cls) {
    var span = document.createElement("span");
    span.className = "pill" + (cls ? " " + cls : "");
    span.textContent = text;
    return span;
  }

  function safeImageSrc(capture) {
    if (typeof capture.dataUrl === "string" && capture.dataUrl.indexOf("data:image/") === 0) return capture.dataUrl;
    if (typeof capture.url === "string" && (capture.url.indexOf("https://") === 0 || capture.url.indexOf("http://") === 0)) return capture.url;
    return "";
  }

  function render() {
    var status = state.status || "running";
    elDot.className = "dot " + status;
    elTitle.textContent = state.title || state.tool || "Agenthaul";

    elBadges.textContent = "";
    elBadges.appendChild(makePill(status, "status-" + status));
    var elapsed = status === "running" && state.startedAt ? Math.max(state.elapsedMs || 0, Date.now() - state.startedAt) : (state.elapsedMs || 0);
    elBadges.appendChild(makePill(formatDuration(elapsed)));
    if (state.provider) elBadges.appendChild(makePill(state.provider));
    if (state.machineId) elBadges.appendChild(makePill(state.machineId));
    var costText = formatCost(state.cost);
    if (costText) elBadges.appendChild(makePill(costText));

    if (status === "running") {
      elStageBar.classList.remove("hidden");
      elStageText.textContent = state.stage || "Running...";
      elPhaseTag.textContent = state.phase || "running";
    } else {
      elStageBar.classList.add("hidden");
    }

    if (typeof state.stepTotal === "number" && state.stepTotal > 0) {
      var idx = Math.min(state.stepTotal, Math.max(0, state.stepIndex || 0));
      var pct = Math.round((idx / state.stepTotal) * 100);
      elProgressWrap.classList.remove("hidden");
      elProgressLabel.textContent = "Step " + idx + " of " + state.stepTotal;
      elProgressPct.textContent = pct + "%";
      elProgressFill.style.width = pct + "%";
      elProgressFill.className = "progress-fill " + status;
    } else {
      elProgressWrap.classList.add("hidden");
    }

    if (status === "failed" && (state.error || state.failedStage)) {
      elErrorBox.classList.remove("hidden");
      elErrorTitle.textContent = state.failedStage ? "Stopped at: " + state.failedStage : "Run failed";
      elErrorMsg.textContent = state.error || "Unknown error";
    } else {
      elErrorBox.classList.add("hidden");
    }

    var steps = Array.isArray(state.steps) ? state.steps : [];
    if (steps.length > 0) {
      elStepsSection.classList.remove("hidden");
      var doneCount = steps.filter(function (s) { return s.status === "done"; }).length;
      elStepsHeading.textContent = "Steps (" + doneCount + "/" + steps.length + ")";
      if (status === "done") {
        elStepsToggle.classList.remove("hidden");
        elStepsToggle.textContent = stepsCollapsed ? "Show steps" : "Hide steps";
      } else {
        elStepsToggle.classList.add("hidden");
      }
      elStepsList.textContent = "";
      if (!stepsCollapsed || status !== "done") {
        steps.forEach(function (step) {
          var row = document.createElement("div");
          row.className = "step " + (step.status || "pending");
          var left = document.createElement("div");
          left.className = "step-left";
          var icon = document.createElement("span");
          icon.className = "step-icon " + (step.status || "pending");
          icon.textContent = step.status === "done" ? "✓" : step.status === "failed" ? "✗" : step.status === "running" ? "●" : "○";
          var label = document.createElement("span");
          label.className = "step-label";
          label.textContent = step.label || step.id;
          left.appendChild(icon);
          left.appendChild(label);
          row.appendChild(left);
          if (typeof step.durationMs === "number") {
            var dur = document.createElement("span");
            dur.className = "step-dur";
            dur.textContent = formatDuration(step.durationMs);
            row.appendChild(dur);
          }
          elStepsList.appendChild(row);
        });
      }
    } else {
      elStepsSection.classList.add("hidden");
    }

    var captures = Array.isArray(state.captures) ? state.captures : [];
    if (captures.length > 0) {
      elCapturesSection.classList.remove("hidden");
      elCapturesHeading.textContent = status === "failed" ? "Last capture & evidence (" + captures.length + ")" : "Evidence (" + captures.length + ")";
      elGallery.textContent = "";
      captures.forEach(function (cap, i) {
        var src = safeImageSrc(cap);
        if (!src) return;
        var item = document.createElement("div");
        item.className = "thumb" + (status === "failed" && i === captures.length - 1 ? " highlight" : "");
        var img = document.createElement("img");
        img.src = src;
        img.alt = cap.caption || cap.name || "capture";
        var capEl = document.createElement("div");
        capEl.className = "thumb-cap";
        capEl.textContent = cap.caption || cap.name || "capture";
        item.appendChild(img);
        item.appendChild(capEl);
        item.addEventListener("click", function () {
          elLightboxImg.src = src;
          elLightboxImg.alt = cap.caption || cap.name || "";
          elLightboxCap.textContent = cap.caption ? cap.name + " — " + cap.caption : (cap.name || "");
          elLightbox.classList.add("open");
        });
        elGallery.appendChild(item);
      });
    } else {
      elCapturesSection.classList.add("hidden");
    }

    var links = Array.isArray(state.links) ? state.links : [];
    if (links.length > 0) {
      elLinks.classList.remove("hidden");
      elLinks.textContent = "";
      links.forEach(function (link) {
        if (!link || typeof link.url !== "string") return;
        if (link.url.indexOf("https://") !== 0 && link.url.indexOf("http://") !== 0) return;
        var a = document.createElement("a");
        a.className = "link-btn";
        a.href = link.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = link.label || link.url;
        elLinks.appendChild(a);
      });
    } else {
      elLinks.classList.add("hidden");
    }
  }

  function applyState(next) {
    if (!next || typeof next !== "object") return;
    var wasRunning = state.status === "running";
    state = Object.assign({}, state, next);
    if (wasRunning && state.status === "done") {
      stepsCollapsed = true;
    }
    if (state.status !== "running") {
      stopPolling();
    } else {
      ensureTimers();
    }
    render();
  }

  function postRpc(msg) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(msg, "*");
    }
  }

  function callTool(name, args) {
    var id = rpcId++;
    return new Promise(function (resolve) {
      pendingRpc[id] = resolve;
      postRpc({ jsonrpc: "2.0", id: id, method: "tools/call", params: { name: name, arguments: args || {} } });
      setTimeout(function () {
        if (pendingRpc[id]) {
          delete pendingRpc[id];
          resolve(null);
        }
      }, 4000);
    });
  }

  function pollOnce() {
    if (state.status !== "running") return;
    var query = {};
    if (state.runId) query.runId = state.runId;
    else if (state.jobId) query.jobId = state.jobId;
    else if (state.tool) query.tool = state.tool;
    callTool("agenthaul_progress_state", query).then(function (res) {
      if (!res) return;
      var card = res._meta && res._meta.progressCard;
      if (!card && res.content && res.content[0] && res.content[0].type === "text") {
        try {
          var parsed = JSON.parse(res.content[0].text);
          if (parsed && parsed.state) card = parsed.state;
        } catch (_) {}
      }
      if (card) applyState(card);
    });
  }

  function ensureTimers() {
    if (!tickTimer) {
      tickTimer = setInterval(function () {
        if (state.status === "running") render();
      }, 1000);
    }
    if (!pollTimer) {
      pollTimer = setInterval(pollOnce, 1500);
    }
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  window.addEventListener("message", function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      var cb = pendingRpc[msg.id];
      if (cb) {
        delete pendingRpc[msg.id];
        cb(msg.result || null);
      }
      return;
    }

    if (msg.method === "ui/initialize") {
      if (msg.id !== undefined) {
        postRpc({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2026-01-26", capabilities: {} } });
      }
      postRpc({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      return;
    }

    if (msg.method === "ui/notifications/tool-input" && msg.params) {
      var tool = msg.params.name || msg.params.tool || state.tool;
      var args = msg.params.arguments || {};
      applyState({
        tool: tool,
        title: tool ? tool.replace(/^agenthaul_/, "").replace(/_/g, " ") : "Agenthaul",
        jobId: typeof args.id === "string" && tool === "agenthaul_job" ? args.id : state.jobId,
        status: "running",
        startedAt: Date.now()
      });
      pollOnce();
      return;
    }

    if (msg.method === "notifications/progress" && msg.params && typeof msg.params.message === "string") {
      state.stage = msg.params.message;
      render();
      return;
    }

    if (msg.method === "ui/notifications/tool-result" && msg.params) {
      var result = msg.params.result || msg.params;
      if (result && result._meta && result._meta.progressCard) {
        applyState(result._meta.progressCard);
        return;
      }
      if (result && Array.isArray(result.content)) {
        var textItem = result.content.find(function (c) { return c && c.type === "text"; });
        if (textItem) {
          try {
            var parsed = JSON.parse(textItem.text);
            if (parsed && parsed.jobId && parsed.status === "running") {
              applyState({ jobId: parsed.jobId, status: "running", stage: parsed.stage || "Running in background..." });
              pollOnce();
              return;
            }
            applyState({
              status: result.isError || parsed.ok === false ? "failed" : "done",
              error: typeof parsed.error === "string" ? parsed.error : undefined
            });
          } catch (_) {
            applyState({ status: result.isError ? "failed" : "done", error: result.isError ? textItem.text : undefined });
          }
        }
      }
    }
  });

  // Allow deterministic rendering in tests and previews.
  window.__AGENTHAUL_SET_STATE__ = applyState;

  postRpc({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
  render();
})();
</script>
</body>
</html>`;
}
