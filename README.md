# Sift — Multi-tenant AI Knowledge Base (Backend)

A team knowledge base with semantic search and an AI chat copilot (RAG), built as a
multi-tenant SaaS backend. Organisations own documents; members search and ask
questions against them in natural language, and answers are grounded in the
org's own content.

This repository is the **backend only** (NestJS). The frontend lives in a separate repo.

> **Status:** in active development. Auth and the multi-tenancy foundation are complete
> and tested; the RAG pipeline is next. See [Roadmap](#roadmap) for exactly what's built.

---

## Why this project

It's a portfolio project, built to demonstrate three things that are hard to fake:

1. **Real multi-tenancy** — org-scoped data isolation enforced in the service layer, not the UI.
2. **A real RAG pipeline** — chunking, embeddings in `pgvector`, retrieval, and grounded generation.
3. **Production-style practices** — background jobs, migrations, layered tests, CI/CD, containerisation.

---

## Tech stack

| Layer | Choice |
|---|---|
| Framework | NestJS + TypeScript |
| Database | PostgreSQL + [`pgvector`](https://github.com/pgvector/pgvector) (no separate vector DB) |
| ORM | Prisma 7 (via `@prisma/adapter-pg` driver adapter) |
| Background jobs | BullMQ + Redis |
| AI | Gemini (chat + `text-embedding-004`, 768-dim vectors) |
| Auth | Passport — local (email/password) + Google OAuth, JWT sessions |
| Testing | Jest (unit + e2e), Playwright (planned) |

**Why `pgvector` and not a dedicated vector database?** For a corpus of this size, a
separate vector store adds an extra service, an extra failure mode, and a consistency
problem (keeping documents and their embeddings in sync across two systems). Keeping
vectors in the same Postgres instance means a document and its chunks can be written in
one transaction, and retrieval is a plain SQL join away from the metadata it needs.

---

## Architecture

### Multi-tenancy: the core design decision

Every org-scoped query filters by `orgId`, and that filter is applied **in the query
itself** — never by fetching a row and checking ownership afterwards. Fetch-then-check
is how multi-tenant leaks happen: the row is already in memory, and one forgotten
branch turns into a cross-tenant read.

**Org context is deliberately *not* embedded in the JWT.** The token carries only
`{ sub, email }`. Org-scoped routes take `:orgId` as a route parameter, and
`OrgMembershipGuard` re-verifies the caller's membership against the database on every
request before attaching a *verified* `req.orgId` and `req.role`:

```
Request
  → JwtAuthGuard        global; every route is protected unless marked @Public()
  → OrgMembershipGuard  looks up (userId, orgId) in `memberships`; 403 if absent.
                        Attaches verified req.orgId / req.role — the client-supplied
                        :orgId is never trusted as-is.
  → RolesGuard          checks the verified role against @Roles(...) metadata
  → Controller          reads context via @CurrentUser() / @CurrentOrg()
  → Service             takes orgId as a parameter and filters on it in every query
```

The trade-off: this costs one indexed lookup per request, in exchange for role and
membership changes taking effect immediately rather than whenever a token happens to
expire. It also keeps the "org switcher" trivial for the frontend — switching orgs
means calling a different `:orgId`, not re-issuing a token.

### Roles

| Role | Capabilities |
|---|---|
| `OWNER` | Full control; the only role that can change member roles or delete the org |
| `ADMIN` | Manage members and invitations; create/edit/delete documents |
| `MEMBER` | Read documents, use search and chat; cannot edit documents |

An org's **last remaining owner cannot be removed or demoted** — otherwise an org could
be orphaned with no one able to administer it.

### Data model

```
Organization ──< Membership >── User
     │                            │
     ├──< Invitation >────────────┘
     ├──< Document ──< Chunk (embedding: vector(768))
     └──< ChatSession ──< Message
```

`Document`, `Chunk`, `ChatSession`, and `Message` are all reachable from an
`Organization`, and every service method touching them takes `orgId` as a parameter.

---

## Getting started

### Prerequisites

- Node.js 20+
- Docker (or a local PostgreSQL 16+ with the `pgvector` extension available)

### 1. Install dependencies

```bash
npm install
```

### 2. Start Postgres and Redis

```bash
docker compose up -d
```

This starts PostgreSQL with `pgvector` preinstalled (`pgvector/pgvector:pg16`) and Redis.

<details>
<summary>Using an existing local Postgres instead?</summary>

You'll need the `pgvector` extension available on that instance. On Windows, native
Postgres installs don't ship with it — it has to be built from source against your
Postgres headers (MSVC Build Tools + `nmake /f Makefile.win`) and the resulting
`vector.dll` plus the control/SQL files copied into the install directory.
Using Docker avoids all of this.

</details>

### 3. Configure environment

```bash
cp .env.example .env
```

Then fill it in:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `REDIS_URL` | Redis connection string (BullMQ) |
| `GEMINI_API_KEY` | Gemini API key — embeddings and chat |
| `JWT_SECRET` | Signing secret for access tokens |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth credentials (optional) |
| `GOOGLE_CALLBACK_URL` | OAuth redirect URI (optional; defaults to `http://localhost:3000/api/v1/auth/google/callback`) |

Matching the Docker Compose service above:

```
DATABASE_URL="postgresql://johndoe:randompassword@localhost:5432/sift?schema=public"
REDIS_URL="redis://localhost:6379"
```

Google OAuth is optional — the app boots without it, and only the `/auth/google`
routes are affected.

> `.env` is gitignored. Never commit real credentials.

### 4. Apply migrations

```bash
npx prisma migrate deploy   # apply existing migrations
npx prisma generate         # regenerate the client (outputs to src/generated/prisma)
```

Use `npx prisma migrate dev` only when authoring a *new* migration.

### 5. Run

```bash
npm run start:dev
```

Verify it's up:

```bash
curl http://localhost:3000/api/v1/health
# {"status":"ok"}
```

---

## API

All routes are prefixed with `/api/v1`. Every route requires a
`Authorization: Bearer <token>` header unless marked **public**.

### Auth

| Method | Endpoint | Access | Description |
|---|---|---|---|
| `POST` | `/auth/signup` | public | Create a user + their first org (they become `OWNER`) |
| `POST` | `/auth/login` | public | Exchange email/password for an access token |
| `GET` | `/auth/google` | public | Begin Google OAuth |
| `GET` | `/auth/google/callback` | public | OAuth callback → access token |
| `GET` | `/auth/me` | authenticated | Current user and their org memberships |

### Organisations

| Method | Endpoint | Access | Description |
|---|---|---|---|
| `POST` | `/orgs` | authenticated | Create an org (creator becomes `OWNER`) |
| `GET` | `/orgs` | authenticated | List orgs the caller belongs to, with their role |
| `POST` | `/orgs/invitations/accept` | authenticated | Accept an invitation by token |
| `GET` | `/orgs/:orgId/members` | member | List org members |
| `POST` | `/orgs/:orgId/invitations` | `OWNER` `ADMIN` | Invite someone by email |
| `GET` | `/orgs/:orgId/invitations` | `OWNER` `ADMIN` | List pending invitations |
| `DELETE` | `/orgs/:orgId/members/:membershipId` | `OWNER` `ADMIN` | Remove a member |
| `PATCH` | `/orgs/:orgId/members/:membershipId/role` | `OWNER` | Change a member's role |
| `DELETE` | `/orgs/:orgId` | `OWNER` | Delete the org |

Errors use Nest's standard shape: `{ statusCode, message, error }`.

### Example: signup → invite → accept

```bash
# 1. Sign up (creates the user and their org)
curl -X POST http://localhost:3000/api/v1/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"email":"alice@example.com","password":"password123","name":"Alice","orgName":"Acme"}'

# 2. Invite a teammate (returns an invitation token)
curl -X POST http://localhost:3000/api/v1/orgs/$ORG_ID/invitations \
  -H "Authorization: Bearer $ALICE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"email":"bob@example.com","role":"MEMBER"}'

# 3. Bob accepts once he has an account
curl -X POST http://localhost:3000/api/v1/orgs/invitations/accept \
  -H "Authorization: Bearer $BOB_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"token\":\"$INVITE_TOKEN\"}"
```

> **Note:** no email provider is wired up yet. The invitation token is returned
> directly in the API response as an MVP stand-in for emailing an invite link.

---

## Testing

```bash
npm test          # unit tests
npm run test:e2e  # end-to-end tests (requires a running database)
npm run test:cov  # coverage
```

Two layers, with different jobs:

- **Unit tests** cover branching logic — permission and role checks, invitation
  validation, last-owner protection — against a mocked Prisma client.
- **E2E tests** boot the real Nest application against a real database and exercise
  complete flows over HTTP: signup, login, the full invite → accept → role-change
  cycle, and cross-org access attempts.

**Every service method that touches org-scoped data has a test proving a user in
Org A cannot reach Org B's data.** That rule is the point of the project, so it's
tested rather than assumed.

E2E tests namespace their fixtures with a unique per-run suffix and clean up after
themselves, so they're safe to run repeatedly against a development database.

---

## Project structure

```
src/
  auth/         local + Google strategies, JWT handling, signup/login
  orgs/         org CRUD, membership, invitations, roles
  documents/    document CRUD                      (planned)
  embeddings/   chunking + embedding jobs          (planned)
  search/       vector similarity search           (planned)
  chat/         RAG orchestration, SSE streaming   (planned)
  common/       guards, decorators, shared types
  prisma/       schema.prisma, migrations, PrismaService
test/
  e2e/          end-to-end specs
docs/
  roadmap.md    full requirements and milestone plan
```

---

## Roadmap

- [x] **M0** — Project skeleton, Prisma schema, `pgvector` setup, migrations
- [x] **M1** — Auth (email/password + Google OAuth) and the multi-tenancy foundation:
      orgs, memberships, invitations, roles, and org-scoped guards
- [ ] **M2** — Document CRUD, scoped to org
- [ ] **M3** — Embedding pipeline: chunking + BullMQ jobs + `pgvector` storage, re-embedding on edit
- [ ] **M4** — Semantic search over an org's documents
- [ ] **M5** — AI chat copilot (RAG) with SSE streaming and persisted history
- [ ] **M6** — Testing pass: Playwright coverage of critical flows
- [ ] **M7** — Dockerise + GitHub Actions CI/CD
- [ ] **M8** — Deploy

Full detail in [`docs/roadmap.md`](docs/roadmap.md).

---

## License

UNLICENSED — portfolio project.
