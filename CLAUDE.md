# CLAUDE.md — Backend (NestJS)

This file is project memory for Claude Code. Keep it updated as the project evolves — especially the "Current State" section at the bottom, which should always reflect what's actually built, not the plan.

## Project

Multi-tenant AI knowledge base SaaS (backend only — frontend is a separate repo, built later). Portfolio project focused on demonstrating real multi-tenancy, RAG (retrieval-augmented generation), and production-style backend practices.

Full requirements/roadmap doc: `docs/roadmap.md` (copy the one from planning into this repo when you init it).

## Auth model

`docs/auth.md` explains how identity, organizations, and roles fit together — the three ways a membership is created, what the token does and doesn't carry, invitation rules, and edge cases. **The key mental model: a User and a Membership are separate things.** One account, many memberships, an independent role in each org. Keep it current when auth behaviour changes.

## Decision log — keep this updated

`docs/decisions.md` records every non-obvious choice with its rationale, trade-off, and a compressed
"In an interview" line. **The user is using this to prepare for interviews, so it is a primary
deliverable, not incidental documentation.**

Add an entry whenever a choice had a real alternative — if there was only one sensible option, it
isn't a decision and doesn't belong there. Never renumber existing entries; supersede them instead,
because a changed mind is itself worth explaining. Also update the **Deferred decisions** table when
something is knowingly skipped, and the **Mistakes made and caught** section when verification
surfaces a real bug — that section is deliberately honest and is some of the strongest interview
material in the repo.

## Tech Stack

- NestJS + TypeScript
- PostgreSQL + `pgvector` extension (no separate vector DB)
- Redis + BullMQ (background jobs — embedding generation)
- Gemini API (chat completion + embeddings)
- Auth: Passport.js — local strategy (email/password) + Google OAuth strategy
- ORM: Prisma (matches the user's existing experience — swap here if you decide otherwise, but update this file)
- Testing: Jest (unit), Playwright (E2E — lives in this repo since it hits real API routes)

## Non-negotiable architectural rule

**Every single query that touches org-scoped data must filter by `orgId`, enforced in the service layer — never trust a client-supplied orgId without checking it against the authenticated user's memberships first.** This is the most interview-relevant part of this whole project. Do not let convenience shortcuts (e.g. "I'll add the org filter later") slip in — retrofit is where multi-tenant bugs come from.

Concretely: every service method that reads/writes `Document`, `Chunk`, `ChatSession`, or `Message` must take the authenticated user's `orgId` as a parameter and use it in the query — not just check it after fetching.

## Folder structure

```
src/
  auth/            # local + google strategies, guards, JWT handling
  orgs/            # org CRUD, membership, invites, roles
  documents/       # document CRUD
  embeddings/      # chunking logic, embedding job producer/consumer
  search/          # vector similarity search
  chat/            # RAG orchestration, SSE streaming, chat history
  common/          # shared guards, decorators (e.g. @CurrentOrg()), pipes
    mailer/        # MailerService seam — console transport today, real provider later
  prisma/          # schema.prisma, migrations
test/
  e2e/             # Playwright specs
```

## Data model

See roadmap doc for full detail. Core entities: `Organization`, `User`, `Membership` (role: OWNER/ADMIN/MEMBER), `Document`, `Chunk` (has `embedding: vector`), `ChatSession`, `Message`.

## Roles

- **OWNER** — full control, only role that can delete the org
- **ADMIN** — manage members, edit/delete *any* document
- **MEMBER** — read documents, use search/chat, **create documents, and edit/delete the ones they wrote**

The MEMBER rule was settled in M2 (`docs/decisions.md` D-49), replacing the planning-stage placeholder
of "members read-only": a knowledge base where only admins can add knowledge doesn't get any. The
"author or admin" test is a pure function in `src/documents/document-permissions.ts` — it can't be a
`@Roles()` decorator, because it depends on who wrote the row and `RolesGuard` only knows the caller's
role.

## API conventions

- REST, versioned under `/api/v1`
- DTOs validated with `class-validator`
- **Every new endpoint gets OpenAPI decorators** — `@ApiOperation`, `@ApiResponse` for each status it can return, and `@ApiProperty` on any new DTO field. The CLI plugin is deliberately not used (see `docs/decisions.md` D-30), so inference won't cover for a missing decorator. An e2e test in `test/e2e/hardening.e2e-spec.ts` asserts every route appears in the spec under `/api/v1` — add new paths to that list.
- Swagger UI is at `/docs`, spec at `/docs-json`. Note it mounts as middleware, so the global prefix and `JwtAuthGuard` do **not** apply to it; it is gated off in production unless `SWAGGER_ENABLED=true`.
- Errors: use Nest's built-in `HttpException` subclasses, consistent error shape `{ statusCode, message, error }`
- Every protected route uses a guard that resolves `req.user` and `req.orgId` — never read org context from a request body/query param directly

## Environment variables

```
DATABASE_URL=
REDIS_URL=
GEMINI_API_KEY=            # required unless EMBEDDING_PROVIDER=fake
EMBEDDING_PROVIDER=        # optional, gemini (default) | fake — explicit, never inferred from a missing key
EMBEDDING_WORKER_ENABLED=  # optional, default true; false = producer only (splits API and worker deployments)
JWT_SECRET=
ACCESS_TOKEN_TTL_SECONDS=   # optional, default 900 (15 min)
REFRESH_TOKEN_TTL_DAYS=     # optional, default 30
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
TRUST_PROXY=              # optional, hop count; unset = trust none. Affects req.ip AND rate limiting
TEST_EMAIL_SUFFIX=           # local dev only — e.g. @sift.test; REFUSES TO BOOT if set with NODE_ENV=production
TEST_EMAIL_VERIFICATION_CODE= # local dev only — fixed confirmation code for that suffix; same boot guard
```
Keep a `.env.example` in the repo with these keys (no real values). Never commit `.env`.

## Commands

```
nvm use                   # Node 24.x — pinned in .nvmrc, enforced by engines + engine-strict
npm run start:dev        # local dev server (watch mode)
npm run build             # tsc build via nest build
npm run test              # jest unit tests
npm run test:e2e          # jest e2e (test/jest-e2e.json) — Playwright specs to be added under test/e2e
npm run lint               # eslint --fix

npx prisma generate       # regenerate Prisma client (src/generated/prisma)
npx prisma migrate dev    # run migrations (reads src/prisma/schema.prisma via prisma.config.ts)
npx prisma studio         # inspect DB

docker compose up -d      # local Postgres (pgvector/pgvector:pg16) + Redis
```
**Node version is pinned to 24.x** (`.nvmrc`, `engines` in `package.json`, `engine-strict=true` in `.npmrc`). See `docs/decisions.md` D-32 for why all three.

**`npm install` in this working copy; `npm ci` in CI and Docker.** This is a local-machine caveat only — `npm ci` remains the correct choice for M7's pipeline and images, where nothing is running and determinism is the point.

Locally, `npm ci` deletes `node_modules` wholesale, which fails on Windows if any process holds a file open — and one will, because the user often has `npm run start:dev` watching. Doing this once left `node_modules` broken mid-session and required repair with `npm install`. If a clean local install is genuinely needed, stop the dev server first. Before killing anything, enumerate command lines (`Get-CimInstance Win32_Process -Filter "Name='node.exe'"`) so stray agent processes can be told apart from the user's dev server — never kill what isn't clearly yours.

Prisma 7 requires a driver adapter — `PrismaService` (`src/prisma/prisma.service.ts`) constructs `PrismaClient` with `@prisma/adapter-pg`. The generator uses `moduleFormat = "cjs"` (see `src/prisma/schema.prisma`) because the default ESM output breaks Nest's CommonJS build — don't remove that line.

## Testing conventions

- Unit tests: chunking logic, permission/role checks, anything with real branching logic
- E2E: full auth flow, org creation/invite, document CRUD, chat flow — mock the Gemini API call in E2E tests so they're fast and deterministic
- Every new service method that touches org-scoped data needs a test that verifies cross-org isolation (i.e., user in Org A cannot read Org B's data)

## What NOT to do

- Don't add a separate vector DB service — `pgvector` in the existing Postgres instance is the deliberate choice
- Don't skip the re-embedding step when a document is edited — stale embeddings are a real bug, not a nice-to-have fix
- Don't build billing/Stripe, file upload parsing, or integrations yet — out of scope for MVP, see roadmap doc

## Current State

_(Update this section as milestones complete — this is the single source of truth for "what's actually done" vs the plan.)_

- [x] M0 — Project skeleton
  - NestJS app scaffolded (Nest CLI 11), builds and boots (`npm run build` / `npm run start`)
  - Global prefix `/api/v1`, global `ValidationPipe` (whitelist + transform) wired in `src/main.ts`
  - Health check at `GET /api/v1/health` (`src/app.controller.ts`) — verified returns `{ status: 'ok' }`
  - Folder structure created per this file's spec: `auth/ orgs/ documents/ embeddings/ search/ chat/ common/{guards,decorators,pipes}/ prisma/` (all empty except `prisma/`, placeholders via `.gitkeep`)
  - Prisma 7 set up: schema at `src/prisma/schema.prisma` (not the default root `prisma/` — matches this file's folder spec), config in `prisma.config.ts`, generated client output to `src/generated/prisma` (gitignored)
  - Full data model defined in schema: `Organization`, `User`, `Membership`, `Document`, `Chunk` (with `Unsupported("vector(768)")` embedding column for Gemini `text-embedding-004`, `postgresqlExtensions` preview feature + `extensions = [vector]`), `ChatSession`, `Message` — orgId/relations in place per the non-negotiable rule
  - Migrations applied and verified against a **local native Postgres 18 install** (not yet Docker): `src/prisma/migrations/20260809092313_init` (full schema) and `20260809092333_add_chunk_embedding_index` (raw-SQL `CREATE INDEX ... USING hnsw (embedding vector_cosine_ops)` on `chunks.embedding`, cosine distance to match Gemini embeddings)
  - This machine's native Postgres 18 didn't ship with `pgvector` — built it from source with MSVC Build Tools (`nmake /f Makefile.win` against the Postgres 18 headers) and installed `vector.dll` / control+SQL files into the Postgres install dir (required one-time elevated copy). Extension is now available for any DB on this Postgres instance, version 0.8.6
  - Current `.env` `DATABASE_URL` points at this local Postgres (`postgres` user, db `sift`) as a temporary stand-in — **user said this will be swapped out later** (likely once the Docker Compose Postgres is adopted); when that happens, re-run `npx prisma migrate deploy` against the new target
  - `docker-compose.yml` added for local Postgres (`pgvector/pgvector:pg16`) + Redis — not yet exercised in this environment (Docker isn't installed here); this is the intended eventual target per the `.env` note above
  - `.env` / `.env.example` created with all keys from this file's Environment Variables section
  - Note: `npx prisma migrate dev` hung indefinitely in this non-interactive shell (likely an interactive prompt with no TTY to answer it) and had to be killed, which left a stale advisory-lock session on the DB requiring manual `pg_terminate_backend`; prefer `npx prisma migrate deploy` (non-interactive) for applying already-created migrations in this environment, and reserve `migrate dev` for actually authoring new ones
  - Git repo initialised at M1 and pushed to `https://github.com/Yogesh-nin/sift-backend` (branch `main`). Repo-local `user.email` is set to `002chandra.yogesh@gmail.com` deliberately — the machine's *global* git identity is a work address, and this project shouldn't carry it. Keep that local config in place.
  - Auth, orgs, documents, embeddings, search, chat modules are still empty stubs — no logic written
- [x] M1 — Auth & multi-tenancy foundation
  - **Data model**: added an `Invitation` model (orgId, email, role, token, invitedById, expiresAt, acceptedAt) not in the original roadmap sketch — needed for a real invite-by-email flow. Migration `20260809093801_add_invitations`. Note: `prisma migrate dev` wanted to drop the hand-written `chunks_embedding_hnsw_idx` index as drift (Prisma can't see indexes on `Unsupported` columns) — the `DROP INDEX` line was stripped from the generated migration before applying; verified post-migration that the HNSW index is still present.
  - **Auth module** (`src/auth/`): email/password signup+login (bcrypt, 10 rounds) and Google OAuth, all via Passport (`local`, `jwt`, `google` strategies). JWT payload is just `{ sub, email }` — no org context embedded in the token (see org-scoping decision below). `JwtStrategy` re-checks the user still exists in the DB on every request. `GoogleStrategy` falls back to placeholder client ID/secret when unset so the app still boots without Google configured (`GOOGLE_CALLBACK_URL` added as a new optional env var, defaults to `http://localhost:3000/api/v1/auth/google/callback`) — hitting `/auth/google` without real credentials will just fail at Google, not at startup. `SafeUser` type + `toSafeUser()` strip `passwordHash` before any response; `buildAuthResponse()` also strips defensively at runtime since `Omit<>` only erases the *type*, not the runtime property — a real bug (passwordHash leaking from `/auth/signup`) was caught by manual smoke-testing and fixed this way, then covered by a regression test.
  - **Org-scoping decision**: org context is **not** embedded in the JWT. Instead, org-scoped routes take `:orgId` as a route param, and `OrgMembershipGuard` re-verifies the caller's membership against the DB on every request (never trusts the param), attaching verified `req.orgId`/`req.role`. `RolesGuard` + `@Roles()` then check role against that verified value. This avoids stale-token-after-role-change issues and matches a REST-y "org switcher" model (frontend just changes which `:orgId` it calls with). `JwtAuthGuard` is registered globally (`APP_GUARD` in `AppModule`) — every route requires a valid JWT by default; opt out with `@Public()`.
  - **Orgs module** (`src/orgs/`): create org (creator becomes OWNER), list my orgs, list members, invite by email (OWNER/ADMIN only, 7-day token — no email provider wired up, the invite token is returned directly in the response as an MVP stand-in for "sending" it), accept invite (validates token not expired/accepted and that the accepting user's email matches the invited email), remove member, change member role (OWNER only), delete org (OWNER only). Invites can only grant ADMIN/MEMBER — ownership transfer isn't exposed via any endpoint yet. Last-owner protection: removing or demoting an org's only remaining OWNER is blocked (`assertNotLastOwner`).
  - Verified manually end-to-end (signup, login, cross-org 403s, invite → accept → role change) before writing automated tests, per this file's non-negotiable rule.
  - **Testing**: 35 Jest unit tests (`src/**/*.spec.ts`) covering `AuthService`, `OrgsService` branching logic, and `OrgMembershipGuard`/`RolesGuard` — every org-scoped service method has a cross-org-isolation case (e.g. `removeMember`/`updateMemberRole` scoped to the wrong org → `NotFoundException`, not fetch-then-check). 21 Jest e2e tests (`test/app.e2e-spec.ts`, `test/e2e/auth-flow.e2e-spec.ts`) hit the real local Postgres end-to-end: signup/login, `/auth/me`, cross-org 403s, full invite→accept flow, role promotion, last-owner protection. E2E tests clean up their own rows in `afterAll` (unique-per-run email suffix); verified DB is empty after a run.
  - **Infra fixes found along the way**: (1) Prisma 7's generated client uses NodeNext-style `.js`-suffixed relative imports pointing at `.ts` files, which Jest's CommonJS resolver can't follow — fixed with a `moduleNameMapper` (`^(\.{1,2}/.*)\.js$` → `$1`) in both `package.json`'s jest config and `test/jest-e2e.json`. (2) Prisma 7's client engine loads its WASM query compiler via dynamic `import()`, which Jest's CJS sandbox rejects without ESM support — `test:e2e` now runs via `node --experimental-vm-modules node_modules/jest/bin/jest.js` instead of plain `jest`. (3) `bcrypt`'s native bindings can't be `jest.spyOn`'d directly — use `jest.mock('bcrypt')` instead. (4) relaxed `@typescript-eslint/no-unsafe-*` for `**/*.spec.ts` and `test/**/*.ts` — Jest mocks and supertest's `res.body` are inherently loosely typed, and fighting that everywhere added noise without catching real bugs. (5) `start:prod` script pointed at `dist/main` but Nest actually builds to `dist/src/main.js` (sourceRoot is `src`) — fixed.
  - `npm run build`, `npm run lint`, `npm test`, and `npm run test:e2e` are all green.
- [x] M1.5 — Security & practices hardening pass (audit before starting M2)
  - Audited M0–M1 against production practices; 18 findings, 7 reproduced against a running instance. Full report: https://claude.ai/code/artifact/e0ce5056-1f9a-4fe9-aa3a-1714a8387b7c
  - **Centralized error handling** — `src/common/filters/all-exceptions.filter.ts`, registered globally in `main.ts`. Deliberately ONE `@Catch()` filter, not a chain: Nest resolves multiple global filters by first-match and the precedence rules between them are a footgun, so all mapping lives in one place. Maps `P2002`→409, `P2025`→404, `P2003`/`P2014`→400, `PrismaClientValidationError`→400, everything else→500. Preserves ValidationPipe's `message: string[]` array. Logs stack traces only for 5xx. P2002 messages name the *column*, never the submitted value.
  - **Fixed a real bug this exposed**: `signup` did check-then-insert, so concurrent signups for one email produced `500`s (verified: 6 concurrent → 1×201 + 5×500). Now wrapped in try/catch translating `P2002` to `ConflictException`; the pre-check stays as a fast path but the unique index is the real arbiter. Re-verified: 1×201 + 5×409.
  - **Rate limiting** — `@nestjs/throttler`. Global 100/60s; `@Throttle` tightens `/auth/login` to 5/60s and `/auth/signup` to 10/60s. `ThrottlerGuard` is registered as `APP_GUARD` **before** `JwtAuthGuard` — APP_GUARD providers run in registration order, so floods are rejected before token verification. Verified: was 20×401/zero 429; now 5×401 then 429.
  - **Login timing oracle closed** — `validateLocalUser` returned early when no user matched, skipping bcrypt, so unknown emails answered ~21× faster (55.5ms vs 2.6ms) — a trivial account-enumeration oracle that identical error strings do NOT close. Now compares against a module-level `TIMING_EQUALISER_HASH` (built with `bcrypt.hashSync` at `BCRYPT_ROUNDS`, so it stays correct if the cost factor changes). Re-verified at 1.06× — indistinguishable. **Note for future measurement**: the login throttle caps samples at 5, so timing runs need a server restart between the known/unknown samples or the 429s silently become the measurement (this produced a bogus inverted result the first time).
  - **Config validation** — Joi `validationSchema` in `ConfigModule.forRoot`. `DATABASE_URL`/`REDIS_URL`/`JWT_SECRET` required; `JWT_SECRET` min 32 chars and explicitly `.disallow('dev-secret-change-me')`. A *missing* secret already failed closed (`JwtStrategy requires a secret or key`), but a weak one booted fine — that was the actual risk. The local `.env` secret was rotated to a 64-char random value; `.env.example` now ships empty with generation instructions.
  - Also applied: `helmet()` (verified `X-Powered-By` gone, HSTS/nosniff/X-Frame-Options present), `forbidNonWhitelisted: true` on ValidationPipe, `app.enableShutdownHooks()`, `@MaxLength(72)` on password (bcrypt silently truncates past 72 bytes), `buildAuthResponse` rebuilds instead of `delete`-ing the caller's object, and removal of an unreachable duplicate `assertNotLastOwner` branch in `removeMember` (which made `requesterUserId` unused — dropped from the signature, controller and 5 unit-test call sites updated).
  - **`test/e2e/utils/test-app.ts` must mirror `main.ts`** (helmet + pipe + filter). An e2e suite running a different pipe/filter setup than production tests something nobody ships. New `test/e2e/hardening.e2e-spec.ts` covers all of the above — it is a **separate spec file on purpose**: throttler counters are in-memory per app instance, so sharing a file would let one suite exhaust another's budget. Its header documents the per-file request budget; keep that accounting correct when adding cases.
  - 38 unit + 26 e2e tests green; build and lint clean.
  - **OpenAPI/Swagger added afterwards** (`@nestjs/swagger`) — this was a genuine gap in the audit, which listed 18 findings and didn't include it. Explicit `@ApiProperty`/`@ApiResponse` decorators rather than the CLI plugin, because the plugin only runs through the Nest CLI build and would make the spec depend on how the app was compiled. `SWAGGER_ENABLED` added as a new env var. Installing it surfaced two high-severity `js-yaml` advisories where `npm audit fix` oscillated between two vulnerable versions — resolved with a **scoped** override pinning `js-yaml@^5.2.3` under `@nestjs/swagger` only (ESLint's own `js-yaml@4.3.1` is already clean and must not be dragged to 5.x). `npm audit` now reports 0 vulnerabilities. See `docs/decisions.md` D-30 and D-31.
  - **Onboarding flow completed afterwards** — `POST /auth/signup` now branches on an optional `invitationToken`: with `orgName` you found an org and become OWNER; with `invitationToken` you join the *inviting* org at the invited role and **no org is created**. Supplying both is a 400 (rejected, not silently resolved). Previously an invited user had to create a throwaway org just to get an account, because accept-invitation is authenticated and signup required `orgName` — the old e2e test encoded exactly that awkwardness. Invitation checks live in `src/orgs/invitation-validation.ts` as a **pure function** (`assertInvitationUsable`) shared by both paths, because `AuthService` needs them mid-transaction before a user row exists and so cannot call `OrgsService.acceptInvitation`. Validation runs *before* bcrypt so a doomed signup doesn't cost ~55ms. See `docs/decisions.md` D-34.
  - **Knowingly deferred** (see artifact for detail): invitation tokens still stored in plaintext and returned by `listInvitations`; duplicate/unbounded invitations; no pagination on list endpoints; CORS unconfigured (will block the frontend); TS not `strict`; shallow health check; no structured logging. (The "7-day JWTs with no refresh or revocation" item was closed afterwards — see M1.6.)
- [x] M1.6 — Refresh tokens & real logout
  - **Access tokens dropped from 7 days to 15 minutes.** `ACCESS_TOKEN_TTL_SECONDS` (60–3600, default 900) and `REFRESH_TOKEN_TTL_DAYS` (1–365, default 30) are new optional env vars, Joi-validated with `.empty('')` so a blank copied from `.env.example` falls back to the default instead of failing "must be a number". Both defaults and the config readers live in `src/auth/auth.constants.ts` — `JwtModule` signs with the TTL and `AuthService` reports it back as `expiresIn`, from one source.
  - **New `RefreshToken` model** (userId, familyId, tokenHash, expiresAt, revokedAt) — migration `20260810081500_add_refresh_tokens`, **hand-written and applied with `migrate deploy`** rather than generated, both because `migrate dev` hangs in this shell and because it can't see the HNSW index and would try to drop it again.
  - **`src/auth/refresh-token.service.ts`** owns the lifecycle. Tokens are opaque `randomBytes(32)` base64url; only `sha256(token)` is stored (SHA-256 not bcrypt — the row must be *looked up* by hash, and slow hashing buys nothing against 256 random bits). Rotation consumes the old token and issues a successor in the same `familyId`; presenting an already-revoked token is treated as theft and revokes the whole family (other devices have their own families and survive). Concurrent rotation is settled by a compare-and-swap — `updateMany({ where: { id, revokedAt: null } })` and check `count` — so two parallel refreshes can't fork one session into two live chains. Every failure returns the identical message. Expired rows for that user are pruned on the rotation path; revoked-but-unexpired ones are kept, because they *are* the reuse detector.
  - **Endpoints**: `POST /auth/refresh` (public, 20/min, returns a new pair), `POST /auth/logout` (public — it must work once the access token has expired; always 204, even for an unknown token, so it isn't a token oracle), `POST /auth/logout-all` (authenticated, returns `revokedSessions`). Signup/login/Google callback all now return `{ accessToken, refreshToken, expiresIn, user }`; the OAuth redirect fragment carries all three.
  - **Known residue, deliberately**: revoking a session can't reach an access token already issued — it stays valid up to `ACCESS_TOKEN_TTL_SECONDS`. That window is a dial, not a bug, and is documented in `docs/auth.md`.
  - **Testing**: 61 unit tests (new `refresh-token.service.spec.ts` covers rotation, reuse detection, the CAS race, hash-only storage, and identical failure messages) and 45 e2e across 4 suites. `test/e2e/refresh-token.e2e-spec.ts` is a **separate spec file** for the usual throttler-budget reason, and its tests are deliberately order-dependent — rotation → replay → family revocation is a sequence, and testing the steps in isolation would miss the point.
  - Decisions D-35 (why split the pair), D-36 (opaque + SHA-256), D-37 (rotation, families, the CAS) added to `docs/decisions.md`; `docs/auth.md` gained a "Two tokens, two different jobs" section. Build, lint, unit and e2e all green.
- [x] M1.7 — Session management (device list, per-device logout, instant account-wide kill)
  - Migration `20260810093000_add_session_metadata`: `refresh_tokens.userAgent`/`ipAddress`, and `users.sessionsRevokedAt`.
  - **`GET /auth/sessions`** lists live sessions (one per family, since rotation leaves exactly one unspent token per family) and **`DELETE /auth/sessions/:sessionId`** ends one. The **session id is the `familyId`, not the row id** — the row is replaced every 15 minutes, so a UI holding row ids would find them stale almost immediately. Access tokens now carry `sid` (the family), which is how the listing marks `current: true` without the client guessing. `revokeSession` scopes by `userId` **in the WHERE**, so another account's session id is a 404, indistinguishable from one that doesn't exist.
  - **`sessionsRevokedAt` makes `logout-all` immediate.** `JwtStrategy` compares `payload.iat` against it and refuses older tokens — including the one that made the call. This is free because D-07 already had the strategy reading the user row on every request; it's one more column on an existing `select`. Per-session revocation deliberately does *not* work this way (one timestamp can't say "that device but not this one") and keeps the ≤15-minute tail.
  - **`iat` is in whole seconds and rounds down**, so the epoch comparison is done in seconds, not milliseconds. Comparing in ms would reject the access token from a login ~400ms after a logout-all. Result: a token minted in the *same second* as the revocation survives — a deliberate ≤1s grace, with e2e tests covering both directions (the e2e sleeps 1.1s to cross the boundary rather than accidentally testing the grace window).
  - **`TRUST_PROXY` added** (`src/common/trust-proxy.ts`, called from both `main.ts` and `test/e2e/utils/test-app.ts` so the bootstraps stay mirrored). `req.ip` behind a load balancer is the balancer's address unless Express is told to trust `X-Forwarded-For` — which corrupts more than the session list, since **the throttler keys its buckets by IP**, so the 5/min login limit would apply to everyone collectively. Off by default because the opposite mistake (trusting the header when nothing strips it) lets clients forge their IP and escape rate limiting; a hop count is the right production value, `true` almost never is.
  - Device metadata is stored truncated (255/45 chars) and **explicitly not trusted** — no authorization decision reads it. IPs are the only personal data the app stores; they expire and are pruned with the token.
  - 73 unit + 50 e2e tests green, build and lint clean. Decisions D-38 (revocation epoch) and D-39 (session metadata, family-as-id, the proxy trap) added.
- [x] M1.8 — Onboarding symmetry (signup collects no org name)
  - **`orgName` removed from `SignupDto`.** It existed only on the email/password path; the Google OAuth callback is a redirect with no request body, so it could never collect one and was inventing `"${profile.name}'s Organization"` inline instead. Two entry points, two provisioning rules. Both now derive the same placeholder via `defaultOrgName()` (`src/orgs/default-org-name.ts`, a pure function next to `invitation-validation.ts`) and share one `provisionNewAccount()` helper in `AuthService` — which also deletes the duplicated create-user-then-org-then-membership transaction the two paths each had. The mutual-exclusion `400` (`orgName` + `invitationToken`) is gone with the field. The invitation branch is unchanged: invited users still get **no** org of their own.
  - **`PATCH /orgs/:orgId`** (OWNER/ADMIN) renames an org — orgs were immutable after creation, and with derived names that's now load-bearing. No migration needed; `Organization.updatedAt` already existed. The client is expected to prompt for a real name on first run.
  - **`GET /orgs/invitations/mine`** + **`POST /orgs/invitations/:invitationId/accept`** — the recovery path for an invited user who created an account without redeeming the link, which is *every* user who signs in with Google. The listing uses an explicit `select` that **omits `token`** (a unit test asserts this, so adding a model field can't quietly start emitting a bearer credential), filters out expired/accepted rows, and is scoped to the caller's own lowercased email. Redeeming by id is safe because the token was never the authorization — `assertInvitationUsable`'s email check is, and both accept forms now funnel into one private `redeemInvitation`. `acceptInvitation` was renamed `acceptInvitationByToken`.
  - **Zero-org state still reachable** (a user removed from their only org) — auto-provisioning makes it rare, not impossible. Don't let later code assume `memberships.length > 0`.
  - **E2E cleanup caveat**: suites delete orgs by `name contains suffix`, and org names are now derived from the user's `name`, so every e2e signup payload must carry the suffix in `name` or it leaks org rows. Verified the DB has no test residue after a run.
  - **Knowingly deferred**: invitation tokens still can't reach `validateOAuthUser` (would need threading through the OAuth `state` param), so an invited Google user founds a throwaway org and redeems afterwards; abandoned auto-provisioned orgs are never cleaned up. Both in the Deferred table.
  - Decisions D-40 (why signup collects no org name; D-34 partly superseded) and D-41 (pending invitations, and why redeeming by id is safe) added. `docs/auth.md` rewritten around the new flow.
  - 83 unit + 57 e2e green; build and lint clean.
- [x] M1.9 — Email verification & guard hardening (audit findings H-1 and H-2)
  - Follows a full security audit of M0–M1.8 (15 findings: 2 high, 6 medium, 7 low; `npm audit` clean). Report: https://claude.ai/code/artifact/9198770f-32d7-46f7-a062-0adafd88250f — **the remaining 13 findings are not fixed**; M-1 (`orgId` on `chunks`) and M-3 (OAuth `state`) are the ones to do before/with M3.
  - **H-1 — email addresses are now verified.** There was no `emailVerified` column at all, yet `assertInvitationUsable`'s email check — whose own comment called it "the security-critical one" — was the entire authorization for `GET /orgs/invitations/mine` and `POST /orgs/invitations/:id/accept`. Full escalation was four steps: register `victim@acme.com`, list their pending invitations, read the id, accept → ADMIN of someone else's org. New columns `emailVerifiedAt` / `emailVerificationTokenHash` / `emailVerificationSentAt` (migration `20260811103000_add_email_verification`, hand-written + `migrate deploy` for the usual two reasons). Both tokenless routes now require a verified address, enforced twice — `EmailVerifiedGuard` on the route *and* `assertEmailVerified` in `OrgsService`, since a route decorator is exactly what gets forgotten when a second caller appears. The token form of accept deliberately does **not** require it and instead *grants* it: holding a token mailed to the address is proof of the inbox.
  - **The mailer seam, and the trap it avoids.** No email provider exists, and the tempting move was to return the verification token in the signup response the way invitations return theirs. **That would have made the feature a no-op** — the property being bought is that the person who typed the address can't read what was sent to it, so the attacker would receive their own proof in their 201. Invitations get away with it because their token goes to an already-authenticated admin. So `src/common/mailer/` was added: a `MailerService` abstract class (its own DI token) with `ConsoleMailerService` writing to the server log. E2E overrides it with `InMemoryMailerService` and reads the link out of the outbox — the same thing a real user does. **Swapping in SES/Postmark is a second subclass and one line in `MailerModule`; no call site changes.**
  - **Verified three ways, because three things already were proof**: clicking the link, signing up with an invitation token, or signing in with Google — the last conditional on `email_verified`, which `GoogleStrategy` now *requires* (previously ignored). That check isn't optional polish: the rest of the system treats a Google sign-in as proof of the address.
  - **H-1's second half — account pre-hijacking.** `validateOAuthUser` used to attach `googleId` to any account matching by email. Register `victim@example.com` with a password you know, wait for the real owner to sign in with Google, and the merge hands you a live account they think is theirs. Now `linkGoogleAccount` branches: a **verified** local account is simply linked; an **unverified** one is linked *and* has its `passwordHash` nulled, `sessionsRevokedAt` stamped, and all refresh tokens revoked. An unverified account only claimed the address; Google proved it, and the proof wins. Cost, stated honestly: a legitimate never-confirmed user loses their password and can't set a new one until a reset flow exists.
  - **H-2 — org scoping fails closed now.** `CurrentOrg` read `request.orgId!`; the `!` is a compile-time claim that checks nothing, so a route missing `@UseGuards(OrgMembershipGuard)` yielded `undefined` — and **Prisma drops an `undefined` value from a `where` clause as "condition not supplied"**, returning every tenant's rows with a 200 and no error anywhere. Every existing route did wire the guard, so this was latent; M2–M5 add many more. Two fixes: the decorator now throws (500, not 403 — it's a wiring bug, not an authorization failure), and `OrgMembershipGuard` + `RolesGuard` are registered as `APP_GUARD` in `AppModule`, no-opping when there's no `:orgId` param. **Org scoping is now opt-out the way `JwtAuthGuard` already made auth opt-out — having an `:orgId` param *is* the opt-in.** Controllers keep `@Roles()` and carry no `@UseGuards` for these.
  - Guard registration order in `AppModule` is load-bearing: Throttler → JwtAuth → OrgMembership → Roles.
  - **New endpoints**: `POST /auth/verify-email` (public — the link is clicked from a mail client that may hold no session; 10/min), `POST /auth/verify-email/resend` (authenticated, 3/min + 60s server-side cooldown). `GET /auth/me` gained `emailVerified`. No new env vars.
  - **Migration note**: existing Google-linked users were backfilled as verified (Google had already asserted those addresses); password accounts deliberately were **not** — grandfathering them re-opens exactly the hole being closed.
  - **Test-address verification shortcut** (added after review): `TEST_EMAIL_SUFFIX` + `TEST_EMAIL_VERIFICATION_CODE`, both required, let any address ending in the suffix be confirmed with one fixed code — `POST /auth/verify-email { token: "000000", email: "alice@sift.test" }`. The `email` field is needed only here, because a shared code identifies nobody whereas a 256-bit token is unique and self-identifying. **Setting either variable with `NODE_ENV=production` fails the boot** (Joi, same mechanism as the placeholder `JWT_SECRET`) — verified: prod+vars refuses to start, prod without them starts, dev with them starts and logs a loud warning. The suffix is the containment: with it on, the code works for `alice@sift.test` and *not* for a real address. E2E still reads real links from the in-memory outbox — a suite that tests the shortcut proves nothing about the shipped path. Decision D-45, which also records why a plain 6-digit OTP for everyone was rejected (10⁶ is brute-forceable, and the throttler is still per-IP/per-process per audit M-4, so it would have needed an attempt counter — more code, and weaker).
  - 112 unit + 69 e2e green (from 83/57), build and lint clean. New: `email-verification.service.spec.ts`, `email-verified.guard.spec.ts`, `current-org.decorator.spec.ts` (extracts the param factory via `ROUTE_ARGS_METADATA` — the only way to call it directly), and `test/e2e/email-verification.e2e-spec.ts`, which runs the four-step escalation end to end and asserts it now stops at step 3. Decisions D-42 (verification; partly supersedes D-41), D-43 (OAuth linking), D-44 (global guards) added; `docs/auth.md` gained a "Confirming your email address" section.
- [x] M-1 (audit finding) — `orgId` denormalised onto `chunks`
  - `chunks.orgId` added, plus a **composite** foreign key `(documentId, orgId) → documents(id, orgId)` (needs a redundant-looking `UNIQUE (id, orgId)` on `documents` to be a legal FK target). Migration `20260811120000_add_chunk_org_id`, hand-written + `migrate deploy` as always. Table was empty so the backfill is a no-op, but it's written anyway so the migration is correct if replayed somewhere with rows.
  - **Why:** `chunks` reached its tenant only by joining `documents`, and it's the one table whose main query is hand-written SQL outside Prisma — `ORDER BY embedding <=> $1 LIMIT k` has nowhere natural to hang a join and produces no type error if you forget. The composite FK is what stops the denormalised column drifting: `orgId` isn't an independent field the service layer must set right, it's half the key identifying the parent document.
  - **Verified against the DB, not assumed**: HNSW index `chunks_embedding_hnsw_idx` survived the migration; a chunk claiming org B while pointing at org A's document is rejected (`23503 chunks_documentId_orgId_fkey`); test rows rolled back.
  - **Trap left for M4 (in the Deferred table + D-47):** pgvector HNSW filters *after* walking its candidate list, so `WHERE orgId = $1 ORDER BY embedding <=> $2 LIMIT 10` can return zero rows for a small tenant in a large corpus even when good matches exist. Looks like "search is broken", is not a missing filter. pgvector here is 0.8.6, which has `hnsw.iterative_scan`. Write the small-tenant-in-large-corpus test when M4 lands.
  - Decision D-47. 112 unit + 69 e2e still green; build and lint clean.
- [x] M2 — Document CRUD
  - **Endpoints** (`src/documents/`): `POST|GET /orgs/:orgId/documents`, `GET|PATCH|DELETE /orgs/:orgId/documents/:documentId`. Nested under `:orgId` **because the guard design requires it** — `OrgMembershipGuard` is global and keys off the presence of that param (D-44), so a flat `/documents?orgId=` route could not be verified at all. The controller carries no `@UseGuards` and no `@Roles()`.
  - **Who may write** (D-49): any member creates; the author *or* ADMIN/OWNER edits and deletes. Replaces the roadmap's "members read-only" placeholder. The predicate is a pure function in `document-permissions.ts` — not expressible as `@Roles()`, since it depends on who wrote the row.
  - **A foreign document is 404, never 403** (D-48). 403 admits the row exists, which is enough to enumerate another tenant's corpus by id. Falls out for free from scoping on `orgId` in the `WHERE` clause. The one deliberate 403 is editing a document you *can* already read but didn't write.
  - **Pagination** (D-50): keyset cursor over `(createdAt DESC, id DESC)`, `{ data, nextCursor }`. **This is the envelope M4 search results and M5 chat history should reuse.** The id is a real tiebreaker, not decoration — `createdAt` collides on bulk import. Known cost: keyset can't sort by `updatedAt` (editing moves a row under the cursor), so the list is newest-*created* first. The list omits `content`.
  - **Optimistic concurrency** (D-51): `version` is **required** on PATCH; the write is `updateMany({ where: { id, orgId, version } })` and `count === 0` is a conflict — the same CAS shape as refresh-token rotation. On failure the service re-checks existence, so a deleted document is 404 rather than an unsatisfiable 409.
  - **Embedding staleness built now, for M3** (D-52): `contentHash`, `embeddedContentHash`, `embeddingStatus` (+ `EmbeddingStatus` enum). Stale is `contentHash != embeddedContentHash` — a comparison of two facts, not a flag, so a worker dying mid-run leaves the document detectably stale. **Content change → `PENDING`; title-only edit or byte-identical content deliberately does not re-embed.** `hashContent` must stay byte-compatible with the migration's `encode(sha256(convert_to(content,'UTF8')),'hex')`.
  - **Migration** `20260812090000_add_document_versioning_and_embedding_state`, hand-written + `migrate deploy` for the usual two reasons. Replaces `documents_orgId_idx` with `documents_orgId_createdAt_id_idx` so the keyset walk comes off the index. Verified after applying: HNSW index intact, all columns/defaults correct.
  - **`JSON_BODY_LIMIT` = 4mb** (`src/common/body-limits.ts`, called from `main.ts` *and* `test-app.ts` like `setupTrustProxy`). Express's unchosen 100kb default didn't cap documents uniformly — it capped them **by language**: a max-length ASCII document is 100,026 bytes and fit, while 50,000 Japanese characters (half the documented limit) is 150,026 bytes and 413'd. The limit sits *above* `MAX_CONTENT_LENGTH` on purpose, so oversize content is a 400 naming `content` rather than a parser-level 413. See D-53 — and note the first version of that comment stated the reason wrongly; it was corrected by measuring.
  - **Markdown is stored verbatim and is NOT sanitized.** Escaping is the renderer's job. In the Deferred table, and it must be settled when the frontend renders documents.
  - 160 unit + 100 e2e green (from 112/69). New: `document-permissions.spec.ts`, `document-cursor.spec.ts`, `content-hash.spec.ts` (pinned SHA-256 vectors, not read back from the implementation), `documents.service.spec.ts`, and `test/e2e/documents.e2e-spec.ts` — separate spec file for the usual throttler-budget reason; its pagination test walks every page asserting no duplicates and no omissions. Two new paths added to the `hardening.e2e-spec.ts` route list.
  - Smoke-tested against the real `main.ts` bootstrap on a spare port (the e2e harness doesn't exercise it): create, 409 on stale version, 400 naming `content`, 150kB CJK document accepted, Swagger paths present.
  - Decisions D-48 through D-53 added; Deferred table gained rows for `updatedAt` sorting, markdown sanitization, document history, and keyword filtering, and closed the pagination row **for documents only** — org/member/invitation lists are still unbounded.
- [x] M2.1 — Document API changes driven by building the frontend against M2 (2026-08-12)
  - Every change here came from writing a real client, which is the point: each one is something the
    API technically allowed a client to do and no client could do *well*.
  - **`?q=` title search** on the list. A keyset-paginated client holds one page, so it cannot filter
    client-side at all — without this, a few hundred documents is a list you can only walk. Titles
    only; searching *content* is M4's vector search, deliberately not a wider `LIKE`.
  - **`?sort=created|updated`** (D-54), defaulting to `created`. This partially supersedes D-50, which
    ruled `updatedAt` out. **The sort is encoded inside the cursor** and `decodeCursor` takes the
    expected sort as a required argument, because a cursor replayed under the other ordering doesn't
    error — it returns plausible, wrong rows. Second index added to match.
  - **`updatedById` / `updatedBy`** (D-57), null until the first edit and deliberately not seeded from
    the author — seeding it destroys the distinction between "never edited" and "edited by its author".
    Set on title-only edits too. Note it is a *second* `User` relation, i.e. a second chance to
    serialize a password hash; it goes through the same explicit `select` and has its own e2e assertion.
  - **`details` on the error envelope** (D-55) — one opt-in, allowlisted key, not a passthrough of the
    exception payload. First use is the `409`, which now carries `{ currentVersion, updatedAt }` so a
    client with unsaved work can say what changed without another round trip.
  - **Per-org document quota** (D-56), `MAX_DOCUMENTS_PER_ORG = 1000`, answered **402 — not 403**.
    403 on an org-scoped route already means "not a member" and clients redirect on it, so a quota
    answered with 403 ejects a legitimate member and blames membership. Non-transactional by choice.
  - **`GET /orgs/:orgId`** → `{ …org, memberCount, documentCount, documentLimit }`. Exists for the
    counts: `documentCount` is not derivable by a keyset-paginated client, and `documentLimit` lets a
    client warn *before* the 402 instead of after.
  - Migration `20260812140000_add_document_editor_and_updated_sort`, hand-written + `migrate deploy`
    for the usual HNSW reason. Verified after applying: HNSW index intact, both keyset indexes present,
    column and FK correct.
  - 180 unit + 112 e2e green (from 160/100). `lint`, `build` clean. `hardening.e2e-spec.ts`'s error-shape
    assertion updated to include `details` and to assert it is *not* required — that test is the guard
    that keeps the envelope from growing by accident.
- [x] M2.2 — Audit remediation (2026-08-14)
  - Full audit of M2/M2.1: https://claude.ai/code/artifact/f0ba174b-889e-46f5-b031-7035e2ec1301 — 8 findings, **no tenant-isolation defect**. Five fixed here; three deliberately left (see below).
  - **M-1 → D-58: `?q=` escapes LIKE metacharacters.** Prisma's `contains` doesn't escape `%`/`_`, so `q=%` returned the org's whole document list and a search for `100% uptime` or `snake_case` matched the wrong rows. `escapeLikeTerm` in `src/documents/like-pattern.ts`. **Not an injection fix** — the term was always a bound parameter. A wildcard-heavy pattern was measured as a possible DoS and came out at **1.5×**, so it's classified as a correctness bug, not a security one.
  - **M-2 → write-rate ceilings.** `MAX_DOCUMENTS_PER_ORG` caps how many documents exist, so it caps *initial* embedding spend — it says nothing about edits, and every content change re-enqueues. `@Throttle` on POST (20/min) and PATCH (40/min), constants in `documents.constants.ts`. **That's the weaker of two layers**: the one that actually bounds cost is M3 keying its queue job on `documentId` so a re-queue *replaces* the pending job. Do that when M3 lands.
  - **M-3 → D-59: timestamps now come from the database clock.** Prisma was sending `createdAt`/`updatedAt` as bound parameters from Node (verified by capturing the emitted SQL), so `@default(now())` never fired and the keyset ordering key came from whichever replica served the write — a silent row-skipping bug the moment there are two. Trigger `documents_set_timestamps_trg` (migration `20260814100000_...`) uses `clock_timestamp()` and makes `createdAt` immutable. **Prisma cannot see triggers** — same hand-maintained category as the HNSW index.
  - **M-4 → D-60: response compression**, with `/api/v1/auth/*` excluded because those responses carry tokens and BREACH needs compression + secret + reflected input. `src/common/compression.ts`, wired into `main.ts` *and* `test-app.ts` like the other bootstrap helpers.
  - **L-2**: `remove()` now inspects `deleteMany`'s count and 404s, instead of reporting 204 for a row it didn't delete — consistent with `update`, which already distinguishes that case.
  - **Deliberately not fixed**: **H-1** markdown sanitization (frontend repo — highest-severity open item, needs sanitize-at-render + CSP), **M-5** pool sizing/`statement_timeout` (needs a deployment to size against; M7), **L-1** `relationJoins` (preview feature; 3 round trips is latency, not a scaling wall — and it is *not* N+1). All three are in the Deferred table.
  - **E2E budget changed**: document writes now have per-route ceilings, so `documents.e2e-spec.ts` has a tighter budget than the global 100/min — POST 12/20 and PATCH 12/40. Count before adding cases or you get a 429 that reads like a broken assertion.
  - 186 unit + 121 e2e green (from 180/112); build and lint clean. Decisions D-58, D-59, D-60 added; "Mistakes made and caught" gained the app-clock ordering bug and the two audit hypotheses that measurement killed.
- [x] M3 — Embedding pipeline (2026-08-14)
  - **Verified end to end against real Postgres, Redis and Gemini** — nothing mocked: create a document over HTTP → `PENDING` → `READY` in ~1–2s, 4 chunks stored, all `dims=768` and `norm=1.000000` read back *from the database*, and a tenant-scoped ANN query ranking the right chunk first (0.7176 vs 0.5409). Chunks cascade to zero when the org is deleted.
  - **Model** (D-61): `gemini-embedding-001` at `outputDimensionality: 768`, renormalised before storage. 768 is forced, not preferred — **pgvector's HNSW index caps at 2000 dimensions** for `vector`, so the model's 3072 default would make every search a sequential scan. `gemini-embedding-2-preview` rejected: it aggregates multiple inputs into one vector and moves task types into prompt text. `RETRIEVAL_DOCUMENT` for chunks, `RETRIEVAL_QUERY` for queries — the constant M4 must read.
  - **Measured similarity floor, and it constrains M4/M5**: unrelated text scores **~0.54**. There is no absolute cosine threshold meaning "relevant" — only ranking. Do not ship a `similarity > 0.5` cutoff, and do not use one for M5's "I don't know".
  - **Provider seam** (D-62): `EmbeddingProvider` abstract class, Gemini + `FakeEmbeddingProvider` (SHA-256 derived, deterministic, unit-length, **not semantic**). Selected by `EMBEDDING_PROVIDER`, never inferred from a missing key — a silent fallback to fake vectors looks completely healthy and is entirely wrong.
  - **Chunking** (D-63): `chunkMarkdown` is a pure function — heading-aware, ~500 token target, ~60 overlap, code fences kept whole unless oversized, **heading path prefixed into the embedded text** (`Handbook › Payroll`). Stored `content` *is* the embedded text. `estimateTokens` weights CJK ~1 token/char, not `length/4` — the naive rule is off by 4× for Japanese and would push chunks past the 8,192-token input ceiling. Same units trap as D-53.
  - **Queue** (D-64): `jobId: documentId` coalesces edits. **`removeOnComplete`/`removeOnFail` must both stay `true`** — a retained job keeps its id, and a kept id silently no-ops every future enqueue for that document. Active jobs still drop a concurrent edit; covered by the worker's post-completion staleness re-check *and* the reconciler.
  - **Worker** (D-65): embeds outside any transaction, commits behind a CAS on `contentHash`; the claim runs **before** the chunk delete so a superseded job cannot destroy the newer version's chunks. `markFailed` guarded on the hash read *before* the attempt.
  - **Reconciler** (D-66): repeatable job, once at boot then every 5 min. Releases stranded `PROCESSING`, re-queues `PENDING` in bounded batches, prunes **expired** refresh tokens only (revoked-unexpired rows are D-37's reuse detector). Never retries `FAILED`. Note BullMQ's `every` schedulers do **not** fire immediately — `immediately` is cron-only, hence the explicit boot pass.
  - **Two real bugs found and fixed**, both pre-existing: (1) D-67 — background embedding writes were bumping `documents.updatedAt`, reordering `?sort=updated` and making the API report *"edited by <person>, just now"* for untouched documents; the trigger now keys off `version`. (2) D-68 — **`clock_timestamp()` in the trigger stored local time into a column Prisma reads as UTC, so every document timestamp the API returned was 5.5 hours in the future**, shipped since M2.2 and invisible because the offset was constant across all rows so ordering stayed self-consistent. Regression test compares against the wall clock, which is the only assertion shape that can catch it.
  - **New migrations** (all hand-written + `migrate deploy`): `20260814150000_add_chunk_ordering` (`chunkIndex` + `UNIQUE(documentId, chunkIndex)`), `20260814160000_embedding_state_does_not_touch_updated_at` (+ `embeddingStartedAt`, partial sweep index), `20260814170000_timestamps_are_stored_in_utc` (offset-aware backfill that self-cancels on a UTC server). HNSW index verified intact after each.
  - **Endpoints** (D-70): `GET /orgs/:orgId/documents/:id/chunks` (any member — it re-presents content they can already read; vectors never returned) and `POST /orgs/:orgId/documents/:id/reembed` (`assertCanMutateDocument`, i.e. author-or-admin like editing, `202`, `409` while PROCESSING via a CAS). The 409 is only safe because the reconciler releases stranded documents.
  - **New env vars**: `EMBEDDING_PROVIDER` (`gemini`|`fake`), `EMBEDDING_WORKER_ENABLED` (D-69 — producer/consumer split by flag, same image). `GEMINI_API_KEY` is now **required** unless the provider is `fake`.
  - **E2E harness**: `test-app.ts` overrides `EmbeddingProvider` with the fake and exposes `embedNow()`; the worker is disabled in `test/e2e/utils/env-setup.ts` — a Jest `setupFile`, because setting it inside `createTestApp` is too late (ES imports are hoisted and the module constant is already read). A live worker consuming the same queue made the suite race itself.
  - `redis-connection.ts` passes BullMQ connection *options* rather than an IORedis instance, because **BullMQ only closes connections it created** — handing it one leaked the socket through shutdown (visible as Jest's "worker process failed to exit gracefully").
  - 289 unit + 141 e2e green (from 186/121). Build, lint, and a real `main.ts` boot all clean. Decisions D-61 to D-70; two new "Mistakes made and caught" entries.
- [ ] M3.1 — _(optional)_ audit pass over M3 before M4, in the style of M1.5/M2.2
- [x] M4 — Semantic search (2026-08-14)
  - **Endpoint**: `GET /orgs/:orgId/search?q=&limit=` (`src/search/`). Nested under `:orgId` because the global `OrgMembershipGuard` keys off that param (D-44) — a flat `/search?orgId=` could not be guarded at all, and this is the one route that returns other tenants' document text if scoping fails. No `@UseGuards`, no `@Roles()`: any member may search. `@Throttle` at 30/min, because **every search is a paid Gemini call** and the global 100/min does not price that in.
  - **The query** is the first `<=>` in the repo: a `MATERIALIZED` CTE doing the ANN with `orgId` in the `WHERE`, joined to `documents` on `(id, orgId)`. The vector goes as a **bound string parameter** with `::vector` as the only literal SQL — same shape as the INSERT in `EmbeddingsService`, whose `toVectorLiteral` moved to `src/embeddings/vector-literal.ts` so both call sites share one wire format. Never `SELECT count(*)`: the pg driver adapter returns `int8` as `BigInt` and `JSON.stringify` throws on it.
  - **D-71 — the D-47 trap, closed.** `set_config('hnsw.iterative_scan','strict_order',true)` + `ef_search=100` + `max_scan_tuples=20000`, inside a transaction. `set_config(..., true)` is `SET LOCAL` **as a function**, so the values are bound parameters and the search path needs no `$executeRawUnsafe`; verified in psql that the setting reverts after `COMMIT` and so cannot leak onto a pooled connection. `strict_order` over `relaxed_order` because the response carries `score`, so out-of-order rows are visibly self-contradicting.
  - **The trap is narrower than D-47 said, and only an `EXPLAIN` assertion revealed it.** The first version of the e2e test passed while the planner was using `chunks_orgId_idx` (the plain btree) and never touching HNSW — with few rows in the tenant, filter-then-sort is cheaper *and exact*, so there is no candidate list to starve. **The trap requires the planner to choose HNSW**, i.e. a tenant whose own row count makes filter-then-sort look expensive. The rewritten test forces the ANN path with `enable_sort`/`enable_seqscan` and runs the same query with iterative scan off then on, so the *difference* is the assertion. If you touch this test, keep the plan assertion — without it, it passes without testing anything.
  - **Response** `{ data, nextCursor }` where **`nextCursor` is always `null`** (D-72): search is a ranked top-K. Past the candidate list the ordering is arbitrary, and the 768-float query vector cannot fit in a cursor, so every page would re-embed the query. Envelope kept so clients share one code path with the list endpoints.
  - Hits carry `score`, `chunkIndex`, `content` (verbatim, heading-breadcrumb prefix included) and `document: { id, title, stale }`. **Stale chunks are returned and flagged, never hidden** (D-73) — a document vanishing from search on every edit is worse than slightly old text; reuses D-52's hash comparison, no new column. Vectors are never on the wire.
  - **No threshold anywhere** (D-74), and M4's manual run makes the case harder than M3's floor did: the *correct* top hit for one query scored **0.5738** while the **wrong** second-place hit for another scored **0.5772**. Any global cutoff drops a right answer or admits a wrong one. **M5 must not use a score threshold for "I don't know".**
  - **Verified against real Gemini** (smoke instance on a spare port, isolated Redis db): three concept queries, right document first every time, on meaning alone — "how long can I take off when my baby is born" → 0.7311 against a passage saying "expecting a child" and sharing no words with the query; "where do I put my bike" → 0.7060 against "Cycle parking". pgvector confirmed 0.8.6. Also checked `/docs-json` carries the path and all six documented statuses.
  - **No migration** — the HNSW index and `chunks.orgId` already existed.
  - **D-75 — e2e now runs its queue on Redis db 1** (`test/e2e/utils/env-setup.ts`). `EMBEDDING_WORKER_ENABLED=false` only disables *this process's* worker; a running `npm run start:dev` defaults it to **on** and was consuming the same queue, moving document state under the assertions (`reembed` → 409, `PROCESSING` where `PENDING` was expected). Still not fully hermetic: the dev server's **reconciler reads Postgres**, so it can re-queue a test document within 5 minutes — a separate test database is in the Deferred table.
  - **`testTimeout: 30000` added to `test/jest-e2e.json`.** Jest's 5s default was never sized for a hook that boots a full Nest app against real Postgres and Redis; suites run in parallel, so the eighth spec file pushed *unrelated* files' setup over the line.
  - 316 unit + 163 e2e green (from 289/141), stable across four consecutive full runs; build and lint clean. New: `search.service.spec.ts`, `vector-literal.spec.ts`, `test/e2e/search.e2e-spec.ts`. Decisions D-71–D-75; two new "Mistakes made and caught" entries (the vacuous index test, and the dev server in the test results).
- [ ] M4.1 — Audit remediation _(in progress, 2026-08-14)_
  - Full audit of M4 + the frontend search screen: https://claude.ai/code/artifact/dcadf4c6-e12f-4c02-a04d-5f4c40587b6f — 8 findings (1 high, 2 medium, 5 low), **no tenant-isolation defect**, `npm audit` clean in both repos. Everything was reproduced against the running system, not read off the diff.
  - **H-1 fixed → D-76: the process refuses to boot unless `hnsw.iterative_scan` is a *defined* setting.** Postgres accepts any unrecognised `prefix.name` as a placeholder, so on pgvector < 0.8.0 D-71's entire protection is accepted, returned, and ignored — permanently, with a green suite. `HnswSupportService` (`src/search/hnsw-support.service.ts`) probes at `onModuleInit`; the decision is a pure function in `hnsw-support.ts`.
    - **The ordering is the whole subtlety**: pgvector defines its `hnsw.*` settings when its library *loads*, and loading is lazy. So the probe must touch a vector first, and both statements must run in one `$transaction` or the pool answers them from two sessions. Asking `pg_settings` first answers "no" on every version.
    - Verified both directions: boots and logs `pgvector 0.8.6 supports hnsw.iterative_scan`; with the setting name pointed at a nonexistent one it exits **1** and never binds its port.
    - Free e2e coverage — every suite boots `AppModule`, so every suite now asserts the guarantee.
  - **M-1 fixed → D-77: running out of time is a 503, and Postgres decides when.** No `$transaction` in the codebase passed options, so all inherited Prisma's 2s/5s defaults, and `P2028` fell through the filter to an opaque **500**. Search now sets `statement_timeout` **below** the transaction timeout, because whichever fires first decides what the failure looks like — Postgres gives `57014` naming the query and frees the connection; Prisma gives a transaction-bookkeeping error after the work is already wasted. `P2024`/`P2028`/`57014`-bearing `P2010` all map to 503.
    - **The error shapes were captured from the real driver, not remembered** — Prisma flattens every raw failure into `P2010`, and the only discriminator is `meta.driverAdapterError.cause.originalCode`, three levels deep. The throwaway probe also caught its own bug: `SELECT pg_sleep(2)` fails on `void` deserialization *before* a transaction timeout can fire, so the first run measured the wrong error.
    - Verified end to end at a 1ms statement timeout against a 2,000-chunk tenant: **503**, where it was a 500 before.
  - **M-2 fixed → D-78: a vector with no direction is rejected at the provider.** `normalize`'s comment claimed "the caller checks for it" and no caller did. An all-zero vector stores fine and then makes pgvector return `NaN`, which `JSON.stringify` writes as `null` — `"score": null` against a DTO promising a number, and a directionless *query* vector does it to every result at once. `hasDirection` guards both paths at the provider; the search mapper drops non-finite rows already in the table.
  - **L-1 fixed:** the four `set_config` calls are one statement now (they are functions, so they compose into a single `SELECT`). Server time was negligible — the round trips were the whole cost. Verified in psql that all four still apply and that `statement_timeout` reverts to `0` after `COMMIT`, so nothing leaks onto a pooled connection.
  - **Still open:** **L-2** to **L-5**, which are notes rather than actions (see the artifact).
  - 349 unit + 163 e2e green (from 316/163); build and lint clean. New: `all-exceptions.filter.spec.ts` — the filter had no unit spec before, and the timeout classification is the first mapping in it with a real judgement.
- [ ] M5 — AI chat copilot (RAG) _(retrieval is done: inject `SearchService` and call `search()` in-process — `SearchModule` exports it, and the flat ranked-chunk shape is what goes into a prompt. Order retrieved chunks by `chunkIndex` when several come from one document. Do **not** threshold `score` to decide "I don't know" — see D-74's interleaving numbers.)_
- [ ] M6 — Testing pass
- [ ] M7 — Dockerize & CI/CD _(also: real mail transport — prerequisite for D-46 passwordless)_
- [ ] M8 — Deploy _(then D-46: drop passwords for email-OTP login + Google)_
