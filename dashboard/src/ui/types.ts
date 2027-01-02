export type { BudgetUnit, ProviderBudget as BudgetPlan, ProviderUsageSummary as ProviderUsage } from "../../../src/shared/usage.js";
export type {
  Run, SearchHit, ActiveSessionView, ProviderTierBreakdown, StatusSnapshot, UsageResponse,
} from "../../../src/shared/dashboard/views.js";

export type ViewTab = "logs" | "insights" | "usage" | "resources";
export type LayoutMode = "split" | "stacked" | "focus";
export type DensityMode = "comfortable" | "compact";
export type ThemeMode = "dark" | "light";
export type ToolCategory = "all" | "check" | "run" | "phone" | "ios" | "tool" | "ops";
export type TimePreset = "1h" | "24h" | "7d" | "14d" | "30d" | "all" | "custom";
export type SearchScope = "both" | "logs" | "meta";

export interface AnsiSegment {
  text: string;
  cls?: string;
}

export interface ParsedLogLine {
  index: number;
  raw: string;
  tsRaw: string;
  tsMs: number | null;
  stream: string;
  rawStep: string;
  step: string;
  body: string;
  plain: string;
  segments: AnsiSegment[];
  isErrorLike: boolean;
}
