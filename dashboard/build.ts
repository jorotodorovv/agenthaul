import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir);
const template = readFileSync(resolve(root, "dashboard.template.html"), "utf8");
const uplotCss = readFileSync(resolve(root, "../node_modules/uplot/dist/uPlot.min.css"), "utf8");

const result = await Bun.build({
  entrypoints: [resolve(root, "src/ui/main.tsx")],
  target: "browser",
  format: "esm",
  minify: true,
  jsx: {
    runtime: "automatic",
    importSource: "preact",
  },
});

if (!result.success) {
  for (const log of result.logs) process.stderr.write(`${String(log)}\n`);
  process.exit(1);
}

const appJs = await result.outputs[0].text();
const html = template
  .replace("/*__UPLOT_CSS__*/", () => uplotCss)
  .replace("/*__APP_JS__*/", () => appJs);

writeFileSync(resolve(root, "dashboard.html"), html, "utf8");
process.stderr.write(`Built dashboard.html (${(html.length / 1024).toFixed(1)} KB)\n`);
