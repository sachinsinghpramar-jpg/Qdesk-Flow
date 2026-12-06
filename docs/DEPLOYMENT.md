# Cloudflare Workers Deployment Guide (`Qdesk-Flow` V2)

- **V2 Worker (Primary):** `qdesk-flow` -> `qdesk-flow-db` (`c71ffcbc-1dde-4e0e-a7d9-e727a801f9e7`)
- **V1 Saved Worker / Git Tag:** `gamma-grid-pro` / `v1-gamma-grid-pro` (`gamma-grid-db`)

## 1. Prerequisites

- Node.js `>= 22.18`
- `cf` CLI (`npm install` includes `cf` in `devDependencies`)
- A Cloudflare account with Workers & D1 enabled

> **Windows Note:** `workerd.exe` requires an up-to-date Microsoft Visual C++ 2015–2022 Redistributable (x64). If `cf dev` or `cf workers types` exits with `0xc0000135` or `0xc0000005` on Windows, install `https://aka.ms/vs/17/release/vc_redist.x64.exe` (or ensure modern `vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll` are present).

---

## 2. Manual CLI Deployment

```bash
# 1. Authenticate cf CLI with your Cloudflare account
npx cf auth login

# 2. (Optional) Create remote D1 database & apply SQL migration
npx cf d1 create gamma-grid-db
# Copy the returned database UUID into cloudflare.config.ts -> bindings.d1({ id: '<UUID>', name: 'gamma-grid-db' })
npx cf d1 migrations apply <DATABASE_UUID>

# 3. Verify types, tests, and production bundle
npm run typecheck
npm test
npm run build

# 4. Deploy Worker + Static Assets + Durable Object
npx cf deploy
```

> **Automatic D1 Schema Fallback:** `TradingHubDO` also executes idempotent `CREATE TABLE IF NOT EXISTS` statements via `ensureD1Schema()` on cold start so newly provisioned D1 databases work immediately even before manual migrations.

---

## 3. Optional Server-Side Angel One Secrets (for Unattended Cron Learning)

The UI **⚙ Angel Connect** modal lets you log in dynamically per desk session. For headless scheduled learning crons (`*/5 3-10 * * 1-5` UTC), create a `.dev.vars` locally (never commit it) or upload secrets securely using `--secrets-file`:

```bash
cp .dev.vars.example .dev.vars
# Fill ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_PIN, ANGEL_TOTP_SECRET in .dev.vars
npx cf deploy --secrets-file .dev.vars
```

---

## 4. Automated GitHub Actions Deploy (`.github/workflows/deploy.yml`)

Add these **Repository Secrets** in GitHub (`Settings -> Secrets and variables -> Actions`):

- `CLOUDFLARE_API_TOKEN` — API token with *Workers Scripts Edit*, *Workers KV/Assets*, *D1 Edit*, and *Account Settings Read* permissions
- `CLOUDFLARE_ACCOUNT_ID` — Your Cloudflare Account ID

On every push to `main`, GitHub Actions runs `npm run typecheck`, `npm test`, and `npx cf deploy`.
