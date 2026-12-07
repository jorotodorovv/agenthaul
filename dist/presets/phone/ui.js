const entities = [
    [/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))],
    [/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))],
    [/&quot;/g, '"'],
    [/&apos;/g, "'"],
    [/&lt;/g, "<"],
    [/&gt;/g, ">"],
    [/&amp;/g, "&"],
];
/** Decode XML entities (emoji, &amp;) and collapse whitespace, including non-breaking spaces. */
export function decode(text) {
    let out = text;
    for (const [re, by] of entities)
        out = out.replace(re, by);
    return out.replace(/[\s ]+/g, " ").trim();
}
/**
 * Every node of a `uiautomator dump` with text or a content description, at the centre of its
 * bounds. A password field's text is never shown: it reads `[password]` when it holds anything.
 */
export function parseUiDump(xml) {
    const nodes = [];
    for (const m of xml.matchAll(/<node [^>]*>/g)) {
        const attr = (k) => m[0].match(new RegExp(` ${k}="([^"]*)"`))?.[1] ?? "";
        const text = attr("password") === "true" ? (attr("text") ? "[password]" : "") : attr("text");
        const label = decode(text || attr("content-desc"));
        const b = attr("bounds").match(/\d+/g)?.map(Number);
        if (!label || !b || b.length < 4)
            continue;
        nodes.push({ x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2), label });
    }
    return nodes;
}
export function formatNodes(nodes) {
    return nodes.map((n) => `${n.x} ${n.y} ${n.label}`).join("\n");
}
/** The nth (1-based) node whose label is exactly `label`. */
export function findNode(nodes, label, nth = 1) {
    return nodes.filter((n) => n.label === label)[nth - 1];
}
/** When an "isn't responding" dialog shows, the button to press: Wait, else Close app. */
export function anrButton(nodes) {
    if (!nodes.some((n) => n.label.includes("isn't responding")))
        return undefined;
    return nodes.find((n) => n.label === "Wait") ?? nodes.find((n) => n.label === "Close app");
}
/** `input text` cannot type "@": split on it, and press KEYCODE_AT between the parts. */
export function splitAt(text) {
    return text.split("@");
}
//# sourceMappingURL=ui.js.map