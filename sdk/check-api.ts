// Release Please groups commits by path. Track the built SDK under sdk/ even
// when a public type changes in a shared module elsewhere in the repository.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const dist = join(import.meta.dirname, "dist");
const entry = join(dist, "sdk.d.ts");
const program = ts.createProgram([entry], { module: ts.ModuleKind.NodeNext, types: [], noLib: true });
const checker = program.getTypeChecker();
const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
const seen = new Set<ts.Node>();
const signatures = new Map<string, string[]>();

// Follow symbols through aliases and re-exports. Hash only referenced declarations
// so unrelated runtime exports in the same file don't trigger an SDK release.
function visit(node: ts.Node): void {
  if (ts.isIdentifier(node)) {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    for (const decl of symbol?.declarations ?? []) {
      const file = decl.getSourceFile();
      const statement = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
      if (statement.parent !== file || seen.has(statement) || file === source) continue;
      const path = relative(dist, file.fileName).split(sep).join("/");
      if (path.startsWith("../")) continue;
      seen.add(statement);
      const lines = signatures.get(path) ?? [];
      lines.push(printer.printNode(ts.EmitHint.Unspecified, statement, file));
      signatures.set(path, lines);
      visit(statement);
    }
  }
  ts.forEachChild(node, visit);
}

const source = program.getSourceFile(entry);
if (!source) throw new Error("Run bun run build:sdk first.");
signatures.set("sdk.d.ts", [printer.printFile(source)]);
visit(source);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const api: Record<string, string> = { "sdk.js": digest(readFileSync(join(dist, "sdk.js"), "utf8")) };
for (const [path, lines] of signatures) api[path] = digest(lines.sort().join("\n"));
const snapshot = join(import.meta.dirname, "api.json");
if (process.argv.includes("--write")) {
  writeFileSync(snapshot, JSON.stringify(api, Object.keys(api).sort(), 2) + "\n");
} else {
  const previous: Record<string, string> = JSON.parse(readFileSync(snapshot, "utf8"));
  const changed = Object.keys({ ...previous, ...api }).filter(path => api[path] !== previous[path]);
  if (changed.length) {
    throw new Error(`SDK changed in ${changed.join(", ")}. Review the API, run bun run update:sdk and commit sdk/api.json with the feat or fix.`);
  }
}
