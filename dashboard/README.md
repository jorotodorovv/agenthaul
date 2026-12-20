# @agenthaul/dashboard

Optional web UI and searchable run history for the Agenthaul HTTP server. Install both packages in the same location. For a global CLI, run these commands from a checkout you have reviewed and trusted with `agenthaul mcp trust`.

```sh
npm install -g agenthaul @agenthaul/dashboard
export AGENTHAUL_MCP_TOKEN="$(openssl rand -hex 32)"
agenthaul mcp serve --dashboard
```

Open [the dashboard](http://127.0.0.1:3100/) and enter the bearer token. Keep it private. It grants access to every configured project and dashboard action.

The dashboard adds charts, live output, log search and controls for machines, jobs and phones. It stores run history in the shared SQLite database at `~/.agenthaul/agenthaul.db`. Use `--retention-days` to change the 30-day default. Run the server without `--dashboard` to stop recording and serving runs. Existing records stay on disk.

See the [HTTP server guide](https://github.com/jorotodorovv/agenthaul/blob/main/docs/mcp.mdx#shared-http-server) for multi-project routing and service setup.
