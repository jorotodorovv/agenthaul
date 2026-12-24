export interface PooledPhone {
  machineId: string;
  projectKey: string;
  scope: string;
  provider: string;
  avd: string;
  snapshotSlug: string;
  expoSdk: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
  idleTimeoutMs: number;
  maxReuses: number;
  reuseCount: number;
  managed: boolean;
  /** Unique ID for this specific pool registration (guards against machineId reuse across claims). */
  instanceId?: string;
  /** True once marked for retirement; excluded from reuse and kept discoverable until destruction is confirmed. */
  retiring?: boolean;
  /** Exclusive destruction claim token held while a cleanup operation is destroying this retired phone. */
  retiringOwnerId?: string;
  /** OS PID of the active destruction owner (reclaimed if that process dies before finishing). */
  retiringOwnerPid?: number;
  leaseId?: string;
  leasePid?: number;
  leaseAcquiredAt?: string;
}

export interface PoolCriteria {
  projectKey: string;
  scope: string;
  provider: string;
  avd: string;
  snapshotSlug: string;
  expoSdk: string;
}

export interface PoolStoreOptions {
  ledgerPath?: string;
  now?: () => number;
}
