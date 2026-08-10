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
| Auth | Passport — local (email/password) + Google OAuth; short-lived JWTs with rotating refresh tokens |
| Testing | Jest (unit + e2e), Playwright (planned) |

**Why `pgvector` and not a dedicated vector database?** For a corpus of this size, a
separate vector store adds an extra service, an extra failure mode, and a consistency
problem (keeping documents and their embeddings in sync across two systems). Keeping
vectors in the same Postgres instance means a document and its chunks can be written in
one transaction, and retrieval is a plain SQL join away from the metadata it needs.

Every other non-obvious choice — and what each one cost — is recorded in
[`docs/decisions.md`](docs/decisions.md).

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

### Hardening

Beyond the tenancy model, the request path is protected by a few deliberate choices:

- **One global exception filter** maps Prisma error codes to correct HTTP statuses
  (`P2002` → 409, `P2025` → 404) and returns a single `{ statusCode, message, error }`
  envelope. It is one catch-all rather than a chain, because Nest resolves multiple
  global filters by first match and the precedence between them is easy to get wrong.
- **Rate limiting** is tightest where it matters: 5 login attempts per minute against a
  global ceiling of 100. The throttle guard runs *before* JWT verification, so a flood
  costs nothing to reject.
- **Login is constant-time across outcomes.** An unknown email still performs a bcrypt
  comparison against a dummy hash, so response latency cannot be used to enumerate
  registered accounts — matching error messages alone do not achieve this.
- **Configuration is validated at boot**, so a weak or placeholder signing secret is
  a startup failure rather than a silent production vulnerability.
- `helmet` for security headers, and `forbidNonWhitelisted` so unexpected request
  fields are rejected instead of quietly dropped.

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

- **Node.js 24.x** — pinned in `.nvmrc` and enforced by `engines` in `package.json`
- Docker (or a local PostgreSQL 16+ with the `pgvector` extension available)

### 1. Match the Node version

```bash
nvm use          # reads .nvmrc; `nvm install` first if you don't have 24.x
```

`engine-strict=true` is set in `.npmrc`, so `npm install` fails outright on the wrong
major version rather than letting a subtle incompatibility surface at runtime.

### 2. Install dependencies

```bash
npm install
```

### 3. Start Postgres and Redis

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

### 4. Configure environment

```bash
cp .env.example .env
```

Then fill it in:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `REDIS_URL` | Redis connection string (BullMQ) |
| `GEMINI_API_KEY` | Gemini API key — embeddings and chat |
| `JWT_SECRET` | Signing secret for access tokens — min 32 chars, generate with `openssl rand -base64 48` |
| `ACCESS_TOKEN_TTL_SECONDS` | Access token lifetime (optional; 60–3600, default 900) |
| `REFRESH_TOKEN_TTL_DAYS` | Refresh token lifetime (optional; 1–365, default 30) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth credentials (optional) |
| `GOOGLE_CALLBACK_URL` | OAuth redirect URI (optional; defaults to `http://localhost:3000/api/v1/auth/google/callback`) |
| `TRUST_PROXY` | Reverse-proxy hop count (optional; unset = trust none). Required in production for correct client IPs — and therefore correct per-IP rate limiting |

Matching the Docker Compose service above:

```
DATABASE_URL="postgresql://johndoe:randompassword@localhost:5432/sift?schema=public"
REDIS_URL="redis://localhost:6379"
```

Google OAuth is optional — the app boots without it, and only the `/auth/google`
routes are affected.

These values are validated at startup. A missing `DATABASE_URL`, or a `JWT_SECRET`
that is too short or still set to the placeholder, stops the app with an explicit
message rather than failing later at the first request that needs it.

> `.env` is gitignored. Never commit real credentials.

### 5. Apply migrations

```bash
npx prisma migrate deploy   # apply existing migrations
npx prisma generate         # regenerate the client (outputs to src/generated/prisma)
```

Use `npx prisma migrate dev` only when authoring a *new* migration.

### 6. Run

```bash
npm run start:dev
```

Verify it's up:

```bash
curl http://localhost:3000/api/v1/health
# {"status":"ok"}
```

Then open **http://localhost:3000/docs** for interactive API documentation.

---

## API

**Interactive docs: `http://localhost:3000/docs`** (OpenAPI spec at `/docs-json`). Use the
**Authorize** button to paste a token from signup/login and the docs become a working client.

Docs are served automatically outside production. In production they require
`SWAGGER_ENABLED=true`, since they enumerate the API's attack surface — reasonable to switch on for
a public demo, but it should be a deliberate choice.

All routes are prefixed with `/api/v1`. Every route requires a
`Authorization: Bearer <token>` header unless marked **public**.

### Auth

| Method | Endpoint | Access | Description |
|---|---|---|---|
| `POST` | `/auth/signup` | public | Create an account — with `orgName` you found an org and become its `OWNER`; with `invitationToken` you join the inviting org at the invited role |
| `POST` | `/auth/login` | public | Exchange email/password for a token pair |
| `POST` | `/auth/refresh` | public | Exchange a refresh token for a new pair — the presented one is consumed |
| `POST` | `/auth/logout` | public | End the session a refresh token belongs to (always `204`) |
| `POST` | `/auth/logout-all` | authenticated | End every session for the caller, on every device — takes effect immediately |
| `GET` | `/auth/sessions` | authenticated | List live sessions, with the current one marked |
| `DELETE` | `/auth/sessions/:sessionId` | authenticated | End one session — "log out that device" |
| `GET` | `/auth/google` | public | Begin Google OAuth |
| `GET` | `/auth/google/callback` | public | OAuth callback → token pair in the redirect fragment |
| `GET` | `/auth/me` | authenticated | Current user and their org memberships |

#### Sessions

Signup, login, and refresh all return the same shape:

```json
{ "accessToken": "eyJ…", "refreshToken": "k7Qw…", "expiresIn": 900, "user": { … } }
```

The **access token** is a JWT sent on every request and lives 15 minutes — short because a JWT
cannot be revoked. The **refresh token** is opaque, lives 30 days, is stored only as a SHA-256
hash, and is exchanged at `/auth/refresh` when the access token expires.

Refreshing **rotates**: the presented token dies and a new one comes back, so the client must
store it. Presenting a spent token means a copy is circulating, so that session is revoked
entirely — other devices are unaffected.

Each login is its own session, listed at `GET /auth/sessions` with the device it came from and
the current one marked. Ending one session stops that device refreshing, but an access token it
already holds works until it expires; `logout-all` is the exception — it stamps a revocation
instant on the account, so existing access tokens die on their next request. See
[`docs/auth.md`](docs/auth.md) for the full model.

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

### Onboarding: found an org, or join one

There are two ways into the system, and both go through `POST /auth/signup`:

```
Alice (no account)                      Bob (invited)
  │                                       │
  ├─ signup { …, orgName: "Acme" }        ├─ signup { …, invitationToken }
  │  → creates Acme, Alice is OWNER       │  → joins Acme at the invited role,
  │                                       │    creating no org of his own
  └─ invites bob@example.com ─────────────┘
```

```bash
# 1. Alice founds an organization
curl -X POST http://localhost:3000/api/v1/auth/signup \
  -H 'Content-Type: application/json' \
  -d '{"email":"alice@example.com","password":"password123","name":"Alice","orgName":"Acme"}'

# 2. Alice invites a teammate (OWNER/ADMIN only; returns an invitation token)
curl -X POST http://localhost:3000/api/v1/orgs/$ORG_ID/invitations \
  -H "Authorization: Bearer $ALICE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"email":"bob@example.com","role":"MEMBER"}'

# 3. Bob signs up with the token — no orgName, and no org of his own is created
curl -X POST http://localhost:3000/api/v1/auth/signup \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"bob@example.com\",\"password\":\"password123\",\"name\":\"Bob\",\"invitationToken\":\"$INVITE_TOKEN\"}"
```

The invitation must have been issued to the same email Bob signs up with, so the token
alone is not a usable credential. Invitations are single-use and expire after 7 days.

Someone who **already** has an account uses `POST /orgs/invitations/accept` with the same
token instead — they gain a *second* membership and keep everything they already had, so a
user can be OWNER of their own org and MEMBER of another simultaneously.

Full details, including every edge case: [`docs/auth.md`](docs/auth.md).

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
  auth.md       how identity, organizations, and roles fit together
  decisions.md  every non-obvious choice, with rationale and trade-offs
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
