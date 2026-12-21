import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { trustedConfig } from "./workspace.js";
import type { ServeOptions } from "./http.js";

const label = "dev.agenthaul.mcp";
export const settings = join(homedir(), ".agenthaul", "service.json");

export function definition(platform: string, command: string[], cwd: string, path: string) {
  if ([...command, cwd, path].some((s) => /[\r\n\0]/.test(s))) throw new Error("Invalid service path.");
  if (platform === "darwin") {
    const xml = (s: string) =>
      "<string>" + s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</string>";
    return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key>${xml(label)}
<key>ProgramArguments</key><array>${command.map(xml).join("")}</array>
<key>WorkingDirectory</key>${xml(cwd)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${xml(path)}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>\n`;
  }
  const escape = (s: string) => s.replaceAll("%", "%%");
  return `[Unit]
Description=Agenthaul MCP
[Service]
WorkingDirectory=${escape(cwd)}
Environment=${JSON.stringify("PATH=" + escape(path))}
ExecStart=${command.map((s) => JSON.stringify(escape(s).replaceAll("$", "$$$$"))).join(" ")}
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
`;
}

export function service(action: string, options?: ServeOptions) {
  if (!["linux", "darwin"].includes(process.platform)) throw new Error("Requires systemd or launchd.");
  const mac = process.platform === "darwin";
  const domain = `gui/${process.getuid?.()}`;
  const name = mac ? domain + "/" + label : label + ".service";
  const file = mac
    ? join(homedir(), "Library/LaunchAgents", label + ".plist")
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd/user", name);
  function run(args: string[]) {
    const result = spawnSync(mac ? "launchctl" : "systemctl", mac ? args : ["--user", ...args], { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Service manager command failed.");
  }
  if (action === "status") return run(mac ? ["print", name] : ["status", "--no-pager", name]);
  if (action === "uninstall") {
    run(mac ? ["bootout", name] : ["disable", "--now", name]);
    rmSync(file, { force: true });
    rmSync(settings, { force: true });
    if (!mac) run(["daemon-reload"]);
    return;
  }
  if (!options?.port) throw new Error("Install requires a fixed port.");
  if (!options.global) {
    for (const project of options.projects.length ? options.projects : ["default=."]) {
      const match = project.match(/^[a-zA-Z0-9_-]+=(.+)$/);
      if (!match || !trustedConfig(match[1] ?? "")) throw new Error("Install requires trusted projects.");
    }
  } else if (options.projects.length) throw new Error("Choose either --global or --project.");
  const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../cli.ts" : "../cli.js", import.meta.url));
  const unit = definition(
    process.platform,
    [process.execPath, cli, "mcp", "serve", "--service"],
    options.global ? homedir() : process.cwd(),
    process.env.PATH ?? "/usr/bin:/bin",
  );
  for (const target of [file, settings]) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(settings, JSON.stringify(options), { mode: 0o600, flag: "wx" });
  let created = false;
  try {
    writeFileSync(file, unit, { mode: 0o600, flag: "wx" });
    created = true;
    if (mac) run(["bootstrap", domain, file]);
    else {
      run(["daemon-reload"]);
      run(["enable", "--now", name]);
    }
  } catch (error) {
    if (created) rmSync(file, { force: true });
    rmSync(settings, { force: true });
    throw error;
  }
}
