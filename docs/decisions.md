# Decisions

Every non-obvious choice in this codebase, why it was made, and what it cost.

**Purpose.** This is interview material. Interviewers rarely ask *what* you built — they ask
*why you chose that over the alternative*, and *what breaks if you're wrong*. Each entry below is
written to answer exactly that. The **In an interview** line is the compressed version: say that,
then expand if they dig.

**Maintaining it.** Add an entry whenever a choice had a real alternative. If there was only one
sensible option, it isn't a decision and doesn't belong here. Keep entries in the section they
affect and never renumber — a superseded decision gets struck through with a pointer to the one
that replaced it, because the fact that you changed your mind is itself worth explaining.

Last updated: 2026-08-09 (after the M1.5 hardening pass and the OpenAPI addition).

---

## If you only remember three

1. **[D-01](#d-01--org-context-is-not-embedded-in-the-jwt)** — org context is not in the token; it's
   re-verified against the database on every request. This is the decision the whole multi-tenancy
   story hangs on.
2. **[D-03](#d-03--org-scoping-happens-in-the-query-never-after-the-fetch)** — the tenant filter is
   part of the query, not a check performed on the result. This is *the* multi-tenant failure mode.
3. **[D-11](#d-11--one-catch-all-exception-filter-rather-than-a-chain)** — one exception filter, not
   a chain, and the bug that decision surfaced. Good story: an architectural choice that exposed a
   real race condition.

---

## Multi-tenancy and authorization

### D-01 · Org context is not embedded in the JWT

**Decision.** The access token carries only `{ sub, email }`. Org-scoped routes take `:orgId` as a
route parameter, and `OrgMembershipGuard` looks up `(userId, orgId)` in the `memberships` table on
every request, attaching a *verified* `req.orgId` and `req.role`.

**Why.** The obvious alternative — putting `orgId` and `role` in the token claims — means
authorization state is frozen at login. Demote someone from ADMIN to MEMBER and they keep admin
rights until their token expires. Remove them from an org entirely and they keep reading its data.
For a token lifetime measured in days, that is an unacceptable window. Reading membership from the
database makes revocation immediate.

It also makes the org switcher trivial for the frontend: switching orgs means calling a different
`:orgId`, not re-issuing a token.

**Trade-off.** One indexed lookup per request. That is a real cost, and at high traffic you'd cache
it — but correctness first, and the `@@unique([userId, orgId])` index makes it cheap.

**In an interview.** "I kept org context out of the token deliberately. If authorization lives in
the token, it's stale the moment a role changes — you can't revoke without waiting for expiry. I
re-verify membership per request instead. It costs one indexed lookup and buys immediate
revocation."

### D-02 · The client-supplied `orgId` is never trusted

**Decision.** `OrgMembershipGuard` treats the `:orgId` route param purely as a *claim* to be checked.
It never reaches a service until the guard has confirmed the caller actually belongs to that org.
Controllers read org context through `@CurrentOrg()`, which returns the guard's verified value.

**Why.** The route parameter is attacker-controlled. Passing it straight into a query is the classic
IDOR (insecure direct object reference) — user A requests org B's ID and reads their data. The guard
is the single place that turns an unverified string into a trusted one.

**In an interview.** "Anything from the URL is untrusted input, including IDs. The guard converts a
claimed org into a verified one, and nothing downstream accepts the raw param."

### D-03 · Org scoping happens *in* the query, never after the fetch

**Decision.** Every service method that touches org-scoped data takes `orgId` as a parameter and
puts it in the `where` clause:

```ts
// Correct — the row is never selected in the first place
const target = await this.prisma.membership.findFirst({
  where: { id: membershipId, orgId },
});
if (!target) throw new NotFoundException('Membership not found');
```

Not this:

```ts
// Wrong — the row is in memory, and one missing branch leaks it
const target = await this.prisma.membership.findUnique({ where: { id: membershipId } });
if (target.orgId !== orgId) throw new ForbiddenException();
```

**Why.** Fetch-then-check works right up until someone adds an early return, a logging line, or a
new code path above the check. The data is already loaded, so every future edit is one mistake away
from exposing it. Filtering in the query makes the safe behaviour structural rather than
disciplinary.

There's a second benefit: cross-org access returns **404, not 403**. A 403 confirms the resource
exists, which leaks information. 404 is indistinguishable from "never existed".

**Trade-off.** Slightly more verbose — `orgId` threads through every signature. That verbosity is
the point: a method that *can't* be called without a tenant scope can't forget one.

**In an interview.** "The most common multi-tenant bug is fetching by ID and then checking
ownership. The row's already in memory at that point, so any future refactor can leak it. I filter
by `orgId` in the query itself, which also means cross-tenant reads 404 rather than 403 — no
existence leak."

### D-04 · Guards fail closed

**Decision.** `JwtAuthGuard` is registered globally via `APP_GUARD`; routes opt *out* with
`@Public()`. `RolesGuard` throws when no verified role is present rather than defaulting to allow.

**Why.** Opt-in protection means a forgotten decorator is an unprotected endpoint, and nothing fails
loudly to tell you. Opt-out means the failure mode of forgetting is a route that's *too* locked
down — annoying, immediately obvious, harmless.

**In an interview.** "Default deny. Forgetting to protect a route should never be possible; the
worst case of forgetting is an endpoint that's overly restrictive, which you notice instantly."

### D-05 · Roles are OWNER / ADMIN / MEMBER, with last-owner protection

**Decision.** Three roles. An org's last remaining OWNER cannot be removed or demoted
(`assertNotLastOwner`). Invitations can only grant ADMIN or MEMBER — ownership transfer isn't
exposed through any endpoint.

**Why.** Without the last-owner guard an organisation can be orphaned: nobody left who can manage
members or delete it, and no self-service recovery. Excluding OWNER from invitations keeps privilege
escalation off a flow that only requires ADMIN to trigger.

**Trade-off.** No ownership transfer means a genuine handover needs a future dedicated endpoint.
That's the right shape for it anyway — it deserves stronger confirmation than an invite.

**In an interview.** "Two rules worth calling out: an org can never lose its last owner, and the
invite flow can't grant ownership. The second one matters because invites are an ADMIN capability —
letting them mint owners would be privilege escalation."

---

## Authentication

### D-06 · Passport with local + JWT + Google strategies

**Decision.** `passport-local` for email/password, `passport-jwt` for bearer tokens,
`passport-google-oauth20` for OAuth. `AuthService` holds the logic; strategies are thin adapters.

**Why.** Passport's strategy interface gives one consistent extension point for adding providers
later, and Nest's integration handles the guard wiring. Keeping the logic in the service means the
same `validateOAuthUser` is reusable when a second OAuth provider appears.

### D-07 · `JwtStrategy` re-reads the user on every request

**Decision.** Token signature validity isn't enough; `validate()` confirms the user still exists.

**Why.** A deleted account's outstanding tokens would otherwise stay valid until expiry. Same
reasoning as [D-01](#d-01--org-context-is-not-embedded-in-the-jwt): don't let a token assert
something the database can contradict.

**Known limitation.** This catches *deletion* only. There's still no logout or revocation — see
[Deferred](#deferred-decisions).

### D-08 · Password hashes are stripped at two layers

**Decision.** A `SafeUser` type (`Omit<User, 'passwordHash'>`) plus a runtime rebuild in
`buildAuthResponse` that excludes the property even if a caller passes a full `User`.

**Why.** `Omit<>` erases the *type*, not the runtime property. TypeScript will happily accept a full
`User` where `SafeUser` is expected — it's structurally compatible, just with an extra field — and
that field then serializes straight into the response.

**This is not hypothetical.** It happened: `/auth/signup` leaked `passwordHash` in its response
because the created user was passed through without conversion. Manual smoke-testing caught it, and
there's now a regression test.

**In an interview.** "Good example of a type-level guarantee that isn't a runtime one. `Omit` only
removes the property from the type — a full object still satisfies it structurally and the extra
field still serializes. I got bitten by exactly that, so now it's enforced in both places."

### D-09 · Login is constant-time across outcomes

**Decision.** When no user matches — or the account is OAuth-only with no password — the code still
runs `bcrypt.compare` against a dummy hash before rejecting.

**Why.** Returning an identical error message for "no such user" and "wrong password" is necessary
but *not sufficient*. bcrypt is deliberately slow, so skipping it is measurable from outside.
Measured on this codebase before the fix: **55.5 ms for a registered email vs 2.6 ms for an unknown
one — a 21× difference**, and a trivially exploitable account-enumeration oracle. After the fix:
1.06×.

The dummy hash is generated with `bcrypt.hashSync` at `BCRYPT_ROUNDS` rather than hardcoded, so it
stays cost-matched if the work factor is raised.

**Honest caveat.** `POST /auth/signup` still returns `409` for an existing email, which enumerates
by design. That's a deliberate usability trade-off — the alternative is a confusing signup flow —
and it's rate-limited to 10/min.

**In an interview.** "Matching error strings don't close an enumeration oracle if the code paths
take different amounts of time. Mine differed by 21× because the not-found branch skipped bcrypt
entirely. I compare against a dummy hash so both paths cost the same."

### D-10 · Google OAuth degrades instead of blocking startup

**Decision.** `GoogleStrategy` falls back to placeholder credentials when the env vars are unset, so
the app boots without Google configured. Only `/auth/google` is affected.

**Why.** Google OAuth is optional for local development and for the test suite. Hard-failing at
startup would make an optional integration mandatory.

**Note the contrast with [D-14](#d-14--configuration-is-validated-at-boot):** `JWT_SECRET` *does*
hard-fail. The rule is that anything the app cannot be correct without fails loudly; anything
genuinely optional degrades.

---

## Error handling and the API contract

### D-11 · One catch-all exception filter rather than a chain

**Decision.** A single `@Catch()` filter (`AllExceptionsFilter`) handles `HttpException`, Prisma
errors, and unknown throws, instead of registering a narrow `@Catch(PrismaClientKnownRequestError)`
alongside a general one.

**Why.** Nest resolves multiple global filters by *first match*, and the precedence rules between
globally-registered filters are subtle enough to be a genuine footgun — registration order versus
specificity is easy to get backwards, and the failure is silent. One filter makes the mapping
explicit and order-independent.

It maps `P2002` → 409, `P2025` → 404, `P2003`/`P2014` → 400, and preserves `ValidationPipe`'s
per-field `message: string[]`. Stack traces are logged only for 5xx — a 4xx is the client's problem
and expected in normal operation.

**Security detail.** P2002 messages name the offending *column*, never the submitted value —
`"Email already exists"`, not `"alice@example.com already exists"`. Echoing input into errors is how
error messages become a data-leak channel.

**In an interview.** "Nest picks the first matching global filter, and precedence between them is
easy to get wrong silently, so I kept it to one and made the mapping explicit. Prisma error codes
map to real HTTP statuses — otherwise a unique-constraint violation reaches the client as a 500."

### D-12 · `signup` treats the unique index as the arbiter, not the pre-check

**Decision.** The `findUnique` check stays as a fast path for the common case, but the insert is
wrapped in a `try/catch` that translates `P2002` into `ConflictException`.

**Why — and this is the good story.** Checking whether an email exists and *then* inserting is
check-then-act: two concurrent requests can both pass the check and both attempt the insert. The
loser used to escape as a `500`. Verified by firing six simultaneous signups for one email:

```
before:  201  500 500 500 500 500
after:   201  409 409 409 409 409
```

The database's unique constraint is the only thing that can actually adjudicate this, because it's
the only part of the system that serializes the writes. Application-level checks are an
optimisation, never a guarantee.

**In an interview.** "Classic check-then-act race. I kept the pre-check because it gives a clean
error in the normal case, but the unique index is what actually enforces it — the application can't,
because two requests can interleave between the check and the insert. I catch the constraint
violation and translate it."

### D-13 · Unknown request fields are rejected, not stripped

**Decision.** `ValidationPipe` runs with `whitelist: true` *and* `forbidNonWhitelisted: true`.

**Why.** With whitelist alone, a client sending `{ "role": "OWNER" }` to an endpoint that doesn't
accept it gets a `201` and has the field silently dropped. The caller believes it worked. Failing
loudly turns a silent no-op into an obvious `400`.

---

## API documentation

### D-30 · OpenAPI docs at `/docs`, gated off in production by default

**Decision.** `@nestjs/swagger` with explicit `@ApiProperty` / `@ApiResponse` decorators. Swagger UI
at `/docs`, raw spec at `/docs-json`. Enabled automatically outside production; in production it
requires `SWAGGER_ENABLED=true`.

**Why gate it.** API docs enumerate your attack surface — every endpoint, every accepted field,
every role requirement. That's fine for a public portfolio deploy where the whole point is that
someone can click through it, but it should be a deliberate switch rather than a default.

**A detail worth knowing.** `/docs` is *not* protected by the global `JwtAuthGuard`. Swagger serves
through Express middleware, and `APP_GUARD` guards only apply to Nest route handlers — so the docs
are reachable unauthenticated even though every real endpoint isn't. Verified: `GET /docs` returns
`200` with no token. The same reason explains why the global `api/v1` prefix doesn't apply to it.
That's exactly why the production gate exists.

**Why explicit decorators rather than the CLI plugin.** `@nestjs/swagger` ships a plugin that infers
schemas from TypeScript types, which removes most of the boilerplate. I skipped it: the plugin only
runs through the Nest CLI build, so the generated spec would differ depending on how the app was
compiled. Explicit decorators are more verbose but produce the same output everywhere, and they
carry descriptions and examples that inference can't produce.

**Trade-off.** Decorators are noisy in the controllers, and they can drift from the implementation.
An e2e test asserts the spec covers every route, that all paths sit under `/api/v1`, that bearer
auth is declared, and that `ErrorResponseDto` still matches the envelope `AllExceptionsFilter`
actually returns — so drift fails a test rather than shipping.

**In an interview.** "Docs are generated from decorators and served at `/docs`, but gated off in
production by default — they enumerate the attack surface. Worth knowing that Swagger mounts as
middleware, so global guards and the global prefix don't apply to it; the docs route is public even
though every real endpoint isn't."

---

## Security hardening

### D-14 · Configuration is validated at boot

**Decision.** A Joi schema on `ConfigModule.forRoot`. `DATABASE_URL`, `REDIS_URL` and `JWT_SECRET`
are required; `JWT_SECRET` must be ≥32 chars and explicitly `.disallow('dev-secret-change-me')`.

**Why.** A *missing* `JWT_SECRET` already failed closed — `passport-jwt` throws at construction. The
real risk was the case that *doesn't* fail: deploy with the placeholder from `.env.example` still in
place and the app starts normally, signing every token with a value published in a public repo. That
is complete authentication bypass, with no symptom until it's exploited.

Validation converts a silent production vulnerability into a startup failure that names the problem.

**In an interview.** "Fail fast on config. The dangerous case wasn't a missing secret — that already
crashed — it was a *weak* one booting happily. A placeholder secret in a public repo is total auth
bypass, so the app now refuses to start with it."

### D-15 · Rate limiting, with the throttle guard ahead of auth

**Decision.** `@nestjs/throttler`: 100 req/min globally, 5/min on `/auth/login`, 10/min on
`/auth/signup`. `ThrottlerGuard` is registered as `APP_GUARD` **before** `JwtAuthGuard`.

**Why the ordering matters.** `APP_GUARD` providers execute in registration order. Putting the
throttler second would mean every request in a flood pays for token verification before being
rejected — the expensive work happens anyway, so the rate limiter fails to protect what it exists to
protect.

bcrypt at ~55 ms/attempt slows an attacker but doesn't stop one: roughly 18 guesses/sec per
connection, with nothing capping parallel connections. Measured before the fix: 20 rapid failed
logins, zero 429s.

**In an interview.** "Guard order is the interesting part. Rate limiting has to run before
authentication, otherwise a flood still costs you all the JWT verification work before you reject
it."

### D-16 · `helmet`, shutdown hooks, and the bcrypt 72-byte limit

Three smaller ones grouped because they share a theme — known-sharp-edge defaults:

- **`helmet()`** — sets HSTS, `nosniff`, `X-Frame-Options`, and removes the `X-Powered-By: Express`
  fingerprint that tells an attacker exactly what stack to target.
- **`app.enableShutdownHooks()`** — without it `PrismaService.onModuleDestroy` never runs on
  `SIGTERM`, which is precisely what a container orchestrator sends on redeploy. Becomes
  load-bearing in M3 when BullMQ workers can be killed mid-job.
- **`@MaxLength(72)` on password** — bcrypt silently ignores everything past 72 bytes. Without the
  cap, two different long passwords sharing a 72-byte prefix authenticate interchangeably, with no
  error anywhere. Reject rather than truncate.

**In an interview** (the bcrypt one is the memorable one): "bcrypt truncates at 72 bytes silently.
If you don't cap the input, two different passwords with the same 72-byte prefix are the same
password as far as your system is concerned."

### D-17 · Invitations are bound to the invited address and single-use

**Decision.** Tokens are `randomBytes(32)`, expire after 7 days, and `acceptInvitation` verifies the
accepting user's email matches the invited one, that it hasn't already been accepted, and that it
hasn't expired.

**Why.** Binding to the email means a leaked token can't be redeemed by whoever finds it. Without
that check the token alone would be a bearer credential granting org access.

**Current MVP shortcut.** No mailer is wired up, so the token is returned directly in the API
response. That's a stand-in for emailing a link, and it's flagged as such. See
[Deferred](#deferred-decisions) — the tokens are also still stored in plaintext.

---

## Data and persistence

### D-18 · `pgvector` in the existing Postgres, not a dedicated vector database

**Decision.** Embeddings live in a `vector(768)` column on `chunks` in the same Postgres instance as
everything else.

**Why.** A separate vector store (Pinecone, Weaviate, Qdrant) adds a service to run, a second
failure mode, and — the real problem — a consistency burden. A document and its embeddings would
live in two systems with no shared transaction, so any write path has to handle partial failure and
drift. In one database they're written in a single transaction, and retrieval is a plain join away
from the metadata it needs.

**Trade-off.** `pgvector` won't match a purpose-built store at very large scale. At this corpus size
that's a theoretical concern, and the operational simplicity is a concrete one.

**In an interview.** "Keeping vectors in Postgres means a document and its chunks are written in one
transaction. With a separate vector DB you own a two-system consistency problem — partial writes,
drift, reconciliation — and I didn't want that for a corpus this size."

### D-19 · HNSW index with `vector_cosine_ops`

**Decision.** `CREATE INDEX ... USING hnsw (embedding vector_cosine_ops)`, hand-written in a
migration.

**Why.** Cosine distance matches how Gemini embeddings are meant to be compared. HNSW gives better
recall/latency than IVFFlat without needing a training step or a tuned list count.

**The trap to know about.** Prisma can't see indexes on `Unsupported` columns, so it reads this
index as *drift* and generates a `DROP INDEX` into the next migration. That line has to be stripped
by hand before applying. It has already tried to drop it once (during the `Invitation` migration)
and was caught. **Always check generated migrations for an unexpected `DROP INDEX` on
`chunks_embedding_hnsw_idx`.**

### D-20 · Prisma-specific setup notes

- **`moduleFormat = "cjs"`** in the generator — Prisma 7's default ESM output breaks Nest's
  CommonJS build. Don't remove it.
- **Driver adapter** (`@prisma/adapter-pg`) — required by Prisma 7; `PrismaService` constructs the
  client with it.
- **Schema at `src/prisma/`**, not the default root `prisma/`, to match the project's folder
  convention.
- **`migrate deploy` over `migrate dev`** in this environment — `migrate dev` hangs on an
  interactive prompt with no TTY, and killing it leaves a stale advisory lock requiring manual
  `pg_terminate_backend`. Use `migrate dev` only to author new migrations.

---

## Testing

### D-21 · Two layers with different jobs

**Decision.** Unit tests mock Prisma and cover branching logic — permission checks, invitation
validation, last-owner protection. E2E tests boot the real app against a real database and exercise
complete flows over HTTP.

**Why.** Mocking the database in an integration test would test the mock. Booting the app for every
permission branch would be unbearably slow. Each layer covers what the other can't.

### D-22 · Every org-scoped method has a cross-org isolation test

**Decision.** Non-negotiable: each service method touching org-scoped data has a test proving a user
in Org A cannot reach Org B's data.

**Why.** [D-03](#d-03--org-scoping-happens-in-the-query-never-after-the-fetch) is the project's core
guarantee. A guarantee without a test is an intention. These tests also encode *why* the query is
shaped that way, so a future refactor toward fetch-then-check fails loudly.

**In an interview.** "The isolation rule is the whole point of the project, so it's tested rather
than assumed — every org-scoped method has a case proving a user in one org can't reach another's
data."

### D-23 · The e2e bootstrap mirrors `main.ts` exactly

**Decision.** `test/e2e/utils/test-app.ts` applies the same helmet, `ValidationPipe`, and exception
filter configuration as production.

**Why.** An e2e suite running a different pipe or filter setup than production tests a configuration
nobody ships. Green tests would say nothing about the deployed behaviour. **If `main.ts` changes,
this file changes with it.**

### D-24 · Hardening tests live in their own spec file

**Decision.** `test/e2e/hardening.e2e-spec.ts` is separate from `auth-flow.e2e-spec.ts`.

**Why.** Throttler counters are in-memory *per app instance*, and each spec file creates its own app.
Sharing a file would let one suite exhaust another's rate-limit budget and produce failures that look
like real bugs. The file header documents its own request budget (signup 7 of 10, login 8 deliberately
exceeding 5) — **keep that accounting correct when adding cases.**

### D-25 · Jest/Prisma 7 workarounds

Three environment fixes that will otherwise waste an afternoon:

- **`moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' }`** — Prisma 7's generated client uses
  NodeNext-style `.js`-suffixed imports pointing at `.ts` files, which Jest's CommonJS resolver
  can't follow. Needed in *both* `package.json` and `test/jest-e2e.json`.
- **`node --experimental-vm-modules`** for e2e — Prisma 7 loads its WASM query compiler via dynamic
  `import()`, which Jest's CJS sandbox rejects.
- **`jest.mock('bcrypt')`, not `jest.spyOn`** — bcrypt's native bindings can't be redefined
  (`TypeError: Cannot redefine property: compare`).

### D-26 · Relaxed `no-unsafe-*` lint rules in test files

**Decision.** `@typescript-eslint/no-unsafe-assignment|member-access|call` are off for
`**/*.spec.ts` and `test/**/*.ts`.

**Why.** Jest mocks and supertest's `res.body` are inherently `any`. Casting everywhere added noise
without catching a single real bug. Production code keeps the rules.

---

## Tooling and repository

### D-27 · Secrets stay out of git, verified rather than assumed

`.env` is gitignored; `.env.example` ships empty with generation instructions. Before the first
push, the staged diff was **grepped for the actual DB password and JWT secret** rather than trusting
`.gitignore` to have worked.

**In an interview.** "Checking that `.gitignore` covers `.env` isn't the same as checking the secret
isn't staged. I grep the staged diff before pushing."

### D-28 · Repo-local git identity

This repo sets `user.email` to a personal address. The machine's *global* identity is a work
address, and a personal portfolio project shouldn't carry it. Keep the local config.

### D-31 · Pinning around a dependency advisory with no clean version

**Decision.** `@nestjs/swagger@^11.4.6` with a **scoped** npm `override` forcing `js-yaml@^5.2.3`.

**Why.** Installing Swagger introduced two high-severity advisories, and `npm audit fix` couldn't
resolve them — it oscillated between two vulnerable versions:

| `@nestjs/swagger` | pulls `js-yaml` | advisory |
|---|---|---|
| `11.4.6` | `5.2.1` | flow-collection DoS (affects 5.0.0–5.2.1) |
| `11.4.5` | `4.3.0` | `!!omap` quadratic CPU (affects 4.0.0–4.3.0) |

Downgrading to fix one advisory walked straight into the other. `js-yaml@5.2.3` sits outside both
ranges, so an override on the newer line resolves it — a patch bump within the range Swagger already
declares, not a major-version gamble.

**Why the override is scoped.** ESLint pulls its own `js-yaml@4.3.1`, which is already outside both
advisories. A global override would have dragged it across a major version for no benefit and some
risk. Scoping to `@nestjs/swagger` leaves it alone. Result: `found 0 vulnerabilities`.

**Worth saying out loud:** neither advisory was actually exploitable here — both are denial-of-service
in *parsing* untrusted YAML, and Swagger only *serializes* a document we control. The fix was still
worth doing, because a repo that reports high-severity vulnerabilities on `npm install` is a repo
nobody reads past.

**In an interview.** "Good example of dependency triage. Two advisories where the fix for one
reintroduced the other, so `npm audit fix` just bounced between them. I found a version outside both
ranges and pinned it with a scoped override — scoped so I didn't drag ESLint's own copy across a
major version. Neither was exploitable in our usage, since we serialize YAML rather than parse
untrusted input, but a repo that shows red on `npm audit` doesn't get a second look."

### D-32 · Node version pinned three ways, not just `.nvmrc`

**Decision.** `.nvmrc` (`24`), an `engines` field in `package.json`
(`node: ">=24.0.0 <25.0.0"`), and `engine-strict=true` in `.npmrc`.

**Why all three — they do different jobs.**

| File | Who reads it | What it achieves |
|---|---|---|
| `.nvmrc` | `nvm use` | Developers *opt in* to the right version. Advisory — does nothing if you don't run it |
| `engines` | npm, and deploy platforms (Render, Heroku, Vercel) | Declares the requirement, and platforms use it to pick the runtime |
| `engine-strict` | npm | Turns the `engines` warning into a hard `EBADENGINE` failure |

`.nvmrc` alone is the common half-measure: it only helps people who use nvm *and* remember to run
`nvm use`. It does nothing in CI, nothing on a deploy platform, and nothing for someone using
Volta, fnm, or a system Node. `engines` is the part that actually travels — it's also what tells a
host which Node to run, which matters directly for the M8 deploy.

**Why pin the major rather than `>=24`.** An open-ended range defeats the purpose: the goal is that
everyone runs the *same* major, not merely "something recent". `<25.0.0` means a new major is a
deliberate upgrade with a test run, not something that silently arrives.

**Verified, not assumed.** Temporarily setting `engines.node` to `>=99.0.0` made `npm install` fail
with `EBADENGINE` and exit 1 — confirming the setting is live rather than silently ignored, which is
the usual failure mode for `.npmrc` options.

**Trade-off.** `engine-strict` can reject an install if a *dependency* declares an incompatible
range, which turns someone else's over-tight metadata into your broken install. Checked against a
clean install of this tree: no conflicts.

**In an interview.** "`.nvmrc` on its own is advisory — it only works if you use nvm and remember to
run `nvm use`. It does nothing in CI or on a deploy platform. So I pair it with `engines` in
`package.json`, which is what npm and hosting platforms actually read, and `engine-strict` to make
a mismatch a hard failure instead of a warning you scroll past."

### D-33 · `npm ci` in CI and Docker, `npm install` locally

**Decision.** Automated environments use `npm ci`. Day-to-day work on a dev machine uses
`npm install`.

**Why they are not interchangeable.**

| | `npm install` | `npm ci` |
|---|---|---|
| Source of truth | `package.json`, reconciled with the lockfile | `package-lock.json` only |
| Lockfile | May rewrite it | Never writes it |
| `node_modules` | Reconciles in place | Deletes and recreates |
| Lockfile out of sync | Silently fixes it | **Fails** |
| Needs a lockfile | No | Yes |

The row that matters is the fourth. If someone edits `package.json` without committing the updated
lockfile, `npm install` quietly papers over it and every machine can end up with a slightly
different tree. `npm ci` fails loudly — which is exactly what a pipeline should do. It's also
faster in a cache-cold environment, because it skips resolution entirely.

**The local exception.** `npm ci` deleting `node_modules` collides with anything holding a file
open. On Windows with a `start:dev` watcher running, that is a near-certainty — it left this repo's
`node_modules` broken mid-session once. Containers and CI runners have nothing running, so the
problem doesn't exist there.

**For M7.** The pipeline and the production image both use `npm ci`; the image adds
`--omit=dev` so devDependencies stay out of the runtime layer.

**In an interview.** "`npm ci` in CI, `npm install` locally. The real reason isn't speed — it's that
`npm ci` fails when `package.json` and the lockfile disagree, so a forgotten lockfile commit breaks
the build instead of silently giving everyone a different dependency tree."

### D-29 · Agent tooling excluded from the repo

`.claude/` and `skills-lock.json` are gitignored — local tooling, not backend source.

---

## Deferred decisions

Deliberately not done yet, with the reason. **This section is interview gold** — "what would you do
next, and why haven't you" is a standard question, and knowing your own gaps reads far better than
being surprised by them.

| What | Why deferred | Real risk today |
|---|---|---|
| Invitation tokens hashed at rest | Needs a migration; worth grouping with the dedup index | Anyone with a DB backup can accept any pending invite; any ADMIN can read live tokens via `listInvitations` |
| Invitation dedup + partial unique index | Same migration | Repeated invites mint multiple simultaneously-valid tokens |
| JWT refresh / revocation | A design decision — short access + refresh rotation, or a `tokenVersion` column | A stolen token is valid up to 7 days; no logout exists |
| Pagination on list endpoints | Changes response shape everywhere; settle it against M2's first real list | Fine at current scale, but the pattern will be copied into documents and chat history |
| CORS configuration | Needs the real frontend origin | Currently blocks all cross-origin calls — secure, but the frontend won't work until configured. Use an allowlist, never `origin: true` |
| TypeScript `strict` | May cascade through existing files; deserves its own pass | `noImplicitAny` and `strictBindCallApply` are off, which undercuts the type-safety approach in [D-08](#d-08--password-hashes-are-stripped-at-two-layers) |
| Real health check (`@nestjs/terminus`) | Adds a dependency; belongs with M7–M8 | `/health` returns `ok` even when Postgres is unreachable — useless as a readiness probe |
| Structured logging + correlation IDs | Same | No way to tie a client-visible 500 back to a server-side stack trace |
| Password policy (min length, breach check) | Policy choice, and raising the minimum invalidates existing credentials | `MinLength` is 8, below current guidance; `BCRYPT_ROUNDS` is 10 where 12 is defensible |
| "Leave org" for members | Product gap | A MEMBER can't remove themselves; removal requires OWNER or ADMIN |

---

## Mistakes made and caught

Worth rehearsing — interviewers respond much better to "here's a bug I caught and how" than to a
claim that nothing went wrong. Each of these was found by *verifying*, not by reading code.

**`passwordHash` leaking from `/auth/signup`.** The created user was returned without conversion to
`SafeUser`. TypeScript didn't complain because a full `User` is structurally compatible with
`Omit<User, 'passwordHash'>`. Caught by manually reading a smoke-test response body rather than just
checking the status code. Fixed at two layers ([D-08](#d-08--password-hashes-are-stripped-at-two-layers))
and covered by a regression test.

**Prisma silently dropping the vector index.** The `Invitation` migration was generated with a
`DROP INDEX chunks_embedding_hnsw_idx` line, because Prisma can't see indexes on `Unsupported`
columns and read it as drift. Caught by reading the generated SQL before applying it
([D-19](#d-19--hnsw-index-with-vector_cosine_ops)).

**The concurrent-signup race.** Not found by reading the code — found by firing six simultaneous
signups and seeing five 500s ([D-12](#d-12--signup-treats-the-unique-index-as-the-arbiter-not-the-pre-check)).

**A botched timing measurement.** After fixing the enumeration oracle, the first re-test showed
*registered* at 2.0 ms and *unknown* at 86.1 ms — inverted, and worse than before. The inversion was
the tell: the new login throttle had capped the sample at 5, so the "fast" responses were 429s, not
logins. Restarting between samples gave the valid figure of 1.06×.

The lesson generalises: **when a fix appears to make things worse, suspect the measurement before
the fix.** Also — adding a rate limiter changes how you must benchmark anything behind it.
