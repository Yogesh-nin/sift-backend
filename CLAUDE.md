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
  prisma/          # schema.prisma, migrations
test/
  e2e/             # Playwright specs
```

## Data model

See roadmap doc for full detail. Core entities: `Organization`, `User`, `Membership` (role: OWNER/ADMIN/MEMBER), `Document`, `Chunk` (has `embedding: vector`), `ChatSession`, `Message`.

## Roles

- **OWNER** — full control, only role that can delete the org
- **ADMIN** — manage members, create/edit/delete documents
- **MEMBER** — read documents, use search/chat; cannot edit documents (confirm this is still the intended rule before building — it was a placeholder decision in planning)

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
GEMINI_API_KEY=
JWT_SECRET=
ACCESS_TOKEN_TTL_SECONDS=   # optional, default 900 (15 min)
REFRESH_TOKEN_TTL_DAYS=     # optional, default 30
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
TRUST_PROXY=              # optional, hop count; unset = trust none. Affects req.ip AND rate limiting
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
- [ ] M2 — Document CRUD
- [ ] M3 — Embedding pipeline
- [ ] M4 — Semantic search
- [ ] M5 — AI chat copilot (RAG)
- [ ] M6 — Testing pass
- [ ] M7 — Dockerize & CI/CD
- [ ] M8 — Deploy
