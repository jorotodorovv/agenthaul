import { useEffect, useMemo, useState } from "preact/hooks";
import {
  computeMonthPacing,
  formatMinutes,
  formatMonthLabel,
  formatUnitLimit,
  formatUnitValue,
  sum,
} from "./format.js";
import type {
  ActiveSessionView,
  BudgetPlan,
  ProviderTierBreakdown,
  ProviderUsage,
  StatusSnapshot,
  UsageResponse,
} from "./types.js";

function groupPurposes(byPurpose: ProviderUsage["byPurpose"]) {
  const grouped = new Map<string, { sessions: number; machineMinutes: number }>();
  for (const [rawName, info] of Object.entries(byPurpose)) {
    const name = rawName.startsWith("phone-diag") ? "phone-diag" : rawName;
    const prev = grouped.get(name) ?? { sessions: 0, machineMinutes: 0 };
    prev.sessions += info.sessions;
    prev.machineMinutes += info.machineMinutes;
    grouped.set(name, prev);
  }
  return [...grouped.entries()].sort((a, b) => b[1].machineMinutes - a[1].machineMinutes);
}

function ProviderQuotaCard({
  name,
  usage,
  plan,
  breakdown,
  activeForProvider,
  isCustomPolicy,
  month,
  nowMs,
  onJumpToProviderRuns,
}: {
  name: string;
  usage: ProviderUsage | undefined;
  plan: BudgetPlan | undefined;
  breakdown: ProviderTierBreakdown | undefined;
  activeForProvider: ActiveSessionView[];
  isCustomPolicy: boolean;
  month: string;
  nowMs: number;
  onJumpToProviderRuns: (provider: string) => void;
}) {
  const [showBudgetSnippet, setShowBudgetSnippet] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const budget = usage?.budget;
  const limit = budget?.limit ?? plan?.limit;
  const unit = budget?.unit ?? plan?.unit;
  const warnAt = budget?.warnAt ?? plan?.warnAt ?? 0.8;
  const label = budget?.label ?? plan?.label ?? "Standard";
  const note = usage?.note ?? budget?.note ?? plan?.note;
  const vcpus = breakdown?.vcpus ?? plan?.vcpus;

  const used = budget?.used ?? 0;
  const remaining = budget?.remaining ?? (limit !== undefined ? Math.max(0, limit - used) : undefined);
  const pct = limit && limit > 0 ? (used / limit) * 100 : 0;
  const status = usage?.status ?? (limit ? "ok" : "unmetered");
  const isMetered = Boolean(limit && limit > 0 && unit && month !== "all");

  const completedUnits = breakdown?.completedUnits ?? (isMetered ? used : usage?.machineMinutes ?? 0);
  const reapedUnits = breakdown?.reapedUnits ?? 0;
  const activeUnits = breakdown?.activeUnits ?? 0;

  const compPct = isMetered && limit ? Math.min(100, (completedUnits / limit) * 100) : 0;
  const reapedPct = isMetered && limit ? Math.min(Math.max(0, 100 - compPct), (reapedUnits / limit) * 100) : 0;
  const activePct = isMetered && limit ? Math.min(Math.max(0, 100 - compPct - reapedPct), (activeUnits / limit) * 100) : 0;

  const pacing = useMemo(
    () => (isMetered ? computeMonthPacing(used, limit, month, nowMs) : computeMonthPacing(usage?.machineMinutes ?? 0, undefined, month, nowMs)),
    [isMetered, used, limit, month, nowMs, usage?.machineMinutes],
  );

  const purposes = useMemo(() => (usage ? groupPurposes(usage.byPurpose) : []), [usage]);
  const expiredActive = activeForProvider.filter((a) => a.expired);

  const wallClockInfo = useMemo(() => {
    if (!isMetered || unit !== "vcpuHours" || !vcpus || !limit) return null;
    const usedMin = (used / vcpus) * 60;
    const limitMin = (limit / vcpus) * 60;
    const remMin = Math.max(0, limitMin - usedMin);
    return {
      used: formatMinutes(usedMin),
      limit: formatMinutes(limitMin),
      remaining: formatMinutes(remMin),
      vcpus,
    };
  }, [isMetered, unit, vcpus, limit, used]);

  const budgetSnippet = JSON.stringify(
    {
      [name]: {
        label: label || "Custom tier",
        unit: unit ?? "machineMinutes",
        limit: limit ?? 600,
        ...(vcpus ? { vcpus } : {}),
        ...(plan?.usdPerHour ? { usdPerHour: plan.usdPerHour } : {}),
        warnAt,
      },
    },
    null,
    2,
  );

  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(budgetSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 1500);
    } catch {
      /* ignore */
    }
  };

  return (
    <article class={`quota-card quota-status-${status}`}>
      <div class="quota-card-head">
        <div class="quota-title-group">
          <h3 class="provider-name">{name}</h3>
          <span class="tag">{label}</span>
          {isCustomPolicy && <span class="tag tag-accent">Custom policy</span>}
        </div>
        <div class="quota-head-right">
          {isMetered ? (
            <span class={`pill status-${status === "ok" ? "done" : status === "warning" ? "interrupted" : "failed"}`}>
              {status === "exceeded" ? "Exceeded" : status === "warning" ? "Near limit" : "Healthy"} · {pct.toFixed(pct >= 10 ? 0 : 1)}%
            </span>
          ) : (
            <span class="pill status-cancelled">
              {month === "all" ? "All time" : "Unmetered"}
            </span>
          )}
        </div>
      </div>

      {isMetered && limit && unit ? (
        <div class="quota-meter-block">
          <div class="quota-numbers">
            <div class="quota-primary">
              <strong>{formatUnitValue(used, unit)}</strong>
              <span class="muted"> / {formatUnitLimit(limit, unit)}</span>
            </div>
            <div class="quota-remaining">
              {remaining !== undefined && remaining > 0 ? (
                <span>
                  <strong>{formatUnitValue(remaining, unit)}</strong> left
                </span>
              ) : (
                <span class="bad-text">
                  <strong>{formatUnitValue(Math.max(0, used - limit), unit)}</strong> over limit
                </span>
              )}
            </div>
          </div>

          {wallClockInfo && (
            <div class="quota-wallclock">
              Equivalent to <strong>{wallClockInfo.used}</strong> / {wallClockInfo.limit} wall-clock at {wallClockInfo.vcpus} vCPU ({wallClockInfo.remaining} left)
            </div>
          )}

          <div
            class="quota-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={limit}
            aria-valuenow={used}
            aria-label={`${name} monthly quota`}
          >
            <div class={`quota-seg seg-completed status-fill-${status}`} style={{ width: `${compPct}%` }} title={`Completed: ${formatUnitValue(completedUnits, unit)}`} />
            {reapedPct > 0 && (
              <div class="quota-seg seg-reaped" style={{ width: `${reapedPct}%` }} title={`Reaped waste: ${formatUnitValue(reapedUnits, unit)}`} />
            )}
            {activePct > 0 && (
              <div class="quota-seg seg-active" style={{ width: `${activePct}%` }} title={`Active in-flight: ${formatUnitValue(activeUnits, unit)}`} />
            )}
            <div
              class="quota-warn-tick"
              style={{ left: `${Math.min(99, Math.max(1, warnAt * 100))}%` }}
              title={`Warning threshold: ${Math.round(warnAt * 100)}%`}
            />
          </div>

          <div class="quota-bar-legend">
            <span>
              <i class={`dot status-dot-${status}`} /> Completed ({formatUnitValue(completedUnits, unit)})
            </span>
            {reapedUnits > 0 && (
              <span>
                <i class="dot dot-reaped" /> Reaped ({formatUnitValue(reapedUnits, unit)})
              </span>
            )}
            {activeUnits > 0 && (
              <span>
                <i class="dot dot-active" /> Active ({formatUnitValue(activeUnits, unit)})
              </span>
            )}
            <span class="muted push-right">Warn at {Math.round(warnAt * 100)}%</span>
          </div>

          {pacing && (
            <div class="quota-pacing">
              {pacing.reliable && pacing.projected !== null ? (
                <>
                  <span>
                    Avg <strong>{formatUnitValue(pacing.dailyRate, unit)}/day</strong> · Month-end pace:{" "}
                    <strong class={pacing.projected >= limit ? "bad-text" : pacing.projected / limit >= warnAt ? "warn-text" : ""}>
                      {formatUnitValue(pacing.projected, unit)}
                    </strong>{" "}
                    ({pacing.projectedPercent?.toFixed(0)}%)
                  </span>
                  {pacing.daysUntilLimit !== null && (
                    <span class="bad-text">Hits limit in ~{pacing.daysUntilLimit.toFixed(1)}d</span>
                  )}
                </>
              ) : (
                <span class="muted">
                  Day {Math.ceil(pacing.elapsedDays)} of {pacing.totalDays} · Need 24h of month data for reliable projection
                </span>
              )}
            </div>
          )}
        </div>
      ) : (
        <div class="quota-unmetered-stats">
          <div class="stat-pill-grid">
            <div class="stat-mini">
              <span class="muted">Active time</span>
              <strong>{formatMinutes(usage?.machineMinutes ?? 0)}</strong>
            </div>
            <div class="stat-mini">
              <span class="muted">Sessions</span>
              <strong>{usage?.sessions ?? 0}</strong>
            </div>
            {usage?.vcpuHours !== undefined && (
              <div class="stat-mini">
                <span class="muted">Est. compute</span>
                <strong>{formatUnitValue(usage.vcpuHours, "vcpuHours")}</strong>
              </div>
            )}
            {usage?.estimatedUsd !== undefined && (
              <div class="stat-mini">
                <span class="muted">Est. cost</span>
                <strong>{formatUnitValue(usage.estimatedUsd, "usd")}</strong>
              </div>
            )}
            {pacing && pacing.reliable && (
              <div class="stat-mini">
                <span class="muted">Daily avg</span>
                <strong>{formatMinutes(pacing.dailyRate)}/day</strong>
              </div>
            )}
          </div>
        </div>
      )}

      {breakdown && breakdown.reapedSessions > 0 && (
        <div class="callout callout-warn">
          <strong>{breakdown.reapedSessions} reaped {breakdown.reapedSessions === 1 ? "session" : "sessions"}</strong>{" "}
          used {formatMinutes(breakdown.reapedMinutes)}
          {isMetered && unit && breakdown.reapedUnits > 0
            ? ` (${formatUnitValue(breakdown.reapedUnits, unit)} · ${((100 * breakdown.reapedUnits) / Math.max(0.0001, used)).toFixed(0)}% of total)`
            : ""}
          . Destroy ephemeral VMs promptly or tune lifetimeMinutes to recover quota.
        </div>
      )}

      {activeForProvider.length > 0 && (
        <div class={`callout ${expiredActive.length ? "callout-warn" : "callout-info"}`}>
          <strong>
            {activeForProvider.length} active {activeForProvider.length === 1 ? "session" : "sessions"}
          </strong>{" "}
          contributing ~{formatMinutes(breakdown?.activeMinutes ?? 0)} live estimate
          {expiredActive.length > 0 && (
            <> · <strong>{expiredActive.length} past expiry</strong> (check Resources to reap)</>
          )}
        </div>
      )}

      {purposes.length > 0 && (
        <div class="purpose-row">
          {purposes.map(([purp, info]) => (
            <span key={purp} class="purpose-pill">
              <strong>{purp}</strong> · {info.sessions}× · {formatMinutes(info.machineMinutes)}
            </span>
          ))}
        </div>
      )}

      <div class="quota-card-foot">
        <span class="muted">{note || "No tier limits documented"}</span>
        <div class="quota-foot-actions">
          <button type="button" class="mini-btn" onClick={() => onJumpToProviderRuns(name)}>
            View runs
          </button>
          <button
            type="button"
            class={`mini-btn ${showBudgetSnippet ? "active-chip" : ""}`}
            onClick={() => setShowBudgetSnippet((v) => !v)}
          >
            --budgets
          </button>
        </div>
      </div>

      {showBudgetSnippet && (
        <div class="snippet-box">
          <div class="snippet-head">
            <span class="muted">Override via <code>agenthaul mcp serve --budgets budgets.json</code></span>
            <button type="button" class="mini-btn" onClick={copySnippet}>
              {copiedSnippet ? "Copied ✓" : "Copy JSON"}
            </button>
          </div>
          <pre class="snippet-pre">{budgetSnippet}</pre>
        </div>
      )}
    </article>
  );
}

export function UsageView({
  data,
  nowMs,
  fetchUsageMonth,
  onJumpToProviderRuns,
}: {
  data: StatusSnapshot;
  nowMs: number;
  fetchUsageMonth: (month: string) => Promise<UsageResponse>;
  onJumpToProviderRuns: (provider: string) => void;
}) {
  const currentMonth = data.usage.month;
  const [selectedMonth, setSelectedMonth] = useState<string>(currentMonth);
  const [fetched, setFetched] = useState<UsageResponse | null>(null);
  const [loadingMonth, setLoadingMonth] = useState(false);
  const [monthError, setMonthError] = useState("");
  const [showUnused, setShowUnused] = useState(false);

  useEffect(() => {
    if (selectedMonth === currentMonth) {
      setFetched(null);
      setMonthError("");
      return;
    }
    let cancelled = false;
    setLoadingMonth(true);
    setMonthError("");
    fetchUsageMonth(selectedMonth)
      .then((res) => {
        if (!cancelled) setFetched(res);
      })
      .catch((err) => {
        if (!cancelled) setMonthError((err as Error).message);
      })
      .finally(() => {
        if (!cancelled) setLoadingMonth(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedMonth, currentMonth, fetchUsageMonth]);

  const activeData = useMemo(() => {
    if (fetched && selectedMonth !== currentMonth) {
      return {
        month: fetched.month,
        usage: fetched.usage,
        breakdown: fetched.usageBreakdown,
        activeSessions: fetched.activeSessions,
        plans: fetched.plans,
        policyBudgets: new Set(fetched.policyBudgets),
      };
    }
    return {
      month: data.usage.month,
      usage: data.usage,
      breakdown: data.usageBreakdown ?? {},
      activeSessions: data.activeSessions ?? [],
      plans: data.plans,
      policyBudgets: new Set(data.policyBudgets ?? []),
    };
  }, [fetched, selectedMonth, currentMonth, data]);

  const months = useMemo(() => {
    const list = data.availableMonths?.length ? data.availableMonths : [currentMonth];
    return [...new Set([currentMonth, ...list])];
  }, [data.availableMonths, currentMonth]);

  const activeProviders = useMemo(() => {
    const names = new Set<string>(activeData.usage.providers.map((p) => p.provider));
    for (const a of activeData.activeSessions) {
      if (activeData.month === "all" || a.startedAt.startsWith(activeData.month)) names.add(a.provider);
    }
    return [...names].sort((a, b) => {
      const ua = activeData.usage.providers.find((p) => p.provider === a);
      const ub = activeData.usage.providers.find((p) => p.provider === b);
      const rank = (s?: string) => (s === "exceeded" ? 0 : s === "warning" ? 1 : s === "ok" ? 2 : 3);
      const diff = rank(ua?.status) - rank(ub?.status);
      if (diff !== 0) return diff;
      return (ub?.durationMs ?? 0) - (ua?.durationMs ?? 0);
    });
  }, [activeData]);

  const unusedProviders = useMemo(() => {
    const activeSet = new Set(activeProviders);
    return Object.keys(activeData.plans)
      .filter((name) => !activeSet.has(name))
      .sort();
  }, [activeData.plans, activeProviders]);

  const totalReapedMinutes = sum(Object.values(activeData.breakdown).map((b) => b.reapedMinutes));
  const totalReapedSessions = sum(Object.values(activeData.breakdown).map((b) => b.reapedSessions));
  const totalEstimatedUsd = sum(activeData.usage.providers.map((p) => p.estimatedUsd ?? 0));

  return (
    <div class="view-stack">
      <div class="view-head">
        <div>
          <h1>Tier Usage & Quotas</h1>
          <p class="muted">
            {formatMonthLabel(activeData.month)} · UTC ledger estimates (including live in-flight sessions)
          </p>
        </div>
        <div class="usage-controls">
          <select
            aria-label="Select usage month"
            value={selectedMonth}
            onChange={(e) => setSelectedMonth((e.target as HTMLSelectElement).value)}
          >
            {months.map((m) => (
              <option key={m} value={m}>
                {formatMonthLabel(m)}
                {m === currentMonth ? " (Current)" : ""}
              </option>
            ))}
            <option value="all">All recorded months</option>
          </select>
        </div>
      </div>

      {monthError && <div class="error-banner">{monthError}</div>}
      {loadingMonth && <div class="muted">Loading {selectedMonth} usage...</div>}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Total machine time</span>
            <span class="muted">{activeData.usage.totalSessions} sessions</span>
          </div>
          <div class="kpi-val">{formatMinutes(activeData.usage.totalMachineMinutes)}</div>
          <div class="kpi-sub">
            Across {activeProviders.length} active {activeProviders.length === 1 ? "provider" : "providers"}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Cloud phone time</span>
            <span class="muted">Android KVM</span>
          </div>
          <div class="kpi-val">{formatMinutes(activeData.usage.totalPhoneHours * 60)}</div>
          <div class="kpi-sub">{activeData.usage.totalPhoneHours.toFixed(2)} phone-hours</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Reaped / leaked time</span>
            <span class="muted">{totalReapedSessions} sessions</span>
          </div>
          <div class={`kpi-val ${totalReapedMinutes > 0 ? "warn-text" : ""}`}>
            {formatMinutes(totalReapedMinutes)}
          </div>
          <div class="kpi-sub">
            {totalReapedMinutes > 0
              ? `${((100 * totalReapedMinutes) / Math.max(1, activeData.usage.totalMachineMinutes)).toFixed(0)}% of all compute`
              : "No leaked VMs recorded"}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-top">
            <span class="kpi-label">Quota health</span>
            {totalEstimatedUsd > 0 && <span class="muted">~${totalEstimatedUsd.toFixed(2)} est.</span>}
          </div>
          <div class={`kpi-val ${activeData.usage.warnings.length ? "warn-text" : "good-text"}`}>
            {activeData.usage.warnings.length ? `${activeData.usage.warnings.length} alert` : "All healthy"}
          </div>
          <div class="kpi-sub">
            {activeData.activeSessions.length
              ? `${activeData.activeSessions.length} active session in flight`
              : "No active sessions in flight"}
          </div>
        </div>
      </div>

      {activeData.usage.warnings.length > 0 && (
        <div class="warning-list">
          {activeData.usage.warnings.map((w) => (
            <div key={w} class="callout callout-warn">
              {w}
            </div>
          ))}
        </div>
      )}

      {!activeProviders.length ? (
        <section class="panel">
          <div class="empty-state">
            <div class="empty-title">No provider usage recorded for {formatMonthLabel(activeData.month)}</div>
            <div class="empty-sub">Run a remote check, command, phone, or iOS job to start tracking usage.</div>
          </div>
        </section>
      ) : (
        <div class="quota-grid" id="usage">
          {activeProviders.map((name) => (
            <ProviderQuotaCard
              key={name}
              name={name}
              usage={activeData.usage.providers.find((p) => p.provider === name)}
              plan={activeData.plans[name]}
              breakdown={activeData.breakdown[name]}
              activeForProvider={activeData.activeSessions.filter((a) => a.provider === name)}
              isCustomPolicy={activeData.policyBudgets.has(name)}
              month={activeData.month}
              nowMs={nowMs}
              onJumpToProviderRuns={onJumpToProviderRuns}
            />
          ))}
        </div>
      )}

      {unusedProviders.length > 0 && (
        <section class="panel">
          <div class="panel-head compact">
            <div>
              <h2>Unused configured tiers ({unusedProviders.length})</h2>
              <p class="muted">Built-in or policy tiers with zero usage in {formatMonthLabel(activeData.month)}</p>
            </div>
            <button type="button" class="btn btn-sm" onClick={() => setShowUnused((v) => !v)}>
              {showUnused ? "Hide" : "Show tiers"}
            </button>
          </div>
          {showUnused && (
            <div class="table-wrap">
              <table class="runs-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Tier</th>
                    <th>Monthly allowance</th>
                    <th>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {unusedProviders.map((name) => {
                    const p = activeData.plans[name];
                    return (
                      <tr key={name}>
                        <td><strong class="provider-name">{name}</strong></td>
                        <td><span class="tag">{p?.label || "—"}</span></td>
                        <td class="mono">
                          {p?.limit && p.unit ? formatUnitLimit(p.limit, p.unit) : "Unmetered / slot-based"}
                        </td>
                        <td class="muted">{p?.note || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
