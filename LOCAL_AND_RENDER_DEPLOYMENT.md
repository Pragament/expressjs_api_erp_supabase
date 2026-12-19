# Local TypeScript setup and Render Free deployment

Updated 15 December 2026. This guide deploys **only the student SSO API**; Slide Studio, HTML Studio and Sheet Studio remain GitHub Pages clients. The code/configuration is prepared; a Render service, DNS record and target-database migration have not been created/applied by these repository changes.

> **Schools without a database URL:** with migrations 008 and 009, each school needs only its Supabase URL and publishable key in `schools.json`, and Render needs no database setting. See [Schools without a database URL](README.md#schools-without-a-database-url). The steps below are for the `DATABASE_URL` setup, which still works.

## 1. Required values

Use the existing shared school Supabase project with Ledger's `public.students` directory (`id`, `school_id`, `admission_number`, `phone`, `name`, `status`). The required shared/Ledger migrations must already exist. Do not install test mock schemas or run every old SQL file alphabetically.

Prepare privately:

| Value | Where it comes from |
| --- | --- |
| `SUPABASE_URL` | The intended project's HTTPS origin |
| `SCHOOL_ID` | The intended existing `public.schools.id` UUID; not the student admission number |
| `PHONE_DEFAULT_COUNTRY` | School-confirmed country code, such as `IN`; do not guess |
| Administrative `DATABASE_URL` | Supabase direct/session-pooler connection for migrations and phone preparation |
| Runtime `DATABASE_URL` | Same database using the restricted `technikh_sso_runtime` role after migration |
| `SESSION_ENCRYPTION_KEY` | Random 32-byte base64 value generated below; persist it across restarts/replicas |

No Supabase public browser key, service-role key, SMTP service or OTP provider is required for this record-match flow. Database credentials and session secrets never belong in the GitHub Pages build or in Git.

## 2. Install and build locally

Install Node.js **24** and npm. From this repository:

```sh
cd student-sso-backend
npm ci
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Copy the generated secret into `.env`, then fill the other placeholders. For local development:

```dotenv
NODE_ENV=development
PORT=3001
SSO_PUBLIC_URL=http://localhost:3001
ALLOWED_ORIGINS=http://localhost:5173,http://localhost:5174,http://localhost:5175
TRUST_PROXY_HOPS=0
DATABASE_SSL=true
```

Use `DATABASE_SSL=true` for Supabase, even during local development. The URL must not contain `sslmode`/other SSL query parameters; the pool explicitly verifies TLS certificates. If required, supply the project's trusted CA through `NODE_EXTRA_CA_CERTS`. Set false only for a genuinely local development PostgreSQL instance.

```sh
npm run typecheck
npm run build
```

`src/*.ts` compiles into `dist/*.js` using strict TypeScript and Node ESM. `dist/` is generated and ignored by Git. The framework-free `client/student-sso.js` stays JavaScript so all three static apps can use it without adding a TypeScript build requirement.

## 3. Apply database migrations once

Temporarily set `.env`'s `DATABASE_URL` to an **administrative** connection for the intended database. Confirm project/school values before running:

```sh
CONFIRM_TEST_DATA_RESET=true npm run migrate
```

PowerShell equivalent:

```powershell
$env:CONFIRM_TEST_DATA_RESET = "true"
npm run migrate
Remove-Item Env:CONFIRM_TEST_DATA_RESET
```

This is an explicit **test-data cutover**:

- Creates private session/rate-limit tables and backend-only functions.
- Adds the canonical phone companion column and school/student UUID constraints.
- Clears old SSO sessions and **deletes existing Slide Studio test cloud rows/old share links** to replace admission-based ownership.
- Revokes old public credential-verification and Slide Studio cloud RPC grants.
- Does not delete student directory rows, staff/Auth records or Ledger financial records.

The runner applies migrations once with checksums, a lock and one transaction. On failure it rolls back. Keep the migration files unchanged after application; use a new migration for future changes. Other apps using old quiz RPCs must be updated or disabled during the coordinated cutover. This process cannot reconstruct discarded test cloud work.

Prepare canonical phones using the same confirmed country:

```sh
npm run normalize:phones
npm run normalize:phones -- --apply
```

The first command is dry-run. Both print counts only. Apply keeps original `phone` text and stores valid full E.164 values in `phone_e164`; malformed/ambiguous contacts remain NULL and cannot authenticate. During apply, the administrative command transactionally disables/restores only the named Ledger staff-context trigger, retaining other validation/RLS. Use a short maintenance window; the table is locked until commit. Contact edits through a writer not yet integrated with canonical normalization require this trusted preparation again.

Migration 002 creates `technikh_sso_runtime` with NOLOGIN if absent. Privately provision a strong password and LOGIN permission for that role through the administrator. Do not commit the password or grant this role administrator/BYPASSRLS/table-owner rights. The migration already grants private function execution and session/rate-limit access. Configure its Supabase connection URL using the project's direct/session-pooler connection format; URL-encode the password. Switch `.env` back to that restricted runtime URL before starting the API.

Use a direct or **session-mode** pooler reachable from the chosen host. Do not assume the project's direct host is reachable from every network; Supabase's connection panel provides the project's pooler settings. Keep at most the configured five backend pool connections; replicas share the same persistent database session store.

## 4. Run the backend and Slide Studio locally

Backend, from `student-sso-backend`:

```sh
npm run dev
```

This runs `src/server.ts` through `tsx` with watch mode, loading `.env` if present. For the compiled version:

```sh
npm run build
npm start
```

Check liveness:

```sh
curl http://localhost:3001/healthz
```

Expected: `{"ok":true}`. Startup also checks the private session table and identity lookup function. API requests require an allowed browser Origin; a missing Origin can correctly return 403 even if `/healthz` succeeds.

In another terminal at the repository root, create `.env.local`:

```dotenv
VITE_STUDENT_SSO_URL=http://localhost:3001
```

Then:

```sh
npm ci
npm run dev -- --host 127.0.0.1
```

Open **`http://localhost:5173`**. Use `localhost` consistently in client/API URLs and allowed origins; different ports are fine. Do not mix `localhost` and `127.0.0.1` for cookie sharing. Sign in with a synthetic student whose authoritative directory row is active and has a prepared canonical phone. Create a presentation, save to cloud, reopen it and test sharing/sign-out. Guest editing remains available if the API is stopped.

## 5. Run checks

From `student-sso-backend`:

```sh
npm run typecheck
npm test
npx playwright install --with-deps chrome
npm run test:browser
```

Tests build and run the emitted JavaScript, use real PostgreSQL/PGlite migrations and synthetic data, and verify Chrome SSO across three origins. They do not contact or mutate the school project. From the repository root, `npm test`, `npm run test:e2e` and `npm run test:pwa` cover the static client and offline build.

## 6. Deploy a Render Free web service

Commit/push the completed changes so Render can access the backend on your chosen branch. In Render, create a **Web Service**, connect that repository, and enter:

| Setting | Value |
| --- | --- |
| Name | `technikh-student-sso` |
| Language/runtime | Node |
| Root directory | `student-sso-backend` |
| Instance type | **Free** |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm run start:production` |
| Health check | `/healthz` |
| Node version | `24` (`NODE_VERSION`) |
| Auto-deploy | Initially off; enable when ready |

The TypeScript compiler is a development dependency, so the build must include dev dependencies even when `NODE_ENV=production`. Runtime executes the compiled `dist/server.js`; it does not need tsx. The server honors Render's injected `PORT`. Do not hard-code `PORT=3001` in the Render environment. Express listens on all interfaces.

Alternatively use **New → Blueprint** with this repository and set its Blueprint file path to **`student-sso-backend/render.yaml`**. That file specifies `plan: free`, the root/build/start/health settings and the custom domain. It is not the repository-root `render.yaml`; select the custom path during setup. See [Render's Blueprint documentation](https://render.com/docs/blueprint-spec).

### Environment variables on Render

```dotenv
NODE_ENV=production
NODE_VERSION=24
SSO_PUBLIC_URL=https://sso.technikh.com
ALLOWED_ORIGINS=https://slidestudio.technikh.com,https://htmlstudio.technikh.com,https://sheetstudio.technikh.com
DATABASE_SSL=true
TRUST_PROXY_HOPS=1
SUPABASE_URL=https://YOUR_PROJECT.supabase.co
SCHOOL_ID=<existing school UUID>
PHONE_DEFAULT_COUNTRY=<confirmed region>
DATABASE_URL=<restricted runtime PostgreSQL connection>
SESSION_ENCRYPTION_KEY=<same generated 32-byte base64 secret>
SESSION_HOURS=8
SLIDESTUDIO_RPC=slide_studio_student_action
```

Verify the actual trusted proxy chain; `1` assumes one trusted Render ingress proxy. Leave HTML/Sheet cloud function settings empty until their compatible private functions are implemented. Their clients can still use shared identity restoration.

Keep migrations and normalization as **local administrative commands** from section 3. Do not add them to the build/start command or configure a paid pre-deploy job. Do not put the administrative database URL or `CONFIRM_TEST_DATA_RESET=true` into the running service. A cold restart must never reset cloud data.

Keep **Supabase** for persistent student data, sessions, limits and cloud documents. Do not add Render Postgres or depend on files written to the free service. The included Dockerfile is an alternative multi-stage TypeScript build; the blueprint uses the simpler native Node runtime.

## 7. Add the SSO custom domain and update clients

1. In the Render service's custom-domain settings, add `sso.technikh.com` if not already added by the blueprint.
2. At your DNS provider, create the exact CNAME/record requested by Render, pointing this **SSO subdomain** at the new service's `onrender.com` hostname. Keep the three existing GitHub Pages domain records unchanged.
3. Wait for Render to verify DNS and issue its TLS certificate. Free web services support custom domains and managed TLS.
4. Verify `https://sso.technikh.com/healthz` returns `{"ok":true}`.
5. Build/deploy Slide Studio with `VITE_STUDENT_SSO_URL=https://sso.technikh.com` (also its default). Configure the same API URL in the other two apps when integrating their adapter.

The `*.onrender.com` service URL is useful for a liveness check, but it is **not the production browser SSO endpoint**: using a different parent domain would make the cookie requests cross-site. The current production config deliberately requires an HTTPS `*.technikh.com` public URL. Merely hosting the apps against the same Supabase database does not share their browser login.

Smoke test with synthetic data: sign in on Slide Studio; restore the session in integrated HTML/Sheet clients without re-entering credentials; save/load a Slide Studio deck; open its shared QR link anonymously; revoke it; sign out and confirm other apps reject their next authenticated request. Changing the student's canonical phone/admission/status should also invalidate old sessions. HTML/Sheet cloud saves need their own implemented private functions; do not point them at Slide Studio's table.

## 8. Render Free behavior and troubleshooting

Render Free sleeps after **15 minutes** without inbound traffic. Its next wake-up takes **about one minute**. The shared browser adapter allows up to **90 seconds** per request for this cold start; it safely reports non-JSON startup pages and never automatically retries a cloud write. If a save times out, reload/check the cloud version before retrying because it may already have committed. See [Render Free limits](https://render.com/docs/free).

The free workspace allowance currently includes 750 instance hours/month shared across free services; bandwidth/build limits also apply. Treat this as a testing/hobby deployment with cold starts, not an uptime guarantee. Render explicitly recommends paid instances for production applications. There is no keep-alive automation in this repository.

| Symptom | Check |
| --- | --- |
| `tsc` missing during build | Use the exact build command with `--include=dev` |
| Service cannot start | Required env values, private migrations, runtime-role grants, database TLS/reachability and school UUID |
| First sign-in is slow | Wait for the free instance to wake; retry once if the UI reports startup unavailable |
| Health works but app gets 403 | Exact Origin allowlist, HTTPS/proxy detection and client API URL |
| Repeated 401 after signing in | Active directory row, canonical phone, shared HTTPS custom domain, cookie settings, same secret across replicas |
| Sign-in works but cloud returns 503 | App-specific private function configuration and migration/grants |
| Canonical phone is NULL | Fix the original contact and run trusted preparation; never fall back to last-digit matching |
| Session disappears after deployment | Keep the same encryption secret and PostgreSQL store; secret rotation deliberately invalidates sessions |

Free service files are ephemeral. This backend's session/cloud state remains in Supabase and survives a Render restart. Do not store SQLite sessions or uploaded decks on the Render filesystem.

## 9. Future updates

After changing TypeScript source, run typecheck/tests, push the reviewed commit, and deploy the latest commit in Render. Run new database migrations separately with the administrative connection when required. Never edit already-applied migration files or automatically rerun the one-time reset during deploy. GitHub Actions checks the backend independently of the static GitHub Pages deployment.
