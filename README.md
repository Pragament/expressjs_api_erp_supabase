# Technikh student SSO

TypeScript Express backend for Slide Studio, HTML Studio and Sheet Studio under `*.technikh.com`. Deploy at **`https://sso.technikh.com`**, separately from GitHub Pages. This code uses the Ledger's authoritative `public.students` table, not the legacy quiz roster RPC.

The client and server are implemented. No live database migration, DNS change or backend deployment has been performed. HTML/Sheet clients must copy the reusable adapter and supply compatible private cloud functions; this repository implements the Slide Studio client/cloud contract.

For exact commands, see [Local setup and Render Free deployment](LOCAL_AND_RENDER_DEPLOYMENT.md). The service uses strict TypeScript, emits `dist/*.js`, and the Render blueprint selects the free plan.

## Verification and sessions

- Login compares trimmed admission text and full canonical E.164 phone against one active student in the configured school. Leading zeroes/case/punctuation are preserved. Phone parsing uses `libphonenumber-js/max` with the school's explicitly configured country; extensions/multiple numbers are rejected. There is no last-ten-digit fallback.
- Identity lookups use private PostgreSQL functions, callable only by the backend role. Browser roles cannot read the directory or call these functions. Existing Ledger/Diary staff policies remain unchanged.
- A random HttpOnly session cookie is stored on the SSO host only (`__Host-technikh-student`, Secure, SameSite=Lax, Path=/). All three clients fetch that same host with `credentials: 'include'`, allowing shared sign-in without copying browser storage. See [MDN cookie prefixes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie#cookie_prefixes).
- Sessions contain internal UUID identity, school, project, an HMAC credential fingerprint, CSRF and expiry, encrypted with AES-256-GCM. No raw phone/admission is stored in the session. The database stores a hash of the opaque cookie.
- Every authenticated request rechecks active membership and the fingerprint. Canonical phone/admission changes, deactivation/deletion or expiry invalidate the session. Logout revokes this browser's session across connected apps; other browser profiles have separate sessions.
- HTTP session metadata includes only name, expiry, CSRF and an opaque `accountKey`. This HMAC-derived account identifier prevents a local deck from overwriting another signed-in student's cloud association without exposing their database UUID/admission.
- This is record matching, not SMS possession verification. It grants no Ledger staff or financial permissions and creates no Supabase Auth user/JWT.

## Local setup and migration

Requires Node 24+, the Ledger/shared school schema through migration 09, and one intended school/project. Do not run all Ledger SQL alphabetically or install its test mocks into a real project. The source schema has `students.id`, `school_id`, `admission_number`, `phone`, `name`, `status`. Confirm actual target constraints before migration.

```sh
cd student-sso-backend
npm ci
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Configure `.env` with:

| Setting | Meaning |
| --- | --- |
| `SUPABASE_URL` | Fixed project's HTTPS origin, used to bind sessions to this project |
| `SCHOOL_ID` | Existing `public.schools.id` UUID: the `id` from that school's own Supabase (`select id, name from public.schools;` in its SQL Editor), not the school PIN; never taken from browser payload |
| `PHONE_DEFAULT_COUNTRY` | Confirmed two-letter school phone region, e.g. `IN`; no guessed default |
| `DATABASE_URL` | Server-only PostgreSQL direct/session-pooler URL; use an admin for maintenance/migration and the restricted role for runtime |
| `DATABASE_SSL` | `true` in production; verifies certificates. Use `NODE_EXTRA_CA_CERTS` if the project requires a trusted CA. Do not add SSL query parameters to the URL or disable verification |
| `SESSION_ENCRYPTION_KEY` | Generated 32-byte base64 secret, same across replicas; never a `VITE_` variable |
| `SSO_PUBLIC_URL` | Local API origin during development; HTTPS `*.technikh.com` in production |
| `ALLOWED_ORIGINS` | Exact allowed client origins; no wildcard |
| `TRUST_PROXY_HOPS` | Exact trusted ingress proxy count: 0 locally; verify the deployment value |

Schools listed in `SCHOOLS_FILE` can use only their public publishable (anon) key instead of a database URL: see [Schools without a database URL](#schools-without-a-database-url). A service-role key or JWT signing key is never needed, and the server refuses one.

Existing data is disposable test data. The migration runner applies each SQL file once with checksums in one transaction and an advisory lock. It requires explicit acknowledgment of the test cloud reset:

```sh
# Administrative DATABASE_URL; set this acknowledgment in the local shell, not the deployed runtime.
CONFIRM_TEST_DATA_RESET=true npm run migrate
```

Migrations:

1. `sql/001_sessions.sql`: private encrypted sessions and shared rate-limit buckets.
2. `sql/002_student_identity.sql`: nullable `students.phone_e164`, shape constraint, school/UUID uniqueness, private lookups, phone-change invalidation trigger, runtime role/grants/policies; clears old SSO sessions.
3. `sql/003_slide_studio_uuid_cloud.sql`: **deletes Slide Studio test cloud rows and invalidates their old share URLs**, changes ownership to school/student UUIDs, installs private validated CRUD/sharing functions, revokes old public credential-verification/write/read RPC grants if present.

The migrations do not delete students, financial records, staff/Auth accounts or other application tables. Canonical phone is initially NULL and cannot verify until normalized. Inventory any other quiz apps calling the old public functions before cutover: those clients need updating or their student login must be disabled. Do not reapply historical public-RPC migrations after this migration.

Prepare canonical phone data, using the same confirmed region as login:

```sh
# Administrative DATABASE_URL; dry-run prints counts only, no personal values.
npm run normalize:phones
npm run normalize:phones -- --apply
```

The command updates only the configured school's `phone_e164`, keeps `phone` intact, and sets invalid/ambiguous numbers to NULL. It needs an administrative connection because existing Ledger write triggers require authenticated staff context even on maintenance writes. On apply it transactionally disables **only** `trg_students_ledger_context` if present/enabled, restores its exact original mode before commit, and rolls back all changes/trigger state on failure. This takes a table lock: use a short maintenance window. Other validation triggers and RLS are retained. Dry-run makes no changes.

All directory writers/importers must normalize new registered contacts through a trusted path. A raw `phone` update clears `phone_e164`, so a stale phone cannot continue authenticating. Until the Ledger's separate writers are integrated, rerun the administrative normalizer after reviewed contact edits. Do not make an unauthenticated student endpoint update directory contacts.

Migration 002 creates `technikh_sso_runtime` as NOLOGIN when missing. Privately provision its password and LOGIN permission through the administrator, then use that role's `DATABASE_URL` at runtime. It has private function execution and session/rate-limit access, no direct student/document reads. Do not make it the owner of functions/tables, grant it admin/BYPASSRLS, or expose the private schema through Data API. Use a controlled migration owner and follow [PostgreSQL definer-function guidance](https://www.postgresql.org/docs/current/sql-createfunction.html#SQL-CREATEFUNCTION-SECURITY).

```sh
npm run dev
```

Local frontends must all use `localhost` (or all `127.0.0.1`), on different ports. Set the frontend `.env.local` to `VITE_STUDENT_SSO_URL=http://localhost:3001` and restart Vite. The development cookie is separate/non-Secure; production requires HTTPS.

## One SSO for all schools (school PIN)

Each school has its own Supabase project. One SSO deployment can serve all of them:

1. **First sign-in:** the student enters the **school PIN**, their admission number and their phone. The browser sends all three to `POST /api/auth/login` (`{admission, phone, pin}`). Schools without a database URL also ask for a [class PIN or a password](#student-sign-in-class-pin-or-own-password).
2. The server asks the PIN service (`PIN_SERVICE_URL`, the one the Ledger uses) which project the PIN belongs to. Then it **matches that project against `SCHOOLS_FILE`**. A PIN only *selects* a school that is already configured on the server. A PIN record that points anywhere else is rejected the same way as a wrong PIN (`SCHOOL_PIN_REJECTED`), so a PIN can never make the server connect to an unknown database.
3. The student is checked in **that school's** database through its `technikh_sso_runtime` role. The encrypted session records the project and school, and is stored in the **central** session database (`SESSION_DATABASE_URL`).
4. After that, no PIN is needed. The cookie restores the session in every app, and cloud actions go to the session's school database. A session ends if its school is removed from `SCHOOLS_FILE`.

Guardrails:
- PIN answers are kept in memory: a found PIN until the server restarts, a wrong PIN for 5 minutes. At most 1000 of each are kept; the oldest goes first. Many sign-ins with the same PIN at the same moment share one call to the PIN service. The memory is empty after a restart, or after a free Render service sleeps.
- To change a school's PIN, register a new one: it works at once (within 5 minutes if someone tried it before it was registered). A deleted PIN, or a PIN moved to another project, keeps choosing its old school until the server restarts. A PIN only chooses the school: students still need their own sign-in details.
- The app looks a PIN up in the PIN service once per device, keeps the answer with no expiry, and sends the school's address with the PIN at every sign-in (`school` in `/api/auth/login`, `/api/auth/password` and `/api/students/verify`). The server uses it only if that address is in `SCHOOLS_FILE`, with its own key from that file, and then makes no PIN call, also after a restart or sleep. Any other address is ignored and the PIN is looked up. A device needs the PIN service only until its first successful sign-in with a PIN. Share links and parent reports still use the PIN.
- To stop a school that uses this server at once, remove it from `SCHOOLS_FILE`. Deleting a PIN does not stop devices that already saved the address.
- PINs that need a call to the PIN service are limited to 10 per IP per 15 minutes, on top of the existing login limits.
- If the PIN service is down, waking up, rate limited or returns an error, a PIN already in memory keeps working. Any other PIN gets a retryable `503 PIN_SERVICE_UNAVAILABLE`, never "wrong PIN".
- In multi-school mode, share links carry the school PIN (`?pin=…&id=…#share=<token>`). `POST /api/apps/slidestudio/share` with `action: 'share'` needs `{action, id, pin}`, and the PIN must belong to the signed-in student's own school (else 400 `SCHOOL_PIN_MISMATCH`). `POST /api/shared/slidestudio/read` needs `{id, token, pin}` and picks the school from the PIN exactly like sign-in. `unshare` needs no PIN.

Setup:
```bash
cp schools.example.json schools.json && chmod 600 schools.json   # one entry per school; gitignored
# .env: SCHOOLS_FILE=./schools.json, SESSION_DATABASE_URL=<central runtime URL>
npm run migrate -- --sessions-only   # with DATABASE_URL = central database admin URL
npm run migrate                      # once per school, with that school's admin DATABASE_URL (001–004)
npm run normalize:phones -- --apply  # once per school, with SCHOOL_ID/PHONE_DEFAULT_COUNTRY for that school
```
Each school's database needs migrations 001–004 and the `technikh_sso_runtime` role. If one school's database is unreachable at startup, that school is logged (by name, never by URL) and the others keep working. Without `SCHOOLS_FILE`, the server runs in the original single-school mode and nothing changes.

## Schools without a database URL

A school in `SCHOOLS_FILE` needs only two values:

```json
{"schools":[{"supabaseUrl":"https://PROJECT.supabase.co","publishableKey":"sb_publishable_..."}]}
```

| Field | Without `databaseUrl` | With `databaseUrl` (unchanged) |
| --- | --- | --- |
| `supabaseUrl` | required | required |
| `publishableKey` (or `anonKey`) | required; a secret/service_role key is refused | ignored |
| `name` | optional; students see it after sign-in, default is the project hostname | optional |
| `schoolId` | optional; set it only to admit one school of a project that holds several. Leave it out otherwise | required |
| `phoneCountry` | optional, default `IN`; used for numbers typed without `+country` | required |

`schoolId`, when set, must be the `id` from that school's own Supabase (`select id, name from public.schools;` in its SQL Editor), not the school PIN and not the project ref. The PIN is never put in `SCHOOLS_FILE`: the PIN service maps it to the project. A wrong value stops the server at startup with a message naming the file, entry and project.

If no school has a `databaseUrl`, do not set `SESSION_DATABASE_URL`, `DATABASE_URL` or `DATABASE_SSL`. The server never connects to PostgreSQL. Both kinds of school can be in one file; `SESSION_DATABASE_URL` and `DATABASE_SSL=true` are then still required for the old kind.

**Set up the school's project once**, as its administrator. Run Ledger migration `14_student_section_enrollments.sql`, then SSO migrations 001 → 009 in order: either `npm run migrate` from your own computer with the administrative `DATABASE_URL`, or paste each file into the Supabase SQL Editor. Use one way per project: files run in the SQL Editor are not recorded for `npm run migrate`. A project that already has 001–007 needs only 008 and 009, together: 008 alone still allows admission number + phone. Then a Ledger admin creates the class PINs (Ledger → Student Directory → Student sign-in); until then nobody in that school can sign in. `normalize:phones` is not needed: when `phone_e164` is empty, sign-in compares the complete registered `phone`.

### Student sign-in: class PIN or own password

The school PIN still chooses the school. After it, a student uses one of these:

| Method | Needs |
| --- | --- |
| Class PIN | 6-digit class PIN + admission number + phone |
| Own password | admission number + password |
| Set, change or reset the password | class PIN + admission number + phone + new password. This also signs in |

- A Ledger admin creates a class PIN for a class section with an expiry (at most 30 days) and can revoke it. Only a keyed hash is stored, so the PIN is shown once. Each section has one working PIN: a new one replaces the old.
- Revoking a PIN signs out the students who used it. Expiry and replacement do not.
- Every student without a password counts as "must reset", including new and imported ones. An admin can flag anyone. A flagged student cannot use a password until they set a new one with a class PIN; class PIN sign-in still works.
- Passwords are 8 characters to 72 bytes, not the admission number or phone, stored with bcrypt. Setting a password ends that student's other sessions.
- A wrong, expired or revoked PIN, a wrong password, admission number or phone, and a flagged password all give the same message.
- Each sign-in and password change is recorded with time, method and section. Admins see everyone's; students see their own.
- Students are matched to a section by Ledger's section enrollments, or by the class and section on the student record if they have none.

Admission number + phone alone no longer works for these schools. Schools with a `databaseUrl` keep it, without class PINs and passwords.

How it works (`sql/008_student_rpc_sessions.sql` and `sql/009_class_pins_passwords.sql`):

- The anon key is public, so the database enforces every rule itself. Only `anon` may call these functions, except `student_access_admin`, which is for signed-in Ledger admins:

| Function | Does |
| --- | --- |
| `verify_student_class_pin(admission_no, phone, class_pin)` | `{"success":true,"token"}`, `{"success":false}`, or `{"success":false,"locked":true}` |
| `verify_student_password(admission_no, password)` | The same answers |
| `set_student_password(admission_no, phone, class_pin, new_password)` | The same answers, and clears the flag |
| `student_login_history(session_token)` | The student's own latest 100 sign-ins and password changes |
| `student_access_admin(action, payload)` | Ledger admins: create, list and revoke class PINs, flag students, read all history |
| `student_session(session_token)` | The signed-in student's name and IDs and whether a password must be set, or null |
| `student_app_action(session_token, app, action, payload)` | Slide Studio, HTML Studio, LevelUp and Studio activities |
| `student_share_action(session_token, action, presentation_id)` | Share or unshare a presentation |
| `student_shared_presentation(presentation_id, share_token)` | Open a share link (no sign-in) |
| `student_sign_out(session_token)` | Deletes the session |

- 5 wrong tries for one admission number lock that method for 15 minutes; setting a password shares the class PIN limit. 100 wrong tries with one class PIN lock that PIN for 15 minutes, for the whole class; own passwords keep working, and a new PIN works at once. Unknown admission numbers behave the same, so nothing shows whether a student exists. Failures are forgotten 15 minutes after the last one, or after a successful sign-in.
- The school's project stores only a SHA-256 hash of each session token. A session lasts up to 8 hours (a shorter `SESSION_HOURS` applies; a longer one does not) and ends on sign-out or when the student's phone, admission number or status changes.
- The browser gets the same HttpOnly cookie as before. Here it holds the encrypted school, CSRF token and session token, so all apps still share one sign-in and no central session database is needed.
- `anon` cannot read any student table. Ledger staff and LevelUp teachers keep their existing row-level-security access as `authenticated`.

Limits to know about: anyone who knows an admission number can lock it for 15 minutes by typing wrong details. The per-IP, PIN and cloud request limits are in server memory in this mode, so they restart with the server and do not cover direct calls to Supabase. Moving a school from `databaseUrl` to a key signs its students out once; their saved work stays linked.

On Render: upload `schools.json` as a Secret File and set `SCHOOLS_FILE=/etc/secrets/schools.json`. Keep `SESSION_ENCRYPTION_KEY`, `SSO_PUBLIC_URL`, `ALLOWED_ORIGINS` and `TRUST_PROXY_HOPS`. The `*_RPC` settings are not used for these schools.

## Turning the shared sign-in on or off for a school

The PIN record's config JSON (Config Manager) can hold an `sso` setting. The apps read it; this server does not.

| Setting | Result |
|---|---|
| missing, or `"sso": false` | Off for every app. |
| `"sso": true` | On for every app: students sign in through this server, once for all apps. |
| `"sso": {"levelup": true}` | On for that app only. App names: `levelup`, `htmlstudio`, `slidestudio`, `librarytracker`. |

Only the exact value `true` turns it on. If this server is down, an app with it on does not switch to direct sign-in. With it off, the app signs in directly to the school's own Supabase with the public key from the PIN record.

- The student fills in the same form, but signs in separately in each app and each browser tab.
- The school's database still checks the class PIN or password, limits wrong tries and ends sessions (migrations 008 and 009). It also needs the migrations of the apps it uses: 010, 012 and 020 for LevelUp, 013 for Library.
- The session token is in that tab's `sessionStorage`, where a script bug in the app could read it. The shared server keeps it in a cookie that scripts cannot read, so on is the safer choice.
- LevelUp parent report links need this server.
- Devices keep the PIN answer with no expiry. A changed setting reaches them only with a new PIN.
- Turning it off or on changes the student's account key, so the next save of a project that is already open makes a new copy.
- **A school that uses this server needs `"sso": true` in its PIN record before the apps are updated.** Without it, its students sign in directly.
- **Off is the default, so PIN records must be approved by someone trusted.** With it off, a false record could send a student's details to someone else's project.

## Frontend integration

Slide Studio uses `src/lib/studentCloud.js`, which imports the shared adapter in `client/student-sso.js`. The "set or change my password" form is `client/student-password.js`; copy both files together. Other apps can copy that dependency-free adapter:

```js
const sso = createStudentSso({baseUrl: 'https://sso.technikh.com', appId: 'htmlstudio'});
const session = await sso.restore(); // startup + window focus; HTTP 401 means guest
const signed = await sso.loginWithClassPin({admission, phone, classPin, pin}); // clear these fields afterward
// or: await sso.loginWithPassword({admission, password, pin});
if (signed.mustSetPassword) openPasswordDialog({sso, pin, onSignedIn}); // from student-password.js
const saved = await sso.action('save', {id, expected_version: null, document});
await sso.logout();
```

Keep CSRF/account metadata only in memory, local guest editing independent, and cloud errors recoverable. Do not resend stored phone credentials, trust browser owner IDs or silently retry ambiguous writes. Clear account-specific UI on HTTP 401 and ignore results from superseded accounts. Opening a cloud deck creates a local copy. Cloud associations use opaque accounts; old admission-based associations automatically save as fresh cloud copies.

| Endpoint | Contract |
| --- | --- |
| `GET /healthz` | Liveness; startup checks database/session and identity prerequisites |
| `POST /api/students/verify` | `{admissionNumber,phoneNumber}` → name-only verification, no session cookie; mismatch HTTP 200 with `success:false` |
| `POST /api/auth/login` | `{method:'class_pin',admission,phone,classPin,pin}` or `{method:'password',admission,password,pin}` → shared cookie and safe metadata; mismatch HTTP 401. Schools with a `databaseUrl` need only `{admission,phone,pin}` |
| `POST /api/auth/password` | `{admission,phone,classPin,newPassword,pin}` → sets the password and signs in (schools without a `databaseUrl`) |
| `GET /api/auth/history` | The student's own sign-ins and password changes (same schools) |
| `GET /api/auth/session` | Restore safe metadata; every call rechecks authoritative student |
| `POST /api/auth/logout` | Cookie + CSRF + JSON `{}`; server-side revocation |
| `POST /api/apps/:app/action` | Cookie + CSRF + `{action,payload}`; list/load/save through private UUID-bound function |
| `POST /api/apps/slidestudio/share` | Cookie + CSRF + `{action:'share'|'unshare',id}` |
| `POST /api/shared/slidestudio/read` | Anonymous `{id,token}` read-only access; excludes speaking notes |
| `POST /api/shared/levelup/report` | Anonymous `{pin,token}` → one shared LevelUp report (migration 011). Every failure is 404 `Link not valid`; 10 wrong tries per IP in 10 minutes → 429 |

All `/api` routes require an allowed Origin, use `Cache-Control:no-store`, and never return phone, UUID, raw SQL errors or a student row. Verify/login share rate limits. Malformed input is 400; denied origins/CSRF 403; expired sessions 401; conflicts 409; rate limits 429; service failure 503. Cloud documents are capped at 40 MB/500 slides by the database, with a 45 MB HTTP envelope. Hosting logs must redact authentication headers/cookies and request bodies. Do not cache API responses in service workers.

`SLIDESTUDIO_RPC` defaults to the private `slide_studio_student_action`. HTML/Sheet cloud functions are disabled until their compatible private functions are installed/configured. They must accept `(school UUID, student UUID, action text, payload jsonb)` and enforce ownership/active membership in the database. Identity/session restoration works for all three configured origins independently of cloud adapters.

Shared Slide Studio URLs are `present.html?id=<document UUID>#share=<revocable token>`. No phone, admission or school PIN is required. Share/revoke require an owner session; viewing needs only the token. The presenter uses the fixed configured SSO API and its no-referrer policy. Test cloud data/links from before this cutover are intentionally invalid.

## Deploy and verify

Build with `npm ci --include=dev && npm run build`. Deploy the folder with the included multi-stage Dockerfile or free-plan `render.yaml` (root directory `student-sso-backend` in this repository). Set production environment/secrets, custom domain `sso.technikh.com`, TLS, exact allowed origins and verified proxy hop count. Start with `npm run start:production`; run migrations/normalization separately with administrative credentials. Do not set the test-reset acknowledgment on runtime replicas. The three existing GitHub Pages domains continue hosting their static apps.

```sh
npm test
npx playwright install --with-deps chrome # when Chrome is not already available
npm run test:browser
```

Tests compile TypeScript and run the emitted JavaScript using synthetic students in actual PostgreSQL/PGlite tables/functions, including school/status/phone changes, privileges, UUID isolation, conflicts, token sharing, transactional Ledger-trigger maintenance and a real Chrome three-origin cookie login/logout test. Frontend tests cover local creation, SSO cloud flows, QR links and offline PWA behavior. They do not prove target DNS, credentials, migrations or deployment are live.

The [migration design](STUDENT_SSO_MINIMAL_MIGRATION_PLAN.md) records the architectural rationale. Its core implementation is now supplied here; applying it to the target database and updating the other apps remains deployment/integration work.

### LevelUp OMR paper results

For school databases using LevelUp paper quizzes, apply Ledger migration
`14_student_section_enrollments.sql` before SSO migration 006. Migration 006
runs after 005 and uses teacher-owned quiz assignments and layouts in the OMR
app. It adds paper results to the existing LevelUp result and response tables,
with separate score and maximum-score fields, and records retry-safe receipts.
The default marks are +3 correct, −1 wrong, and 0 skipped. Paper results are
scored at import and can be viewed in LevelUp reports and student history.
The existing online scoring rule continues to serve online quiz submissions.
The central sessions-only database uses only its normal session migration.

### LevelUp result report for students (migration 010)

Migration 010 adds the LevelUp action `result_report` with payload `{result_id}`. It returns one
`student_results` row with its answers, the questions the student was marked on (options, answer key and
subject), the paper marking scheme and the student's own class section. It is used by LevelUp
`report.html` in student mode. The row must match the session's school and student; a missing row, a bad id
and another student's row all return the same "Result not found." Apply it after 009 on each school
database (`npm run migrate`, or paste the file into the SQL Editor), then deploy this server.

### LevelUp parent share links (migration 011)

Teachers can send a parent a read-only link to one quiz report:
`report.html?pin=<school PIN>#share=<token>`. Apply `sql/011_levelup_parent_share.sql` after 006 (and after
009, or it creates `pgcrypto` in `extensions` itself). It does not need 010.

- `public.create_report_share(result_id)` (teacher sign-in, owner of the quiz) returns the token once: 32
  random bytes in base64url. Only its SHA-256 is stored in `student_sso_private.levelup_report_shares`. Links
  last 90 days. `public.revoke_report_shares(result_id)` stops every link for that result at once.
- Parents read through `POST /api/shared/levelup/report` only. The school PIN chooses the school, as at sign-in;
  the token is in the URL fragment, so it is never in a request line, server log or Referer. The database function
  `levelup_read_shared_report(token_hash)` is granted only to `technikh_sso_runtime`, so schools without a
  `databaseUrl` (publishable-key mode) cannot serve parent links yet: their links always say `Link not valid`.
- The parent sees the student's name, class section, quiz title, answers, answer key and marking. Not the phone,
  admission number, teacher, result id or any other student. A link also stops when the student leaves
  (status not `active`) or the quiz changes owner.
- Unknown, malformed, expired, revoked and other-school links, and a wrong PIN, all give the same
  `404 Link not valid`. 10 failures from one IP in 10 minutes give 429 for 10 minutes, on top of 120
  requests per minute per IP.

### Question tags (migration 012)

Migration 012 adds three optional text columns to `public.question_bank`: `chapter`, `topic` and `subtopic`.
The subject stays in `syllabus_tag`. Old rows and old CSV imports keep these columns empty. It also redefines
`result_report` from 010 (same signature, same checks, same grants) so each question also returns `chapter`,
`topic` and `subtopic`; students then see the same tag chips as teachers. Apply it after 010 on each school
database (`npm run migrate`, or paste the file into the SQL Editor), then deploy this server. It is safe to run
twice and stops with a clear message if 010 is missing. Number 011 is kept for the parent-share migration.

### LevelUp offline quizzes (migration 020)

Migration 020 lets a quiz in offline mode run on a PC without internet. Apply it after 005 (and after 006, 010 and 012
where they are used) on each school database (`npm run migrate`, or paste the file into the SQL Editor), then deploy this
server. It is safe to run twice. Numbers 015 to 019 belong to other open changes.

- `prepare {quiz_id}`, only for quizzes with `offline_mode`: fixes the student's questions or paper once and returns them
  without answers, with `start_salt`, `start_hash` (`sha256(start_salt + ':' + Start OTP)` in hex), `duration_minutes` and
  `server_now`. No time runs: a prepared student is not started, expired or in any report, and does not stop "release".
  A submitted quiz returns `{submitted:true}`, a closed one `{closed:true}`, and one that already runs online
  `{online:true}`. Once a student has a choice paper, its papers cannot be changed any more, as after a start.
- `submit {quiz_id, otp, answers, attachments, started_at, finished_at}` with the two times of the PC: a late upload is
  accepted, the Submit OTP is still checked, and sending it again is safe. The reply also has `same_answers`: false means
  that other answers, from another PC, were saved before. A closed choice quiz refuses until the teacher reopens it.
- `student_results` and `choice_attempts` get `started_at`, `finished_at`, `uploaded_at` and `late_minutes`, empty for every
  other result. Times that cannot be right (before `prepare`, in the future, longer than the quiz) are left empty; the
  answers still count. Teachers read them in `student_results`, and for choice quizzes with `choice_offline_times(quiz)`.
- Online quizzes, and older pages that start an offline quiz with the OTP online, get the same answers as before, with the
  90 seconds after the deadline.

The OTP is short, so somebody with tools can work it out from the hash. This is a classroom gate, not strong security.

### Library books and loans (migration 013)

Migration 013 moves Library Tracker books and loans to the school's own project. It adds four tables, each with
`school_id` and an optional `legacy_id` (unique per school) for the one-time browser import:

- `library_books`: title, author, ISBN, tags. Two books cannot share a non-empty ISBN (only digits and X count).
- `library_copies`: one physical copy, `accession_no` unique per school, status `available` or `archived`. A copy
  is "on loan" while it has an open loan; that is not a separate status.
- `library_loans`: copy, student (`public.students`), `issued_at`, `due_at` (14 days after `issued_at` when not
  given), `returned_at`, `issued_by`. One open loan per copy. No fines.
- `library_reservations`: book, student, `pending | approved | issued | cancelled`. One open (pending or approved)
  reservation per student and book. Approving does not hold a copy, and reservations never expire.

**Who can use them.** Row-level security gives full access (read, add, change, delete) to a signed-in user with
an active `app_access` row for the school with app `library` and role `librarian`, `admin` or `super_admin`, or
with app `ledger` and role `admin` or `super_admin`. Anon, every other signed-in user and the runtime role get
nothing. Librarians also call `library_issue_reservation(reservation, copy, due_at default null)`, which makes
the loan and marks the reservation `issued` in one step, and `library_import_local(payload, dry_run)` (below).
Real Ledger projects only accept `ledger`/`diary`/`teacher`/`teacher_diary` in `app_access.app_name`, so `library`
rows need the Ledger change first; until then only Ledger admins get in.

**Students** have no Supabase login. They use these routes with their SSO session (cookie, and the CSRF token on
POST). The student is always the session's student; ids in the body are ignored. Responses are `{data}`. Library
rules come back as `400 LIBRARY_RULE` with a message for the student.

| Route | Body | Returns |
| --- | --- | --- |
| `GET /api/library/catalog` | | books with `copies` and `available` counts; never who has a copy |
| `GET /api/library/my-loans` | | own loans, open first, then history (newest 200), with `overdue` |
| `GET /api/library/my-reservations` | | own reservations (newest 200) |
| `POST /api/library/reservations` | `{"bookId":"<uuid>"}` | the new pending reservation (201) |
| `POST /api/library/reservations/<id>/cancel` | `{}` | the cancelled reservation; only own `pending` ones |

The same actions (`catalog`, `my_loans`, `my_reservations`, `reserve` `{book_id}`, `cancel_reservation`
`{reservation_id}`) also work through `POST /api/apps/librarytracker/action`. A student has at most 10 open
reservations. Another student's reservation, a missing one and one that is no longer pending all get the same
message.

**Import.** `select public.library_import_local('<payload>'::jsonb, true)` is a dry run: it does all the work,
returns the counts and undoes it. With `false` it imports in one transaction. Matching is on `legacy_id`, so a
second run inserts nothing and counts everything as duplicates. Each local book becomes one copy; local books
with the same ISBN (or a book already in the table with that ISBN) become copies of one book. Students are
matched to `public.students.admission_number`; loans and reservations of unmatched students are skipped, and
their local ids are returned in `unmatched_students`. The payload shape and every count are documented at the top
of `sql/013_library_books_loans.sql`.

**Finding students for a loan.** Library-only staff cannot read `public.students` (Ledger RLS). 014 adds three
functions. The two lookups return only `id, admission_number, name, class, section, roll_number` of students in the caller's
school (never phone or parent data). All three need the same access as the library tables (`42501` otherwise) and run
with an empty `search_path`.
- `select * from public.library_find_students('<name or admission number>', 20)` searches active students, for the
  borrow form. It needs at least 2 characters (an admin may send `''` to list students) and returns at most 50 rows.
- `select * from public.library_get_students(array['<uuid>', ...]::uuid[])` looks students up by id, for names on
  existing loans and reservations. It includes inactive students (a loan may belong to a student who left), leaves
  out unknown ids and other schools' ids without an error, returns nothing for an empty list and takes at most 50
  ids (`22023` otherwise).
- `select public.library_count_students()` returns one number: the active students of the caller's school (the
  same students `library_find_students` can list), for the dashboard count. No names.

See `sql/014_library_find_students.sql`.

**Deploy.**
1. Apply 013 on each school database after 010/012 (`npm run migrate`, or paste the file into the SQL Editor).
   It is safe to run twice. It does not need 011. It also redefines `public.student_app_action` from 008 with one
   more branch (`librarytracker`); the other branches are unchanged.
   Then apply 014 (the student lookup and count functions for librarians); it needs 013 and the Ledger's `class`, `section` and
   `roll_number` columns on `public.students`.
2. Deploy this server. Schools without a database URL need nothing else. Schools with `databaseUrl` also need
   `LIBRARYTRACKER_RPC=library_student_action`, like `LEVELUP_RPC`.
3. The Library Tracker's production origin is `https://library.technikh.com`. It is in the default origin list;
   where `ALLOWED_ORIGINS` is set (Render), add `,https://library.technikh.com` to it. From `pragament.github.io`
   the session cookie is not sent across sites, so "my loans" only works from the `*.technikh.com` hostname.

## HTML Studio question picker (018)

Students pick their own questions in HTML Studio ("Pick questions"). The steps follow LevelUp's two-OTP mode: a teacher
makes a round with an access code, a Start OTP, a Submit OTP and a number of minutes. With internet, a student signs in,
enters the access code, sees every question that is still free in the own class section and takes up to 5.

- **One student per question in a class section.** A unique index on school + class + section + question decides it, so
  two students of 8A never get the same question, also at the same moment. 8B can get the questions of 8A.
- The class and section come from the signed-in student's record (009's `student_sections`), never from the page.
- Most questions have number variants (the same `family`). One student never gets two of them.
- The student gets no right answers and no OTPs, only a salted hash of the Start OTP. That hash is a classroom gate and
  not strong security: a 6-digit code can be tried out on the PC.

Student actions of app `htmlstudio`: `question_list` and `question_take`, one call each, with either kind of sign-in.
Staff: `public.studio_teacher_questions(action, p)`, described at the top of the file. The tables are closed to every API role.

**Deploy.** Apply `sql/018_studio_question_picker.sql` after 009, then deploy this server. It is safe to run twice. If 008 or
013 is ever run again, run 018 again after it, because all three define `public.student_app_action`.

**Questions.** `sql/seeds/class-8-comparing-quantities.sql` adds 242 Maths questions for Class 8, Chapter 5: 32 questions, 30 of
them with 8 number variants. It is not a migration: run it by hand, only where the questions are wanted. Change them in
`make-class-8-comparing-quantities.mjs`, which calculates the answers, and run that script again.

**In the SQL Editor**, until there is a page for teachers:

```sql
-- A round for 8 A. The answer has the access code and both OTPs.
select student_sso_private.create_question_round('<school id>', null, '{"title":"Comparing Quantities","minutes":30,"class":"8","section":"A"}');
-- Another set size for the school (5 without this row). A round can also have its own "set_size".
insert into student_sso_private.studio_question_settings values ('<school id>', 3) on conflict (school_id) do update set set_size = excluded.set_size;
-- All questions free again for a section, for example in a new school year. Old answers stay stored.
select student_sso_private.release_studio_section('<school id>', '8', 'A');
```

**Answers (019).** The PC checks the Start OTP by itself, and the student answers without internet. With internet again,
`question_upload` checks the Submit OTP, saves all answers of the set once and returns the marks. Sending again is safe. A late
upload is accepted: the start and end on the PC and the time of the upload are all saved, and
`select public.studio_question_results('<round id>')` shows them to the teacher of the round. Apply 019 after 018, and run it
again whenever 008, 013 or 018 is run again. Code questions are saved but not marked.

**Tests.** `test/question-picker.test.js`, and `sh test/question-picker-race.sh` (needs Docker): 40 students of 8A, each with two
open tabs, take 5 questions at the same moment, and then 40 students of 8B.
