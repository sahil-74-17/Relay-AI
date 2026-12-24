# Deploying Relay AI (Vercel + Render)

This guide deploys the project as four pieces:

| Piece | Host | Source | Notes |
|---|---|---|---|
| Next.js frontend | **Vercel** | `frontend/` | Public site; proxies `/api/v1/*` to the backend |
| Express backend + BullMQ workers | **Render** (Docker) | `backend/` | Runs `prisma migrate deploy` on every start, then `node dist/server.js` |
| FastAPI ML service | **Render** (Docker) | `ml-service/` | `sentence-transformers` MiniLM embeddings, scikit-learn models, VADER sentiment |
| PostgreSQL 16 + pgvector, Redis-compatible Key Value | **Render** | `render.yaml` | Private URLs injected into the backend |

```
Browser (HTTPS)
   │
   ▼
Vercel: Next.js  ──rewrite /api/v1/*──►  Render: relay-api  ──►  Render Postgres (pgvector)
                                              │   │
                                              │   └──────────►  Render Key Value (Redis)
                                              └─────────────►  Render: relay-ml (FastAPI)
```

The browser talks only to the Vercel domain. Next.js rewrites `/api/v1/*` to the Render backend, so the `si_token` httpOnly cookie is same-origin and works without cross-site cookie/CORS issues.

Files added/changed for deployment:

- `backend/Dockerfile`, `backend/.dockerignore`
- `ml-service/Dockerfile`, `ml-service/.dockerignore`
- `render.yaml` (Render Blueprint)
- `backend/prisma/bootstrap.ts` and `npm run db:bootstrap` (safe first-admin/teams setup)
- `DEPLOYMENT.md`

No application UI or business logic was changed.

---

## 1. Before you start

1. Commit and push these changes to the GitHub repository (`sahil-74-17/Relay-AI`). Both Vercel and Render deploy from GitHub.
2. Have these accounts ready: GitHub, Vercel, Render, and (optionally) Google Cloud Console for Google Sign-In.
3. Never commit `backend/.env`, Render/Vercel environment values, SMTP passwords, Google client secrets, or database URLs. The repo's `.gitignore` already excludes `.env*` (except `.env.example`).

The Blueprint uses Render's **free** plans by default so nothing is billed until you choose to upgrade. Read [Render plans and production caveats](#11-render-plans-and-production-caveats) before treating a free deployment as production.

---

## 2. Recommended deployment order

1. **Create the Vercel project and deploy the frontend** (you will get the frontend URL needed by Render).
2. **Apply the Render Blueprint** (ML service, backend, Postgres, Key Value).
3. **Connect the two**: make sure Vercel's `API_URL` matches the real Render backend URL, and Render's `CORS_ORIGIN` / `FRONTEND_URL` match the real Vercel URL.
4. **Verify health endpoints and migrations.**
5. **Run the one-off production bootstrap** (teams + first ADMIN account).
6. **Optional:** enable Google Sign-In and password-reset email.
7. **Run the live-site checklist** in [section 10](#10-live-site-test-checklist).

The exact steps follow.

---

## 3. Step 1 — Deploy the frontend on Vercel

1. In Vercel: **Add New → Project → Import** your GitHub repository.
2. Configure the project:
   - **Root Directory:** `frontend` (important — the repo is a monorepo).
   - **Framework Preset:** Next.js (auto-detected).
   - **Install Command:** `npm ci`
   - **Build Command:** `npm run build`
   - **Output Directory:** `.next`
   - **Node.js Version:** 20.x or 22.x (the project requires `>=20.11`).
3. Add an environment variable **before the first deploy**:

   | Name | Value | Environments |
   |---|---|---|
   | `API_URL` | `https://relay-api-wf15.onrender.com` (current deployment; use your Render dashboard URL otherwise) | Production (and Preview if you use previews) |

   - `API_URL` is the **origin of the Render backend only**: `https://<host>` — no trailing slash and **no `/api/v1`** suffix (`next.config.ts` appends `/api/v1/:path*` itself).
   - `relay-api.onrender.com` is the service name used in `render.yaml`; Render appends a suffix if the name is already taken. **This deployment's backend is `https://relay-api-wf15.onrender.com`.** Always copy the actual URL from the Render dashboard.
   - `API_URL` is read by `next.config.ts` at **build time** and baked into the rewrite manifest. Any change to `API_URL` requires a **new deployment** on Vercel (Deployments → ⋯ → Redeploy).
4. Click **Deploy**. The deploy can succeed even before the Render backend exists; API calls will simply fail until step 2 is complete.
5. Note your production URL from Vercel (for example `https://relay-ai.vercel.app`). Use it **without a trailing slash** everywhere below as `<VERCEL_URL>`. If you attach a custom domain later, use that canonical URL consistently.

No `vercel.json` or Dockerfile is needed. The frontend is a standard Next.js 15 app. `/design-lab` is automatically redirected to `/` when `NODE_ENV=production`.

---

## 4. Step 2 — Apply the Render Blueprint

1. In Render: **New + → Blueprint**, select the repository, and review `render.yaml`.
2. During initial Blueprint creation Render prompts for the two `sync: false` variables. Enter your **Vercel production origin** for both (for the current deployment, `https://relay-ai-beta.vercel.app`):

   | Prompt | Value |
   |---|---|
   | `CORS_ORIGIN` (relay-api) | `https://relay-ai-beta.vercel.app` (or `https://<VERCEL_URL>`) |
   | `FRONTEND_URL` (relay-api) | `https://relay-ai-beta.vercel.app` (or `https://<VERCEL_URL>`) |

   No trailing slash and no leading/trailing spaces, tabs, or newlines. If you want both `www` and non-`www` (or preview URLs) allowed for CORS, `CORS_ORIGIN` accepts a comma-separated list, e.g. `https://relay.example.com,https://www.relay.example.com`. `FRONTEND_URL` is a single origin (used for OAuth redirects and password-reset links). The backend trims whitespace and normalizes origins at boot, but save clean values.

   > Render only prompts for `sync: false` variables when the Blueprint is first created. If your Vercel URL changes later, edit `CORS_ORIGIN` and `FRONTEND_URL` manually in the `relay-api` service → **Environment** tab and save.

3. What the Blueprint creates:

   | Resource | Type | Notes |
   |---|---|---|
   | `relay-ml` | Web service (Docker, `ml-service/Dockerfile`) | Health check `/health`; listens on Render's injected `PORT` |
   | `relay-api` | Web service (Docker, `backend/Dockerfile`) | Health check `/api/v1/health`; runs migrations then API + workers |
   | `relay-redis` | Render Key Value | `maxmemoryPolicy: noeviction` for BullMQ, internal-only access |
   | `relay-postgres` | Render Postgres 16 | `relay` database/user; pgvector enabled by the first migration |

4. Values wired automatically by the Blueprint:
   - `DATABASE_URL` ← `relay-postgres` internal connection string
   - `REDIS_URL` ← `relay-redis` internal connection string
   - `ML_SERVICE_URL` ← `relay-ml`'s `RENDER_EXTERNAL_URL` (the real `https://<ml-host>.onrender.com` URL, even if Render adds a suffix to the service name)
   - `JWT_SECRET` ← generated by Render (256-bit random value)
   - `COOKIE_SECURE=true`, `TRUST_PROXY=true`, `NODE_ENV=production`
   - `LLM_PROVIDER=none`, `RUN_WORKERS=true`, `UPLOAD_DIR=/app/uploads`

5. Wait for both web services to finish their first deploy. The ML image builds CPU PyTorch, installs `sentence-transformers`, and bakes the MiniLM model, so the first build takes several minutes. The backend image installs npm dependencies (including Prisma/tsx), generates the Prisma client, and builds with `npm run build`.
6. Optional: disable auto-deploy or enable it as you prefer. The Blueprint sets `autoDeployTrigger: off`, so pushes to GitHub do **not** automatically redeploy Render until you turn it on in each service's Settings.

### Check the Render URLs

Open each service in the Render dashboard and copy its public URL:

- Backend: usually `https://relay-api.onrender.com` (check the dashboard — service names must be globally unique, so Render may append a suffix).
- ML service: usually `https://relay-ml.onrender.com`.

If the backend URL is not `https://relay-api.onrender.com`, go back to Vercel → Project → Settings → Environment Variables, update `API_URL` to the actual backend origin, and redeploy the frontend.

### Verify health

```bash
curl https://<ML_HOST>/health
curl https://<API_HOST>/api/v1/health
```

Expected results:

- ML `/health`: `"status":"ok"`, `"embedder":"sentence-transformers/all-MiniLM-L6-v2"`, `"embeddingDim":384`, with `categories` and `priorities` label lists.
- Backend `/api/v1/health`: HTTP 200 with `"status":"ok","db":true,"redis":true,"ml":true`. The backend returns HTTP 503 if Postgres or Redis is unreachable; `ml:false` means the backend could not reach `ML_SERVICE_URL` (check the ML service is awake and the URL is correct). `llm` should say extractive/no LLM unless you configure an LLM.

On the free plan, the ML service spins down after 15 minutes of inactivity; the first request can take about a minute and may exceed the backend's `ML_TIMEOUT_MS` (30 s), causing that request to report `ml:false` or a ticket to fall back to the General team. Retry after it is awake.

---

## 5. Step 3 — Database migrations and first admin

### Migrations

The backend container's start command is:

```sh
npx prisma migrate deploy && exec node dist/server.js
```

So every backend deploy/restart applies pending Prisma migrations before the API starts. On a brand-new Render Postgres the four migrations run in order, including the first migration's `CREATE EXTENSION IF NOT EXISTS vector;`, the pgvector columns/HNSW indexes, and the generated full-text search column. Render's supported-extensions documentation lists `pgvector` for PostgreSQL 13+, and the Blueprint requests PostgreSQL 16.

To verify, open the `relay-api` logs and look for Prisma reporting all migrations applied and the server listening. If a migration fails at `CREATE EXTENSION`, connect to the database with the **PSQL Command** or external URL from Render's Postgres Info page, run:

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

then redeploy/restart `relay-api`. Never use `prisma migrate reset` or `prisma db push` against production.

> `prisma migrate deploy` is non-destructive: it only applies migrations not already recorded in `_prisma_migrations`.

### Create teams and the first ADMIN (safe, non-destructive)

A fresh database has **no users and no teams**. Registration only creates `USER` accounts, and routing needs teams. Do **not** run `npm run db:seed` in production — `prisma/seed.ts` truncates all tables and inserts demo data.

Instead, use the idempotent bootstrap script added for deployment:

- It creates the five routing teams if their categories are missing: `ACCOUNT`, `BILLING`, `TECHNICAL`, `FEATURE_REQUEST`, `GENERAL`. Existing teams are never modified.
- If `BOOTSTRAP_ADMIN_EMAIL` is set, it creates that account as `ADMIN`, or promotes an existing account with that email to active `ADMIN` (password unchanged).
- It never deletes data and never prints passwords or connection strings. It is safe to run again.

Get the Postgres **External Database URL** from Render → `relay-postgres` → Info/Connect (it looks like `postgresql://relay:<password>@<host>/relay`; add `?sslmode=require` if it is not already present). Then from `backend/` on your machine:

**PowerShell**

```powershell
$env:DATABASE_URL = "postgresql://relay:<password>@<external-host>/relay?sslmode=require"
$env:BOOTSTRAP_ADMIN_EMAIL = "you@example.com"
$env:BOOTSTRAP_ADMIN_NAME = "Your Name"
$env:BOOTSTRAP_ADMIN_PASSWORD = "<strong password: 8-200 chars, at least one letter and one number>"
npm ci
npm run db:bootstrap
Remove-Item Env:DATABASE_URL, Env:BOOTSTRAP_ADMIN_PASSWORD
```

**bash / macOS / Linux**

```bash
export DATABASE_URL="postgresql://relay:<password>@<external-host>/relay?sslmode=require"
export BOOTSTRAP_ADMIN_EMAIL="you@example.com"
export BOOTSTRAP_ADMIN_NAME="Your Name"
export BOOTSTRAP_ADMIN_PASSWORD="<strong password>"
npm ci
npm run db:bootstrap
unset DATABASE_URL BOOTSTRAP_ADMIN_PASSWORD
```

(`npm ci` is only needed if `backend/node_modules` is not installed yet; `npm install` also works locally.)

Expected output lists `+` for created teams and the admin account, then `Bootstrap complete`. Sign in at `https://<VERCEL_URL>/login` with that email and password.

> If your Render web service is on a paid plan, you can alternatively run `npm run db:bootstrap` from the Render Shell for `relay-api` (the image includes `tsx`, Prisma, and the generated client) with the `BOOTSTRAP_ADMIN_*` variables prefixed inline. Free web services do not offer Shell access, so use the local method above.

### Create an AGENT for the agent workflow

Automatic assignment picks active `AGENT` users in the routed team (`ADMIN` users are not auto-assigned). To test the full agent flow:

1. Register a second account through the UI (for example `agent@yourdomain.com`).
2. As the admin, open **Users & teams** (`/admin/users`), change that account's role to **Agent**, assign it to a team (for example **Billing & Payments**), and save.

---

## 6. Step 4 — Google Sign-In

Google OAuth is already implemented in the backend and frontend. It is optional: email/password login works without it. Without `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` on `relay-api`, `/api/v1/auth/providers` returns `{ "google": false }`, the login page shows a note under **Continue with Google**, and clicking it redirects back to `/login?error=google_unconfigured`.

### Current deployment values (`relay-ai-beta`)

- Frontend: `https://relay-ai-beta.vercel.app`
- Backend: `https://relay-api-wf15.onrender.com`

Use these **exact** values for the currently deployed site:

| Where | Setting | Exact value |
|---|---|---|
| Google Cloud Console → OAuth client → **Authorized JavaScript origins** | Production origin | `https://relay-ai-beta.vercel.app` |
| Google Cloud Console → OAuth client → **Authorized redirect URIs** | Production callback | `https://relay-ai-beta.vercel.app/api/v1/auth/google/callback` |
| Render → `relay-api` → **Environment** | `FRONTEND_URL` | `https://relay-ai-beta.vercel.app` |
| Render → `relay-api` → **Environment** | `CORS_ORIGIN` | `https://relay-ai-beta.vercel.app` |
| Render → `relay-api` → **Environment** | `GOOGLE_REDIRECT_URI` | `https://relay-ai-beta.vercel.app/api/v1/auth/google/callback` |
| Render → `relay-api` → **Environment** | `GOOGLE_CLIENT_ID` | `<Client ID from Google Cloud Console>` |
| Render → `relay-api` → **Environment** | `GOOGLE_CLIENT_SECRET` | `<Client secret from Google Cloud Console>` |
| Vercel → Project → **Settings → Environment Variables** (Production) | `API_URL` | `https://relay-api-wf15.onrender.com` |

Paste values **without quotes and without leading/trailing spaces, tabs, or newlines**. A stray leading tab in `FRONTEND_URL` previously made the backend emit `Location: %09https://...`; browsers resolved that as a relative `/api/v1/auth/...` path and showed `{"error":{"code":"UNAUTHORIZED","message":"Sign in to continue"}}`. The backend now trims environment values and normalizes URLs/origins at boot, but clean dashboard values are still best. `GOOGLE_CLIENT_SECRET` belongs only in Render — never in Vercel or the repository.

### Template for any deployment

Once you know your production Vercel URL (`<VERCEL_URL>`), use:

| Google Cloud field | Production value |
|---|---|
| Authorized JavaScript origins | `https://<VERCEL_URL>` |
| Authorized redirect URIs | `https://<VERCEL_URL>/api/v1/auth/google/callback` |

For optional local testing also add:

| Google Cloud field | Local value |
|---|---|
| Authorized JavaScript origins | `http://localhost:3000` |
| Authorized redirect URIs | `http://localhost:4000/api/v1/auth/google/callback` |

Why the production redirect URI is on the **Vercel** domain, not Render: the callback sets the `si_token` session cookie. If Google redirected straight to `onrender.com`, the cookie would be stored for `onrender.com`, and the app on the Vercel domain would never see it. Putting the callback on `<VERCEL_URL>/api/v1/auth/google/callback` lets Next.js proxy the request to Express, so the browser receives the `Set-Cookie` from the Vercel origin. The OAuth `state` cookie (path `/api/v1/auth/google`) also lives on the Vercel origin and is sent back on the callback. (Locally, `localhost:3000` and `localhost:4000` share host `localhost`, which is why the local backend callback works.)

If you use a custom domain, pick one canonical frontend origin (for example `https://relay.example.com`) and use it consistently for `FRONTEND_URL`, `CORS_ORIGIN`, `GOOGLE_REDIRECT_URI`, and the Google Console entries. Do not add Vercel preview URLs unless you are deliberately testing OAuth on previews (each preview hostname is different and must be registered explicitly).

### Create the OAuth client in Google Cloud Console

1. Go to **Google Cloud Console → APIs & Services → OAuth consent screen** (or **Google Auth Platform**).
   - User type: **External**.
   - App name, user support email, developer contact email: your choice.
   - Scopes: the app only needs `openid`, `email`, `profile` (basic sign-in scopes). No Google API needs to be enabled for basic Sign-In.
   - If the app stays in **Testing**, only listed test users can sign in. For public sign-in, publish the app to **Production** (basic scopes generally do not require Google verification).
2. Go to **Credentials → Create Credentials → OAuth client ID**.
   - Application type: **Web application**.
   - Name: e.g. `Relay AI production`.
   - **Authorized JavaScript origins:** add `https://relay-ai-beta.vercel.app` (for other deployments `https://<VERCEL_URL>`; optionally add `http://localhost:3000` for local testing).
   - **Authorized redirect URIs:** add `https://relay-ai-beta.vercel.app/api/v1/auth/google/callback` (for other deployments `https://<VERCEL_URL>/api/v1/auth/google/callback`; optionally add `http://localhost:4000/api/v1/auth/google/callback` for local testing).
   - Create, then copy the **Client ID** and **Client secret**.
3. In Render → `relay-api` → **Environment**, add/update these variables (values for the current deployment shown):

   | Variable | Value |
   |---|---|
   | `GOOGLE_CLIENT_ID` | `<Client ID from Google Cloud Console>` |
   | `GOOGLE_CLIENT_SECRET` | `<Client secret from Google Cloud Console>` |
   | `GOOGLE_REDIRECT_URI` | `https://relay-ai-beta.vercel.app/api/v1/auth/google/callback` |
   | `FRONTEND_URL` | `https://relay-ai-beta.vercel.app` |
   | `CORS_ORIGIN` | `https://relay-ai-beta.vercel.app` |

   Also confirm `NODE_ENV=production`, `COOKIE_SECURE=true`, and `TRUST_PROXY=true` (the Blueprint sets all three). Click **Save Changes**; Render restarts the backend. No frontend rebuild or Vercel environment change is required for Google OAuth because the browser calls the proxied `/api/v1/auth/google` route on the Vercel origin. If `GOOGLE_REDIRECT_URI` is omitted, the backend derives `https://<FRONTEND_URL>/api/v1/auth/google/callback` from a non-localhost `FRONTEND_URL`; setting it explicitly is still recommended. If Blueprint auto-deploy is off, also deploy the latest commit on `relay-api` (Manual Deploy → Deploy latest commit) so the current OAuth fixes are live.
4. Verify through the **Vercel** origin (not the Render hostname):

   ```bash
   curl -s https://relay-ai-beta.vercel.app/api/v1/auth/providers
   # expected: {"google":true}

   curl -s -D - -o NUL https://relay-ai-beta.vercel.app/api/v1/auth/google | grep -i '^location:'
   # expected: Location: https://accounts.google.com/o/oauth2/v2/auth?...redirect_uri=https%3A%2F%2Frelay-ai-beta.vercel.app%2Fapi%2Fv1%2Fauth%2Fgoogle%2Fcallback...
   ```

   Then open `https://relay-ai-beta.vercel.app/login`, click **Continue with Google**, choose an account, and confirm you land on `/dashboard` signed in with an `si_token` cookie set for the Vercel domain.

Notes:

- The implementation requests `openid email profile`, `prompt=select_account`, and `access_type=online`; it exchanges the authorization code for an ID token, checks the issuer/audience/expiry and `email_verified`, then matches an existing account by verified email (keeping its role/team untouched) or creates a new `USER` account. Inactive accounts are rejected.
- OAuth errors redirect back to `/login?error=<reason>`; the login page maps `google_unconfigured`, `google_cancelled`, `google_failed`, and `google_state` to readable messages.
- `redirect_uri_mismatch` means the URI in Google Console differs from `GOOGLE_REDIRECT_URI` (scheme, host, path, trailing slash, `http` vs `https`). Render logs now include `Google token exchange failed` with Google's `googleError`/`googleDescription`.
- `google_state` means the state cookie was missing, expired (10 minutes), or did not match — usually caused by a callback on a different host than the one that started the flow, or by blocking cookies.
- Google Console changes can take a few minutes to propagate.

---

## 7. Step 5 — Password-reset email (optional, disabled by default)

Email/password login and Google Sign-In work without SMTP. In production with no `SMTP_HOST` configured, `POST /api/v1/auth/forgot-password` intentionally returns HTTP 503 `EMAIL_UNAVAILABLE` (the dev fallback that displays a reset link is disabled when `NODE_ENV=production`).

To enable password reset emails, add these to Render → `relay-api` → **Environment** and restart:

| Variable | Required? | Notes |
|---|---|---|
| `SMTP_HOST` | Yes (to enable email) | SMTP server hostname |
| `SMTP_PORT` | No (default `587`) | Use `587` with `SMTP_SECURE=false` (STARTTLS) or `465` with `SMTP_SECURE=true` |
| `SMTP_SECURE` | No (default `false`) | Literal `true` for implicit TLS |
| `SMTP_USER` | Usually | SMTP username; omit only for an unauthenticated relay |
| `SMTP_PASS` | Usually | SMTP password / API key |
| `SMTP_FROM` | Recommended | Verified sender, e.g. `Relay <no-reply@yourdomain.com>`; default `Relay <no-reply@localhost>` is not deliverable |

Use a transactional email provider's SMTP credentials (and verify your sending domain with them). `FRONTEND_URL` must be your Vercel origin because the reset link is built as `${FRONTEND_URL}/reset-password?token=<token>`. Reset tokens are random, stored only as a SHA-256 hash, expire after 30 minutes, and are single-use. To generate test credentials locally, use the provider's SMTP settings; do not put them in the repository.

Without SMTP this is expected: the **Forgot password?** page shows the API's "email is not configured" error, while normal login still works. If you later configure SMTP, submit **Forgot password?** with an existing active account's email and confirm the link opens the Vercel reset page and changes the password.

---

## 8. Environment variables reference

### Vercel (`frontend`)

| Variable | Required | When | Notes |
|---|---|---|---|
| `API_URL` | Yes | Build time | Render backend origin only, e.g. `https://relay-api.onrender.com`. No trailing slash, no `/api/v1`. Changing it requires a redeploy. |

No other frontend environment variables are used (there are no `NEXT_PUBLIC_*` variables).

### Render `relay-api` (backend)

All values are read by `backend/src/config/env.ts` at boot; an invalid value stops the service with a readable error. Every string value is trimmed first (so stray spaces/tabs/newlines from a dashboard are ignored), blank optional values are treated as unset, `CORS_ORIGIN` entries are normalized to canonical origins, and `FRONTEND_URL` is normalized to its origin (scheme + host + optional port, no trailing slash).

| Variable | Required in production | Default if omitted | Notes |
|---|---|---|---|
| `NODE_ENV` | Yes (`production`) | `development` | Must be one of `development`, `test`, `production`. Set by Blueprint. |
| `PORT` | No | `4000` | Render injects its own `PORT`; the server listens on it. Do not hardcode in Render. |
| `DATABASE_URL` | Yes | — | Render Postgres internal URL from Blueprint. Must be a URL. |
| `REDIS_URL` | Yes | `redis://localhost:6379` | Render Key Value internal URL from Blueprint. |
| `JWT_SECRET` | Yes | — | Minimum 16 chars; Blueprint generates a 256-bit value. Never reuse a development value. |
| `JWT_EXPIRES_IN` | No | `1d` | Session token lifetime. |
| `COOKIE_SECURE` | Yes (`true`) | `false` | Set `true` for HTTPS. Only literal `true` or `1` enables it. Must match cookie behavior on Vercel. |
| `CORS_ORIGIN` | Yes | `http://localhost:3000` | Comma-separated allowed browser origins. Set to `https://relay-ai-beta.vercel.app` (plus any custom domain). Whitespace is trimmed, trailing slashes removed and duplicates dropped at boot. |
| `TRUST_PROXY` | Yes (`true` on Render) | `false` | Trusts one reverse-proxy hop for client IPs; needed behind Render's proxy. |
| `FRONTEND_URL` | Yes | `http://localhost:3000` | Canonical frontend origin, e.g. `https://relay-ai-beta.vercel.app` (must be `http`/`https`; trailing slash/path removed). Used for OAuth redirects and password-reset links. |
| `ML_SERVICE_URL` | Yes | `http://localhost:8000` | Blueprint sets it from `relay-ml`'s `RENDER_EXTERNAL_URL`. Must be a full URL. |
| `ML_TIMEOUT_MS` | No | `20000` | Blueprint sets `30000`. Raise if ML responses are slow on CPU. |
| `LLM_PROVIDER` | No | `none` | `none`, `anthropic`, or `openai`. `none` uses extractive cited answers (assistant still works). Blueprint sets `none`. |
| `LLM_API_KEY` | If LLM enabled | — | Provider API key. |
| `LLM_MODEL` | No | provider default | e.g. `claude-haiku-4-5-20251001` for Anthropic, or a Groq/OpenAI-compatible model. |
| `LLM_BASE_URL` | No | provider default | For OpenAI-compatible providers (Groq, Gemini, local Ollama). Must be a URL. |
| `LLM_TIMEOUT_MS` | No | `30000` | LLM request timeout. |
| `GOOGLE_CLIENT_ID` | No | — | Google OAuth client ID; set together with the secret to enable Google Sign-In. Whitespace trimmed. |
| `GOOGLE_CLIENT_SECRET` | No | — | Google OAuth client secret. Secret — Render dashboard only. Whitespace trimmed. |
| `GOOGLE_REDIRECT_URI` | Recommended with Google | Derived: `<FRONTEND_URL>/api/v1/auth/google/callback` when `FRONTEND_URL` is not localhost; otherwise `http://localhost:<PORT>/api/v1/auth/google/callback` | Must be `http`/`https`. In production set to `https://relay-ai-beta.vercel.app/api/v1/auth/google/callback` (or `https://<VERCEL_URL>/api/v1/auth/google/callback`) and register the exact same URI in Google Cloud Console. |
| `SMTP_HOST` | No | — | Enables password-reset email when set. |
| `SMTP_PORT` | No | `587` | SMTP port. |
| `SMTP_SECURE` | No | `false` | `true` for implicit TLS (typically port 465). |
| `SMTP_USER` | No | — | SMTP username. |
| `SMTP_PASS` | No | — | SMTP password/API key. Secret. |
| `SMTP_FROM` | Recommended with SMTP | `Relay <no-reply@localhost>` | Verified sender address. |
| `UPLOAD_DIR` | Yes on Render | `uploads` | Writable directory for knowledge-base files. Blueprint sets `/app/uploads`. Use a persistent disk mount path if you attach a Render disk. |
| `MAX_UPLOAD_MB` | No | `10` | Max upload size in MB. |
| `RUN_WORKERS` | No | `true` | Anything other than the literal string `false` enables in-process BullMQ workers. Blueprint sets `true`. |
| `LOG_LEVEL` | No | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |

One-off bootstrap environment variables (for `npm run db:bootstrap` only; not needed as persistent Render service variables): `DATABASE_URL`, `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN_NAME` (optional, defaults to `Administrator`).

### Render `relay-ml` (ML service)

All ML variables are optional; the Blueprint sets the first six explicitly.

| Variable | Default | Notes |
|---|---|---|
| `EMBEDDING_BACKEND` | `sentence-transformers` | Keep this in production. `hashing` is a weaker lexical fallback and is **not vector-compatible** with existing MiniLM embeddings. |
| `EMBEDDING_MODEL` | `sentence-transformers/all-MiniLM-L6-v2` | Baked into the Docker image at build time using the `EMBEDDING_MODEL` build argument (defaults to MiniLM). |
| `EMBEDDING_DIM` | `384` | Must match `vector(384)` in the Prisma schema/migrations. Do not change without a new migration + re-embedding. |
| `SENTIMENT_BACKEND` | `vader` | Keep `vader`; `transformer` needs extra `transformers` installation not in `requirements.txt`. |
| `SENTIMENT_MODEL` | `cardiffnlp/twitter-roberta-base-sentiment-latest` | Only used when `SENTIMENT_BACKEND=transformer`. |
| `ML_MODELS_DIR` | `models/` relative to repo | Blueprint sets `/app/models`, where the committed `category.joblib`, `priority.joblib`, and `metrics.json` live. |
| `ML_MAX_TEXT_CHARS` | `8000` | Truncation limit for analyzed text. |
| `HF_HOME` | `/opt/hf-cache` in image | Hugging Face cache containing the baked MiniLM model. |
| `HF_HUB_OFFLINE` | `1` in image/Blueprint | Loads MiniLM from the baked cache without calling Hugging Face at startup. |
| `PORT` | `8000` fallback | Render injects `PORT`; the container command uses `${PORT:-8000}`. |

---

## 9. How Vercel connects to Render

- **Rewrite:** `frontend/next.config.ts` rewrites `/api/v1/:path*` to `${API_URL}/api/v1/:path*`. All frontend API calls use relative `/api/v1/...` URLs.
- **API_URL:** set it to the backend origin (`https://<API_HOST>`), build-time only. Rebuild after changing it.
- **Cookies:** Express sets `si_token` with `httpOnly`, `sameSite: "lax"`, `secure: env.COOKIE_SECURE`, `path: /`, 24-hour max age. Because the browser's request goes to the Vercel domain and Vercel proxies the response, the cookie is stored for the Vercel domain. Keep `COOKIE_SECURE=true` in production.
- **CORS:** set `CORS_ORIGIN` to your Vercel origin (comma-separated for multiple origins, no spaces). Normal browser traffic is same-origin through the rewrite, so CORS is mostly a safety net for direct API access; keeping it set correctly avoids surprises.
- **Proxying and IPs:** `TRUST_PROXY=true` lets Express use forwarded client IPs behind proxies. Rate limiting is Redis-backed; auth endpoints are limited to 30 requests per 15 minutes per IP.
- **Google callback:** must be the Vercel origin's `/api/v1/auth/google/callback` (see section 6). `FRONTEND_URL` returns the user to the Vercel site.
- **Uploads:** knowledge-base uploads go through the Vercel rewrite to Render. Vercel Functions have a 4.5 MB request-body limit and proxied uploads may hit platform limits before reaching Render; keep test documents small and verify your real file sizes. If large uploads are rejected, lower `MAX_UPLOAD_MB` or upload directly to the backend in a future change.
- **Preview deployments:** each Preview URL is a different origin. They can still proxy API calls, but auth cookies stay on the preview host and Google OAuth callbacks must be registered for each preview host. Use the production URL for OAuth testing.

---

## 10. Live-site test checklist

Replace `<VERCEL_URL>` with your production Vercel URL (for the current deployment: `https://relay-ai-beta.vercel.app`) and `<API_HOST>` with the backend host (`https://relay-api-wf15.onrender.com`). Check items in order; a fresh database has only the bootstrap teams and admin until you upload documents.

### A. Platform and health

- [ ] `GET https://<ML_HOST>/health` returns `status: "ok"`, `embeddingDim: 384`, and both model label lists.
- [ ] `GET https://<API_HOST>/api/v1/health` returns HTTP 200 with `status: "ok"`, `db: true`, `redis: true`, `ml: true`.
- [ ] `GET https://<VERCEL_URL>/api/v1/health` returns the same result through the Vercel proxy.
- [ ] `https://<VERCEL_URL>` loads the landing page; `/design-lab` redirects to `/`.
- [ ] Render `relay-api` logs show migrations applied and no repeated database/Redis connection errors.

### B. Authentication

- [ ] `/login` loads and shows the email/password form and the **Continue with Google** button.
- [ ] Sign in as the bootstrap admin with email/password → lands on `/dashboard`; browser dev tools show an `si_token` cookie marked `HttpOnly` and `Secure` on the Vercel domain.
- [ ] Open an incognito window, register a new customer account (≥8 char password with a letter and a digit) → signs in as `USER` and can access `/dashboard`, `/tickets`, `/assistant`.
- [ ] The customer cannot open admin-only pages/API actions (e.g. `/admin/settings` should not expose usable admin controls; admin API returns 403).
- [ ] If Google Sign-In is configured:
  - [ ] `https://<VERCEL_URL>/api/v1/auth/providers` returns `{"google":true}`.
  - [ ] `https://<VERCEL_URL>/api/v1/auth/google` redirects to `accounts.google.com` with `redirect_uri=https://<VERCEL_URL>/api/v1/auth/google/callback` (no `%09` or relative `Location`).
  - [ ] Click **Continue with Google**, pick a test account, accept → redirected back to `<VERCEL_URL>/dashboard` signed in.
  - [ ] The Google account appears in `/admin/users` as role Customer (or matched the existing account with that verified email without changing its role).
- [ ] If Google Sign-In is **not** configured, clicking **Continue with Google** returns to `<VERCEL_URL>/login?error=google_unconfigured` with a readable message (not a JSON 401 page).
- [ ] **Forgot password?** without SMTP shows a clear "email is not configured" message and login still works. If SMTP is configured, request a reset for an active account, open the emailed link, set a new password, and sign in with it.

### C. Ticket creation and ML classification

- [ ] As the customer, go to `/tickets/new` and create a clear ticket, e.g. title **"Charged twice for my monthly subscription"**, description **"My card was charged two times for the same invoice this month. Please refund the duplicate payment."**
- [ ] The ticket is created (`TCK-0001` or next number) and the triage readout updates from pending to completed within a few seconds.
- [ ] Category is **Billing & payments**, priority is at least **High/Medium** as appropriate, sentiment is negative/neutral, and an SLA due time is present.
- [ ] The ticket's AI panel shows the ML category/priority/sentiment, priority rule trace, routing reason, and similar tickets (if any). The **Billing & Payments** team is selected from the bootstrap teams.
- [ ] Create a second ticket with a vague description, e.g. **"Something is not right with my account invoice"**; if the ML category confidence is below the default `0.55` threshold, the ticket appears in the staff **Review** queue with `triageStatus: COMPLETED` and `reviewStatus: PENDING`. If the model is confident, it routes normally — that is also valid behavior.
- [ ] As admin, open **Knowledge** (`/knowledge`) and upload the four sample Markdown files from `backend/prisma/seed-data/docs/` (or your own `.md` files). Each should move from Queued/Processing to **Ready, N chunks**. This proves upload storage, Redis/BullMQ, ML embeddings, and pgvector ingestion are working together.
- [ ] In **AI settings** (`/admin/settings`), save a small threshold change and confirm the success toast (then restore it if you want the default). This proves DB writes and cache invalidation.

### D. AI assistant

- [ ] Still as a signed-in user, open `/assistant` and start a new conversation.
- [ ] Ask a question covered by the uploaded documents, e.g. **"How long do refunds take?"** (or a question answered by your uploaded content).
- [ ] You get an answer grounded in the documents with citations/sources. With `LLM_PROVIDER=none` this is an extractive quote-style answer; that is expected and still functional. There is no “LLM not configured” failure.
- [ ] Ask an unrelated/unsupported question; the assistant should say it could not find a reliable answer rather than inventing one, and offer **Create ticket**. Escalate/use that action and confirm a ticket appears (source chatbot, triaged by the ML pipeline).
- [ ] Feedback controls (helpful / not helpful) on an answer save without error.

### E. Agent workflow

- [ ] Register a second account, then as admin open `/admin/users`, set its role to **Agent**, assign it to **Billing & Payments** (or the team matching your test ticket), and save.
- [ ] Create a clear Billing ticket as a customer. After triage, if confidence is above the review threshold, it is automatically assigned to the least-loaded agent in the Billing team. If it required review, open **Review**, accept it (or correct category/priority), and confirm it is routed/assigned appropriately.
- [ ] Sign in as the agent, open the ticket, and change status from **Open → In Progress**.
- [ ] Add a public reply to the customer and confirm it appears in the thread. Add an **Internal note** and verify it is visibly marked internal. Try **Suggest reply**; it should return a draft without error (it falls back gracefully without an LLM).
- [ ] Resolve the ticket with a resolution note, then close it if appropriate. Allowed transitions follow the state machine; invalid transitions are rejected.
- [ ] Confirm the ticket's activity timeline/audit entries show creation, triage, status/priority changes, comments, and assignment.
- [ ] Confirm `/review` no longer lists the ticket once accepted/corrected, and the admin dashboard/analytics reflect the new data (cached analytics refresh after writes).

---

## 11. Render plans and production caveats

The Blueprint intentionally defaults to Render free plans so applying it does not silently start paid resources. Free is fine for a demo/portfolio test, but it is not reliable production:

- **Free web services spin down after 15 minutes without inbound traffic** and cold-start in about a minute. For `relay-api`, this stops the in-process BullMQ workers and the every-5-minute incident sweep while asleep. For `relay-ml`, the first triage/assistant call after idling can exceed `ML_TIMEOUT_MS`, so tickets fall back to **General Support** as failed triage and the assistant returns a temporary error. Retry after it wakes, or upgrade.
- **Free web services cannot receive private-network traffic**, which is why the Blueprint passes `relay-ml`'s public `RENDER_EXTERNAL_URL` to the backend. Free services can still reach Postgres/Key Value over the private network.
- **Free Postgres expires 30 days after creation** (1 GB, no backups, limited maintenance/restarts). Upgrade before storing real data. The Blueprint's free database is single-instance per workspace.
- **Free Key Value is 25 MB with no persistence and 50 connections**; queues and rate-limit keys are lost on restart. `maxmemoryPolicy=noeviction` is required for BullMQ, so once 25 MB fills, writes fail rather than evicting jobs.
- **ML memory:** during local Docker verification the ML container used about **775 MB** RAM with CPU PyTorch + MiniLM + scikit-learn, which exceeds the free 512 MB plan. Upgrade `relay-ml` to the `1c-2g` plan (2 GB) before relying on it; on free 512 MB it may OOM during startup or inference. Model loading at startup took roughly 13–15 seconds on CPU. Keep backend and ML in the same region; if you change region, change it for all Render resources before first creation.

### Persistent uploads

`UPLOAD_DIR` is local disk. With no disk, Render's filesystem is ephemeral: uploaded knowledge documents are lost on every deploy, restart, or free-tier spin-down (the DB rows remain, but ingestion/reprocessing and the original files are gone). For durable knowledge-base uploads, attach a Render persistent disk to `relay-api` (paid plans) with mount path e.g. `/var/data` and set `UPLOAD_DIR=/var/data/uploads`. If you later split workers into a separate service (`RUN_WORKERS=false` on the API plus a background worker), both processes must share the upload storage or the ingestion worker will not find files written by the API.

### Splitting workers (optional scale-out)

`backend/src/worker.ts` exists for a separate BullMQ worker process. On Render: set `RUN_WORKERS=false` on `relay-api`, create another service from the same backend Docker image with Docker command `node dist/worker.js` (after migrations have run once), and make sure it shares Postgres, Redis, ML, and upload storage. Keep the default single-service setup unless you need this; a free worker cannot receive traffic but does not need to.

### Other notes

- **Prisma migrations:** always use `prisma migrate deploy` (automatic on container start). Do not run `db:reset` or `db:seed` against production. Never run `db:seed` on a database with real users/tickets; it truncates everything.
- **LLM is optional:** with `LLM_PROVIDER=none`, the assistant still retrieves from your knowledge base and returns extractive cited answers, and ticket replies use a heuristic draft. To enable an LLM later, set `LLM_PROVIDER` to `openai` or `anthropic` plus `LLM_API_KEY` (and optionally `LLM_MODEL`, `LLM_BASE_URL`) on `relay-api`. The API boots even if the LLM key is missing, but features needing it will fall back or fail gracefully; check `/api/v1/health`'s `llm` field.
- **No public sign-up restrictions:** anyone who can reach the site can register a `USER` account, which is intended. The first ADMIN must be created through `db:bootstrap`.
- **ML service is unauthenticated:** its `/v1/analyze` and `/v1/embed` endpoints are on the public Render URL so the backend can call them. Do not put secrets in text sent to it; if you need it private, use a paid private service and adjust `ML_SERVICE_URL`.
- **Secrets rotation:** rotate `JWT_SECRET` to invalidate all sessions, rotate DB/Redis credentials in Render, and rotate the Google client secret/SMTP password if exposed. Environment changes restart Render services.
- **Backups:** Render free Postgres has no backups. On a paid database, enable/verify backups before launch.

---

## 12. Troubleshooting quick reference

| Symptom | Likely cause / fix |
|---|---|
| Frontend loads but API calls 404/502 | `API_URL` wrong or points to old backend URL, or frontend not rebuilt after changing it. Also confirm Render backend is awake and `https://<API_HOST>/api/v1/health` works. |
| Login succeeds but next request says unauthenticated | `COOKIE_SECURE` mismatch, frontend accessed via a different host (preview vs production), or calling the Render hostname directly instead of the Vercel domain. Keep `COOKIE_SECURE=true` and use HTTPS on `<VERCEL_URL>`. |
| Backend health 503 | Postgres or Redis unreachable. Check Render service status and that `DATABASE_URL`/`REDIS_URL` are the internal URLs from the Blueprint. |
| Health 200 but `ml:false` | ML asleep/crashed or `ML_SERVICE_URL` wrong. Open `<ML_HOST>/health`; on free tier wait for wake-up; check ML logs for OOM/model load failures. |
| Tickets stay `PENDING` or go to `FAILED` / General | Workers not running (`RUN_WORKERS` must not be literally `false` unless a separate worker service is running), Redis misconfigured, or ML unreachable/timing out. Check `relay-api` logs for triage errors. |
| Clicking **Continue with Google** shows `{"error":{"code":"UNAUTHORIZED","message":"Sign in to continue"}}` (or URL contains `/api/v1/auth/%09https...`) | A leading tab/space in Render's `FRONTEND_URL` made Express send `Location: %09https://...`; the browser resolved it as a relative `/api/v1/auth/...` path. The backend now trims env values and builds absolute redirects with the URL parser, and unknown API paths return 404 instead of 401. Redeploy `relay-api` and re-save `FRONTEND_URL=https://relay-ai-beta.vercel.app`. If `/api/v1/auth/providers` still returns `{"google":false}`, set the Google credentials as well. |
| Google `redirect_uri_mismatch` (Render logs show `Google token exchange failed` with `googleError: "redirect_uri_mismatch"`) | Console redirect URI must exactly equal `GOOGLE_REDIRECT_URI`: `https://relay-ai-beta.vercel.app/api/v1/auth/google/callback` for the current deployment (`https://<VERCEL_URL>/api/v1/auth/google/callback` generally). Check scheme, host, path, trailing slash and `http` vs `https`. |
| Google login returns to login with `google_state` | Callback host differs from start host, state cookie blocked, or flow took >10 minutes. Use production Vercel domain and allow cookies. |
| Google button says not configured / clicking returns `google_unconfigured` | Set both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (no blank/whitespace values) on `relay-api`, save, wait for the restart, and confirm `https://<VERCEL_URL>/api/v1/auth/providers` returns `{"google":true}`. |
| Google login returns to login with `google_failed` | Check `relay-api` logs for `Google token exchange failed` and Google's error code, or for `Google sign-in callback failed` (expired/invalid token, unverified email, deactivated account, or database error). |
| Forgot password returns 503 `EMAIL_UNAVAILABLE` | Expected when SMTP is not configured in production. Add `SMTP_HOST`, credentials, and `SMTP_FROM` on `relay-api`. |
| Migration fails mentioning `vector` | Ensure `CREATE EXTENSION IF NOT EXISTS vector;` succeeds as the database owner (Render Postgres 13+ supports pgvector), then redeploy. |
| Knowledge upload fails or document `FAILED` | Check file type/size, `UPLOAD_DIR` writable and persistent, ML reachable for embeddings, and worker running. Supported upload types are `.pdf`, `.txt`, `.md`, and `.markdown` only. |
| Admin account missing | Run `npm run db:bootstrap` with `BOOTSTRAP_ADMIN_*` against the Render external `DATABASE_URL` (section 5). |
