import { readFileSync } from "node:fs";

let cachedHtml: string | undefined;

/**
 * Assemble the self-contained MCP Apps progress card (`ui://agenthaul/progress-card`)
 * from separate `assets/mcp-progress-card/{card.html,card.css,card.js}` source files.
 */
export function renderProgressCardHtml(): string {
  if (cachedHtml !== undefined) return cachedHtml;
  const html = readFileSync(new URL("../../assets/mcp-progress-card/card.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../../assets/mcp-progress-card/card.css", import.meta.url), "utf8");
  const js = readFileSync(new URL("../../assets/mcp-progress-card/card.js", import.meta.url), "utf8");
  cachedHtml = html
    .replace("/*__STYLE__*/", () => css)
    .replace("/*__SCRIPT__*/", () => js);
  return cachedHtml;
}
