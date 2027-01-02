import type { HostMode, HostRegistration } from "./types.js";

export const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{16,128}$/;
export const MIN_TOKEN_LENGTH = 32;

const ALLOWED_MODES = new Set<HostMode>(["laptop", "vm", "ci", "other"]);

export function configuredHosts(raw: unknown): HostRegistration[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: HostRegistration[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !HOST_ID_RE.test(entry.id) || seen.has(entry.id)) return [];
    if (entry.label !== undefined && (typeof entry.label !== "string" || entry.label.length > 128)) return [];
    if (entry.mode !== undefined && (typeof entry.mode !== "string" || !ALLOWED_MODES.has(entry.mode as HostMode))) {
      return [];
    }
    if (
      entry.workspaceName !== undefined &&
      (typeof entry.workspaceName !== "string" || !HOST_ID_RE.test(entry.workspaceName))
    ) {
      return [];
    }
    seen.add(entry.id);
    out.push({
      id: entry.id,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.mode !== undefined ? { mode: entry.mode as HostMode } : {}),
      ...(entry.workspaceName !== undefined ? { workspaceName: entry.workspaceName } : {}),
    });
  }
  return out;
}

function timingSafeEqualsString(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.length !== bb.length) return false;
  // Cloudflare Workers provides crypto.subtle.timingSafeEqual; provide constant-time fallback for Node/Bun tests.
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ab, bb);
  }
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export function authorizedHeader(authHeader: string | null, token: unknown): boolean {
  if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH || !authHeader) return false;
  return timingSafeEqualsString(authHeader, `Bearer ${token}`);
}

/**
 * Resolve a host's isolated ingest token from `HOST_TOKENS`.
 * Enforces:
 * - valid JSON object
 * - token >= 32 chars
 * - host token must never equal `OPERATOR_TOKEN`
 * - host token must be unique across all hosts (duplicate tokens invalidate both hosts)
 */
export function resolveHostToken(
  hostTokensRaw: string | undefined,
  operatorToken: string | undefined,
  hostId: string,
): string | undefined {
  if (!hostTokensRaw || !HOST_ID_RE.test(hostId)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(hostTokensRaw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const map = parsed as Record<string, unknown>;
  const candidate = map[hostId];
  if (typeof candidate !== "string" || candidate.length < MIN_TOKEN_LENGTH) return undefined;
  if (typeof operatorToken === "string" && operatorToken.length > 0 && timingSafeEqualsString(candidate, operatorToken)) {
    return undefined;
  }
  let matches = 0;
  for (const value of Object.values(map)) {
    if (typeof value === "string" && timingSafeEqualsString(value, candidate)) matches += 1;
  }
  return matches === 1 ? candidate : undefined;
}

/**
 * Defensive second-pass redaction applied on the control plane to ensure leaked credentials,
 * bearer tokens, URL userinfo, or common provider keys are never persisted or displayed.
 */
export function redactText(input: string): string {
  return input
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(
      /\b((?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|(?:sk|ak|as)-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g,
      "[redacted]",
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]");
}

export function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => redactUnknown(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      out[k] = /secret|password|token|key|credential|auth/i.test(k) ? "[redacted]" : redactUnknown(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function sanitizeId(value: string, fallback: string, maxLen = 128): string {
  const withoutCreds = value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+):[^/\s@]+@/g, "$1@");
  let cleaned = "";
  for (const ch of withoutCreds) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  const trimmed = cleaned.trim().slice(0, maxLen);
  return trimmed || fallback;
}
