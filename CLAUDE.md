# CLAUDE.md — Backend (NestJS)

This file is project memory for Claude Code. Keep it updated as the project evolves — especially the "Current State" section at the bottom, which should always reflect what's actually built, not the plan.

## Project

Multi-tenant AI knowledge base SaaS (backend only — frontend is a separate repo, built later). Portfolio project focused on demonstrating real multi-tenancy, RAG (retrieval-augmented generation), and production-style backend practices.

Full requirements/roadmap doc: `docs/roadmap.md` (copy the one from planning into this repo when you init it).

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
- Errors: use Nest's built-in `HttpException` subclasses, consistent error shape `{ statusCode, message, error }`
- Every protected route uses a guard that resolves `req.user` and `req.orgId` — never read org context from a request body/query param directly

## Environment variables

```
DATABASE_URL=
REDIS_URL=
GEMINI_API_KEY=
JWT_SECRET=
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```
Keep a `.env.example` in the repo with these keys (no real values). Never commit `.env`.

## Commands

```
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
- [ ] M2 — Document CRUD
- [ ] M3 — Embedding pipeline
- [ ] M4 — Semantic search
- [ ] M5 — AI chat copilot (RAG)
- [ ] M6 — Testing pass
- [ ] M7 — Dockerize & CI/CD
- [ ] M8 — Deploy
