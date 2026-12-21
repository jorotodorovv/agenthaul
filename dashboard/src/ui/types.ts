interface Stage {
  at: number;
  name: string;
  durationMs?: number;
  status?: string;
}

interface CheckStep {
  name: string;
  ok: boolean;
  ms: number;
}

export interface Run {
  id: string;
  root: string;
  project: string;
  branch: string;
  sha: string;
  tool: string;
  pid: number;
  cancellable: boolean;
  started: number;
  ended?: number;
  status: string;
  provider?: string;
  machine?: string;
  owned?: boolean;
  stages: Stage[];
  details?: {
    association?: string;
    steps?: CheckStep[];
    url?: string;
    prCommentUrl?: string;
    published?: { url?: string }[];
    [key: string]: unknown;
  };
}

interface DailyRow {
  day: string;
  provider: string;
  purpose: string;
  count: number;
  machineMinutes?: number | null;
  phoneHours?: number | null;
  vcpuHours?: number | null;
}

interface Phone {
  id?: string;
  root: string;
}

interface Budget {
  label?: string;
  limit?: number;
  used?: number;
  remaining?: number;
  unit?: string;
  warnAt?: number;
  note?: string;
}

interface ProviderUsage {
  provider: string;
  machineMinutes: number;
  status?: string;
  budget?: Budget;
}

export interface StatusSnapshot {
  runs: Run[];
  phones: Phone[];
  maxPhones: number;
  projects: string[];
  usage: { providers: ProviderUsage[] };
  plans: Record<string, Budget>;
  daily: DailyRow[];
  sessions: { provider: string; startedAt: string; units: unknown }[];
}
