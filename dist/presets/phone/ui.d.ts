/** One on-screen element with a label and its tap point. */
export interface UiNode {
    x: number;
    y: number;
    label: string;
}
/** Decode XML entities (emoji, &amp;) and collapse whitespace, including non-breaking spaces. */
export declare function decode(text: string): string;
/**
 * Every node of a `uiautomator dump` with text or a content description, at the centre of its
 * bounds. A password field's text is never shown: it reads `[password]` when it holds anything.
 */
export declare function parseUiDump(xml: string): UiNode[];
export declare function formatNodes(nodes: readonly UiNode[]): string;
/** The nth (1-based) node whose label is exactly `label`. */
export declare function findNode(nodes: readonly UiNode[], label: string, nth?: number): UiNode | undefined;
/** When an "isn't responding" dialog shows, the button to press: Wait, else Close app. */
export declare function anrButton(nodes: readonly UiNode[]): UiNode | undefined;
/** `input text` cannot type "@": split on it, and press KEYCODE_AT between the parts. */
export declare function splitAt(text: string): string[];
