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
      var meta = res["_meta"];
      var card = meta && meta.progressCard;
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
      var resultMeta = result && result["_meta"];
      if (resultMeta && resultMeta.progressCard) {
        applyState(resultMeta.progressCard);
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
  window["__AGENTHAUL_SET_STATE__"] = applyState;

  postRpc({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
  render();
})();
