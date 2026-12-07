import { z } from "zod";

/** Parse a JSON string and validate it against a Zod schema. */
export function parseJson<T>(raw: string, schema: z.ZodType<T>, label = "JSON"): T {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const result = schema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new Error(`Invalid ${label}: ${path}${issue?.message ?? "validation failed"}`);
  }
  return result.data;
}

/** Parse a JSON string against a Zod schema, returning undefined on malformed JSON or schema mismatch. */
export function tryParseJson<T>(raw: string, schema: z.ZodType<T>): T | undefined {
  try {
    const result = schema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** Format an unknown thrown value into a concise message. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
