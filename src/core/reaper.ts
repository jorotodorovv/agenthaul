import type { AgenthaulConfig } from "../config.js";
import { errorMessage } from "./json.js";
import { formatTable, log } from "./log.js";
import {
  AGENTHAUL_LABEL,
  CREATE_ID_LABEL,
  CREATE_SUFFIX_LABEL,
  CREATED_AT_LABEL,
  EXPIRES_AT_LABEL,
  LIFETIME_MINUTES_LABEL,
  isPersistent,
  type MachineSpec,
  type PersistentSpec,
} from "./machine.js";
import { normalizeMachineSpecs } from "./routing.js";
import type { ListedMachine, MachineState, Provider } from "./provider.js";
import {
  consumeActiveSession,
  inventoryAuthorityDigest,
  isLegacySyntheticNeedsReapMarker,
  legacySyntheticMarkerAuthorities,
  listActiveSessions,
  readUsageLedger,
  recordUsageSession,
  scopedLedgerPath,
  type ActiveSession,
} from "./usage.js";

export interface ReapOptions {
  /** List matching machines without deleting them. Default false. */
  dryRun?: boolean;
  /** Delete all non-persistent agenthaul-labelled machines, even before their lifetime expires. Default false. */
  all?: boolean;
  /** Reference time for age and expiry calculations. Default: now. */
  now?: Date;
  /** Optional usage ledger path override for recording reaped machine lifetimes. */
  ledgerPath?: string;
  /** Additional persistent specs protected from deletion without adding their providers to the sweep. */
  protect?: readonly PersistentSpec[];
  /** Additional providers to sweep alongside those referenced by `specs` (deduplicated). */
  extraProviders?: readonly Provider[];
  /** Explicit inventory authority override for active-session lookup. */
  authority?: string;
  /** Per-provider inventory authority map (used by daemon sweeps across multiple projects). */
  providerAuthorities?: ReadonlyMap<Provider, string>;
}

export interface ReapMachine {
  provider: string;
  id: string;
  name?: string;
  purpose: string;
  state: MachineState;
  labels: Record<string, string>;
  createdAt?: string;
  expiresAt?: string;
  ageMs?: number;
  expired: boolean;
  /** True when a prior `destroy()` failed and the session was marked for immediate reaping. */
  needsReap?: boolean;
  /** True when the machine matches a configured `persistent` spec; never deleted. */
  persistent: boolean;
  /** Whether this machine matches the reap criteria (not persistent, and expired, needsReap, or --all). */
  eligible: boolean;
}

export interface ReapError {
  provider: string;
  id?: string;
  message: string;
}

export interface ReapResult {
  /** Every agenthaul-labelled machine found across configured providers. */
  machines: ReapMachine[];
  /** Machines actually deleted (always empty when `dryRun` is true). */
  deleted: ReapMachine[];
  /** Local active session markers whose VM is confirmed absent from its provider listing. */
  staleSessions: ActiveSession[];
  /** Stale local session markers removed during this run (always empty when `dryRun` is true). */
  prunedSessions: ActiveSession[];
  /** Configured providers that do not implement `list()`. */
  unsupported: string[];
  /** Non-fatal listing or deletion failures encountered during the sweep. */
  errors: ReapError[];
  dryRun: boolean;
}

/** Collect configured check, run, and phone machine specs (including fallbacks) for provider sweeps. */
export function specsFromConfig(config: AgenthaulConfig): MachineSpec[] {
  const specs: MachineSpec[] = [];
  if (config.check?.machine) specs.push(...normalizeMachineSpecs(config.check.machine));
  if (config.run?.machine) specs.push(...normalizeMachineSpecs(config.run.machine));
  if (config.phone?.machine) specs.push(...normalizeMachineSpecs(config.phone.machine));
  return specs;
}

function parseIso(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Resolve creation time, expiry time, age and expiry status from provider fields and labels. */
export function resolveExpiry(
  machine: Pick<ListedMachine, "createdAt" | "expiresAt" | "labels">,
  nowMs: number = Date.now(),
): { createdAt?: string; expiresAt?: string; ageMs?: number; expired: boolean } {
  const createdMs = parseIso(machine.createdAt) ?? parseIso(machine.labels[CREATED_AT_LABEL]);
  const createdAt = createdMs !== undefined ? new Date(createdMs).toISOString() : undefined;

  let expiresMs = parseIso(machine.expiresAt) ?? parseIso(machine.labels[EXPIRES_AT_LABEL]);
  if (expiresMs === undefined && createdMs !== undefined) {
    const minutes = Number(machine.labels[LIFETIME_MINUTES_LABEL]);
    if (Number.isFinite(minutes) && minutes > 0) expiresMs = createdMs + Math.round(minutes * 60_000);
  }
  const expiresAt = expiresMs !== undefined ? new Date(expiresMs).toISOString() : undefined;
  const ageMs = createdMs !== undefined ? Math.max(0, nowMs - createdMs) : undefined;
  const expired = expiresMs !== undefined && expiresMs <= nowMs;
  return {
    ...(createdAt ? { createdAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(ageMs !== undefined ? { ageMs } : {}),
    expired,
  };
}

/**
 * Inspect providers referenced by `specs` for agenthaul-labelled machines and delete those that
 * outlived their lifetime (or all non-persistent ones with `all: true`). Configured persistent
 * machines are never deleted.
 */
export async function reapSpecs(specs: readonly MachineSpec[], options: ReapOptions = {}): Promise<ReapResult> {
  const dryRun = options.dryRun === true;
  const all = options.all === true;
  const nowMs = (options.now ?? new Date()).getTime();

  // Deduplicate provider instances while preserving config order.
  const providers: Provider[] = [];
  const seenProviders = new Set<Provider>();
  for (const spec of specs) {
    if (!seenProviders.has(spec.provider)) {
      seenProviders.add(spec.provider);
      providers.push(spec.provider);
    }
  }
  const seenNames = new Set(providers.map((p) => p.name));
  for (const extra of options.extraProviders ?? []) {
    if (seenProviders.has(extra) || seenNames.has(extra.name)) continue;
    seenProviders.add(extra);
    seenNames.add(extra.name);
    providers.push(extra);
  }

  const needsReapKeys = new Set(
    listActiveSessions(options.ledgerPath)
      .filter((session) => session.needsReap === true)
      .map((session) => `${session.provider}:${session.machineId}`),
  );

  // Track configured persistent machines by provider name (matching seenMachines deduplication),
  // while keeping alias lookup scoped to each spec's own provider instance.
  const persistentSpecs: PersistentSpec[] = [];
  const protectedIds = new Map<string, Set<string>>();
  const protectedNames = new Map<string, Set<string>>();
  const addTo = (map: Map<string, Set<string>>, key: string, value: string | undefined) => {
    if (!value) return;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(value);
  };
  for (const spec of [...specs, ...(options.protect ?? [])]) {
    if (!isPersistent(spec)) continue;
    persistentSpecs.push(spec);
    addTo(protectedIds, spec.provider.name, spec.persistent.id);
    if (spec.persistent.id) {
      addTo(protectedNames, spec.provider.name, spec.persistent.name);
    }
  }

  const unsupported: string[] = [];
  const errors: ReapError[] = [];
  const providerListings: { provider: Provider; listed: ListedMachine[] }[] = [];
  const listedByInstance = new Map<Provider, ListedMachine[]>();
  const listedByProviderName = new Map<string, ListedMachine[]>();
  const incompleteProviderNames = new Set<string>();

  for (const provider of providers) {
    if (!provider.list) {
      incompleteProviderNames.add(provider.name);
      if (!unsupported.includes(provider.name)) unsupported.push(provider.name);
      continue;
    }
    try {
      const listed = await provider.list();
      providerListings.push({ provider, listed });
      listedByInstance.set(provider, listed);
      const existing = listedByProviderName.get(provider.name) ?? [];
      existing.push(...listed);
      listedByProviderName.set(provider.name, existing);
    } catch (error) {
      incompleteProviderNames.add(provider.name);
      errors.push({ provider: provider.name, message: errorMessage(error) });
    }
  }

  // Best-effort resolve persistent name aliases (e.g. an SSH host without user/port) to canonical ids,
  // scoped to each spec's own provider instance so another pool with the same provider name cannot suppress lookup.
  // Resolved canonical ids are stored under provider.name to match seenMachines deduplication across overlapping inventories.
  for (const spec of persistentSpecs) {
    const { id, name } = spec.persistent;
    if (id || !name) continue;
    const isSweptInstance = seenProviders.has(spec.provider);
    const ownListed = isSweptInstance ? listedByInstance.get(spec.provider) : listedByProviderName.get(spec.provider.name);
    const directMatches = ownListed?.filter((m) => m.id === name || m.name === name) ?? [];
    if (directMatches.length > 0) {
      for (const match of directMatches) addTo(protectedIds, spec.provider.name, match.id);
      continue;
    }
    const anyListed = listedByProviderName.get(spec.provider.name);
    if (!anyListed?.length) {
      addTo(protectedNames, spec.provider.name, name);
      continue;
    }
    try {
      const info = await spec.provider.lookup({ name });
      addTo(protectedIds, spec.provider.name, info.id);
    } catch {
      // Unreachable or missing persistent machine; fall back to name protection across the provider scope.
      addTo(protectedNames, spec.provider.name, name);
    }
  }

  const machines: ReapMachine[] = [];
  const targets: { provider: Provider; machine: ReapMachine }[] = [];
  const seenMachines = new Set<string>();

  for (const { provider, listed } of providerListings) {
    const ids = protectedIds.get(provider.name);
    const names = protectedNames.get(provider.name);
    for (const m of listed) {
      const key = `${provider.name}:${m.id}`;
      if (seenMachines.has(key)) continue;
      const purpose = m.labels[AGENTHAUL_LABEL];
      if (!purpose) continue;
      seenMachines.add(key);

      const persistent = Boolean(
        ids?.has(m.id) || names?.has(m.id) || (m.name !== undefined && names?.has(m.name)),
      );
      const timing = resolveExpiry(m, nowMs);
      const needsReap = needsReapKeys.has(key);
      const eligible = !persistent && (all || timing.expired || needsReap);
      const entry: ReapMachine = {
        provider: provider.name,
        id: m.id,
        ...(m.name ? { name: m.name } : {}),
        purpose,
        state: m.state,
        labels: { ...m.labels },
        ...timing,
        ...(needsReap ? { needsReap: true } : {}),
        persistent,
        eligible,
      };
      machines.push(entry);
      if (eligible) targets.push({ provider, machine: entry });
    }
  }

  const deleted: ReapMachine[] = [];
  if (!dryRun) {
    const endedAt = new Date(nowMs);
    for (const { provider, machine } of targets) {
      log(`Reaping ${machine.provider} ${machine.id} (${machine.purpose})...`);
      try {
        await provider.destroy(machine.id);
        deleted.push(machine);
        const expectedSession = machine.labels[CREATE_ID_LABEL];
        const expectedSessionSuffix = expectedSession ? undefined : machine.labels[CREATE_SUFFIX_LABEL];
        const authority = options.providerAuthorities?.get(provider) ?? options.authority;
        const marker = consumeActiveSession(
          machine.provider,
          machine.id,
          options.ledgerPath,
          expectedSession,
          !process.env.AGENTHAUL_INVENTORY_ROOT,
          authority,
          expectedSessionSuffix,
        );
        let unmatchedReapScopes: string[] | undefined;
        if (!marker && !process.env.AGENTHAUL_INVENTORY_ROOT && options.providerAuthorities) {
          const legacyAuthorities = new Set(
            legacySyntheticMarkerAuthorities(machine.provider, machine.id, options.ledgerPath),
          );
          if (legacyAuthorities.size > 0) {
            const matchedDigests: string[] = [];
            for (const { provider: listedProvider, listed } of providerListings) {
              if (listedProvider.name !== machine.provider) continue;
              const listedAuthority = options.providerAuthorities.get(listedProvider);
              if (listedAuthority === undefined || !legacyAuthorities.has(listedAuthority)) continue;
              const sameMachine = listed.some((m) => {
                if (m.id !== machine.id) return false;
                if (expectedSession) return m.labels[CREATE_ID_LABEL] === expectedSession;
                if (expectedSessionSuffix) return m.labels[CREATE_SUFFIX_LABEL] === expectedSessionSuffix;
                return true;
              });
              if (sameMachine) matchedDigests.push(inventoryAuthorityDigest(listedAuthority));
            }
            if (matchedDigests.length > 0) unmatchedReapScopes = matchedDigests;
          }
        }
        const markerStartMs = marker ? Date.parse(marker.startedAt) : Number.NaN;
        const startedAt =
          marker && Number.isFinite(markerStartMs) && markerStartMs <= nowMs
            ? marker.startedAt
            : (machine.createdAt ?? endedAt);
        recordUsageSession({
          ...(marker ? { sessionId: marker.sessionId } : {}),
          provider: machine.provider,
          machineId: machine.id,
          purpose: marker?.purpose ?? machine.purpose,
          mode: "ephemeral",
          outcome: "reaped",
          startedAt,
          endedAt,
          ...(marker?.billingMultiplier !== undefined ? { billingMultiplier: marker.billingMultiplier } : {}),
          ...(marker?.preflightMinutes !== undefined ? { estimatedMinutes: marker.preflightMinutes } : {}),
          ...(marker?.preflightCostUsd !== undefined ? { estimatedCostUsd: marker.preflightCostUsd } : {}),
          ...(marker?.preflightUsdPerHour !== undefined ? { usdPerHour: marker.preflightUsdPerHour } : {}),
          ...(unmatchedReapScopes ? { unmatchedReapScopes } : {}),
          ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
        });
      } catch (error) {
        errors.push({
          provider: machine.provider,
          id: machine.id,
          message: errorMessage(error),
        });
      }
    }
  }

  // Only prune markers for providers where every configured instance was listed without errors.
  const liveIdsByProvider = new Map<string, Set<string>>();
  for (const [providerName, listed] of listedByProviderName) {
    if (incompleteProviderNames.has(providerName)) continue;
    liveIdsByProvider.set(providerName, new Set(listed.map((m) => m.id)));
  }

  const staleSessions = listActiveSessions(options.ledgerPath, true).filter((session) => {
    const liveIds = liveIdsByProvider.get(session.provider);
    return liveIds !== undefined && !liveIds.has(session.machineId);
  });

  const prunedSessions: ActiveSession[] = [];
  if (!dryRun && staleSessions.length > 0) {
    const existingRecords = readUsageLedger(options.ledgerPath).records;
    const terminalRecords = existingRecords.filter((r) => r.outcome === "destroyed" || r.outcome === "reaped");
    const terminalSessionIds = new Set(terminalRecords.map((r) => r.sessionId));
    const currentAuthorityDigest = inventoryAuthorityDigest(options.authority);
    for (const stale of staleSessions) {
      const consumed = consumeActiveSession(stale.provider, stale.machineId, options.ledgerPath, stale.sessionId);
      if (!consumed) continue;
      prunedSessions.push(consumed);
      const startMs = parseIso(consumed.startedAt);
      const legacyAlreadyRecorded =
        isLegacySyntheticNeedsReapMarker(consumed) &&
        terminalRecords.some((r) => {
          if (r.outcome !== "reaped") return false;
          if (r.provider !== consumed.provider || r.machineId !== consumed.machineId) return false;
          if (!r.unmatchedReapScopes?.includes(currentAuthorityDigest)) return false;
          const recordEndMs = parseIso(r.endedAt);
          return startMs === undefined || (recordEndMs !== undefined && recordEndMs >= startMs);
        });
      if (!terminalSessionIds.has(consumed.sessionId) && !legacyAlreadyRecorded) {
        const expiresMs =
          parseIso(consumed.expiresAt) ??
          (startMs !== undefined && consumed.lifetimeMinutes !== undefined && consumed.lifetimeMinutes > 0
            ? startMs + Math.round(consumed.lifetimeMinutes * 60_000)
            : undefined);
        const rawEndMs = expiresMs !== undefined ? Math.min(nowMs, expiresMs) : nowMs;
        const endMs = startMs !== undefined ? Math.max(startMs, rawEndMs) : rawEndMs;
        const recorded = recordUsageSession({
          sessionId: consumed.sessionId,
          provider: consumed.provider,
          machineId: consumed.machineId,
          purpose: consumed.purpose,
          mode: consumed.mode,
          outcome: "reaped",
          startedAt: consumed.startedAt,
          endedAt: new Date(endMs),
          ...(consumed.billingMultiplier !== undefined ? { billingMultiplier: consumed.billingMultiplier } : {}),
          ...(consumed.preflightMinutes !== undefined ? { estimatedMinutes: consumed.preflightMinutes } : {}),
          ...(consumed.preflightCostUsd !== undefined ? { estimatedCostUsd: consumed.preflightCostUsd } : {}),
          ...(consumed.preflightUsdPerHour !== undefined ? { usdPerHour: consumed.preflightUsdPerHour } : {}),
          ...(options.ledgerPath !== undefined ? { ledgerPath: options.ledgerPath } : {}),
        });
        terminalSessionIds.add(consumed.sessionId);
        if (recorded) terminalRecords.push(recorded);
      }
    }
  }

  return { machines, deleted, staleSessions, prunedSessions, unsupported, errors, dryRun };
}

/** Reap expired (or with `all: true`, all non-persistent) agenthaul machines across a config. */
export async function reap(config: AgenthaulConfig, options: ReapOptions = {}): Promise<ReapResult> {
  const ledgerPath = options.ledgerPath ?? scopedLedgerPath() ?? config.usage?.ledgerPath;
  const protect = [...(options.protect ?? []), ...(config.workspace ? [config.workspace.machine] : [])];
  return reapSpecs(specsFromConfig(config), {
    ...options,
    ...(protect.length ? { protect } : {}),
    ...(ledgerPath !== undefined ? { ledgerPath } : {}),
  });
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours}h${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h` : `${days}d`;
}

export function formatReapTable(machines: readonly ReapMachine[], options: { now?: Date; deleted?: boolean } = {}): string {
  if (!machines.length) return "";
  const nowMs = (options.now ?? new Date()).getTime();
  const rows: string[][] = [
    ["PROVIDER", "ID", "PURPOSE", "STATE", "AGE", "EXPIRY", "STATUS"],
    ...machines.map((m) => {
      const age = m.ageMs !== undefined ? formatDuration(m.ageMs) : "-";
      let expiry = "-";
      if (m.expiresAt) {
        const diff = Date.parse(m.expiresAt) - nowMs;
        if (Number.isFinite(diff)) expiry = diff <= 0 ? `-${formatDuration(-diff)}` : `+${formatDuration(diff)}`;
      }
      const status = options.deleted
        ? "deleted"
        : m.persistent
          ? "persistent"
          : m.needsReap
            ? "needs-reap"
            : m.expired
              ? "expired"
              : m.eligible
                ? "would-delete"
                : "active";
      return [m.provider, m.id, m.purpose, m.state, age, expiry, status];
    }),
  ];
  return formatTable(rows);
}

export interface PeriodicReapHandle {
  stop(): void;
}

/**
 * Run an asynchronous startup reap sweep immediately (without blocking startup) and repeat on
 * `intervalMs`. Overlap-guarded so slow sweeps never pile up; timers are unref'd so they never
 * keep the process alive.
 */
export function startPeriodicReap(sweep: () => Promise<ReapResult>, intervalMs: number): PeriodicReapHandle {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return { stop() {} };
  }
  let stopped = false;
  let inFlight = false;
  const runOnce = () => {
    if (stopped || inFlight) return;
    inFlight = true;
    void Promise.resolve()
      .then(() => sweep())
      .then(
        (result) => {
          if (result.deleted.length > 0) {
            log(`Auto-reaped ${result.deleted.length} machine(s).`);
          }
          for (const err of result.errors) {
            log(`Auto-reap error (${err.provider}${err.id ? ` ${err.id}` : ""}): ${err.message}`);
          }
        },
        (error: unknown) => {
          log(`Auto-reap sweep failed: ${errorMessage(error)}`);
        },
      )
      .finally(() => {
        inFlight = false;
      });
  };
  const startupTimer = setTimeout(runOnce, 0);
  startupTimer.unref();
  const timer = setInterval(runOnce, intervalMs);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearTimeout(startupTimer);
      clearInterval(timer);
    },
  };
}
