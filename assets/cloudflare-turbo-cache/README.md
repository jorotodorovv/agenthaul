# agenthaul Turborepo Remote Cache (Cloudflare Workers + R2)

A zero-dependency Turborepo Remote Cache (v8 API) running on Cloudflare Workers and Cloudflare R2.

Why Cloudflare Workers + R2:

- **$0 egress** for cache downloads across your laptop, remote agenthaul machines, and CI runners.
- **10 GB-month R2 free tier** + **100,000 Workers requests/day** free.
- **Streaming uploads & downloads** directly to/from R2 without buffering artifacts in Worker RAM (100 MiB payload guard).

## Deploy in 5 minutes

### 1. Install Wrangler and log in

```sh
bun install          # or: npm install
npx wrangler login
```

### 2. Create the R2 bucket

```sh
npx wrangler r2 bucket create agenthaul-turbo-cache
```

### 3. Add a 7–14 day lifecycle expiry rule (stays in the 10 GB free tier)

R2 objects never expire on their own. Add a lifecycle rule so old build artifacts automatically age out before filling the 10 GB free tier:

```sh
# 14-day retention (use --expire-days 7 for high-churn monorepos):
npx wrangler r2 bucket lifecycle add agenthaul-turbo-cache \
  --id expire-turbo-cache \
  --prefix artifacts/ \
  --expire-days 14 \
  --force
```

Verify the rule:

```sh
npx wrangler r2 bucket lifecycle list agenthaul-turbo-cache
```

*(You can also configure this in the Cloudflare Dashboard: **R2 → agenthaul-turbo-cache → Settings → Object lifecycle rules**.)*

### 4. Generate and set `TURBO_TOKEN`

Generate a strong random Bearer token and store it as a Wrangler secret (never commit it to `wrangler.toml`):

```sh
openssl rand -hex 32
npx wrangler secret put TURBO_TOKEN
```

Paste the generated token when prompted, and save it in your password manager (and your repo's `.env.local` + CI secrets).

### 5. Deploy the Worker

```sh
npx wrangler deploy
```

Wrangler prints your Worker URL (e.g. `https://agenthaul-turbo-cache.<your-subdomain>.workers.dev`).

## Wire into agenthaul, your laptop, and CI

### `agenthaul.config.ts`

```ts
import { defineConfig, fromEnv } from "agenthaul";

export default defineConfig({
  cache: {
    url: "https://agenthaul-turbo-cache.<your-subdomain>.workers.dev",
    team: "default",
    token: fromEnv("TURBO_TOKEN"),
  },
  // ...check / run / phone config
});
```

Add `TURBO_TOKEN=...` to your repo's `.env.local` (which is gitignored and never uploaded as a file), then verify end-to-end:

```sh
bunx agenthaul cache status --probe
```

### Share hits with local `turbo` runs on your laptop

Export the same variables in your shell (or `.env.local` loaded by your runner):

```sh
export TURBO_API="https://agenthaul-turbo-cache.<your-subdomain>.workers.dev"
export TURBO_TEAM="default"
export TURBO_TOKEN="<your-token>"
```

### Share hits with GitHub Actions CI

Add `TURBO_TOKEN` as a repository Actions secret and pass:

```yaml
env:
  TURBO_API: https://agenthaul-turbo-cache.<your-subdomain>.workers.dev
  TURBO_TEAM: default
  TURBO_TOKEN: ${{ secrets.TURBO_TOKEN }}
```

Fork PRs without `TURBO_TOKEN` automatically fall back to local builds; agenthaul also skips cache env injection cleanly when `token` is unset.

## Optional hardening

- **Restrict teams**: uncomment `ALLOWED_TEAMS = "my-team"` under `[vars]` in `wrangler.toml` so only listed `TURBO_TEAM` slugs are accepted.
- **Read-only mode**: deploy a second Worker pointing at the same R2 bucket with `READ_ONLY = "true"` and a separate `TURBO_TOKEN` for untrusted PRs that should read cache hits without writing.
- **Artifact signing**: set `signatureKey: fromEnv("TURBO_REMOTE_CACHE_SIGNATURE_KEY")` in `agenthaul.config.ts` (and `TURBO_REMOTE_CACHE_SIGNATURE_KEY` locally/in CI). This Worker preserves the `x-artifact-tag` header so Turborepo verifies HMAC signatures end-to-end.
