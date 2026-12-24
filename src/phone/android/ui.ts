/** One on-screen element with a label and its tap point. */
export interface UiNode {
  x: number;
  y: number;
  label: string;
}

const entities: [RegExp, string | ((...m: string[]) => string)][] = [
  [/&#x([0-9a-f]+);/gi, (m, h) => (h ? String.fromCodePoint(parseInt(h, 16)) : m)],
  [/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))],
  [/&quot;/g, '"'],
  [/&apos;/g, "'"],
  [/&lt;/g, "<"],
  [/&gt;/g, ">"],
  [/&amp;/g, "&"],
];

/** Decode XML entities (emoji, &amp;) and collapse whitespace, including non-breaking spaces. */
export function decode(text: string): string {
  let out = text;
  for (const [re, by] of entities) out = out.replace(re, by as never);
  return out.replace(/[\s ]+/g, " ").trim();
}

/**
 * Every node of a `uiautomator dump` with text or a content description, at the centre of its
 * bounds. A password field's text is never shown: it reads `[password]` when it holds anything.
 */
export function parseUiDump(xml: string): UiNode[] {
  const nodes: UiNode[] = [];
  for (const m of xml.matchAll(/<node [^>]*>/g)) {
    const attr = (k: string) => m[0].match(new RegExp(` ${k}="([^"]*)"`))?.[1] ?? "";
    const text = attr("password") === "true" ? (attr("text") ? "[password]" : "") : attr("text");
    const label = decode(text || attr("content-desc"));
    const b = attr("bounds").match(/\d+/g)?.map(Number);
    if (!label || !b || b.length < 4) continue;
    const [x1, y1, x2, y2] = b;
    if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) continue;
    nodes.push({ x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), label });
  }
  return nodes;
}

export function formatNodes(nodes: readonly UiNode[]): string {
  return nodes.map((n) => `${n.x} ${n.y} ${n.label}`).join("\n");
}

/** The nth (1-based) node whose label is exactly `label`. */
export function findNode(nodes: readonly UiNode[], label: string, nth = 1): UiNode | undefined {
  return nodes.filter((n) => n.label === label)[nth - 1];
}

/** When an "isn't responding" or "keeps stopping" dialog shows, the button to press: Wait, else Close app. */
export function anrButton(nodes: readonly UiNode[]): UiNode | undefined {
  if (!nodes.some((n) => /isn['\u2019]t responding|keeps stopping/i.test(n.label))) return undefined;
  return nodes.find((n) => n.label === "Wait") ?? nodes.find((n) => n.label === "Close app");
}

/** `input text` cannot type "@": split on it, and press KEYCODE_AT between the parts. */
export function splitAt(text: string): string[] {
  return text.split("@");
}
