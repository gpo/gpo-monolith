---
last-reviewed: 2026-10-06
review-interval-days: 60
---

# Tax Receipts tool: code layout and how to run it

What the code in this repo is, how to build and run it, and how its main
mechanisms work. See [`README.md`](README.md) for the other docs on the
tool.

## Where the code lives

```
apps/tax-receipts/
  api/     Fastify + Zod + Prisma + PostgreSQL   (@gpo/tax-receipts-api)
  web/     Vite + React + Mantine + Tanstack     (@gpo/tax-receipts-web)
  e2e/     Playwright browser tests               (@gpo/tax-receipts-e2e)
packages/
  tax-receipts-core/   domain enums, money, the Qomon metadata schema,
                       the period calendar, the ContributionLimit service,
                       the RTD business-day clock, pure invariant helpers
  qomon-client/        typed Qomon REST client, self-throttled, with an
                       in-memory contract fake (used by CI, no network)
  warehouse-client/    BigQuery read client for bulk lists and history,
                       with a local fake (warehouse not seeded yet)
```

Turborepo + pnpm workspace. `node-linker=hoisted` so the shared toolchain
resolves from every package. Node version is pinned in `.nvmrc`.

## Commands

The one-command way to run the tool locally, from the repo root:

```bash
pnpm install
pnpm dev    # dev Postgres up, Prisma + queue migrations, builds the
            # packages, then api (:3000) and web (:5173) in watch mode
```

It reads `apps/tax-receipts/api/.env` (copy `.env.example` first) and does not
seed: run `db:seed` once on a fresh database (below). The step-by-step
equivalent, plus tests:

```bash
pnpm turbo run lint typecheck test build     # everything

# the api's tests need a Postgres on :5433 (docker-compose.test.yml).
# TRUNCATEd before every test file and tmpfs-backed: never persisted, never
# for dev data.
pnpm db:test:up
export DATABASE_URL="postgresql://gpo:gpo@localhost:5433/tax_receipts_test"
pnpm turbo run test --filter=@gpo/tax-receipts-api

# The api's build, typecheck, and test scripts don't run `prisma generate`
# themselves: turbo runs it once first (api/turbo.json), because three
# parallel generates rewriting src/generated raced each other's tsc. Going
# through turbo, as above, handles it; to run a script with plain
# `pnpm --filter`, run `prisma:generate` first after any schema change.

# day-to-day dev/manual-testing data is a SEPARATE Postgres on :5434
# (docker-compose.dev.yml), with a persistent named volume. This is what
# apps/tax-receipts/api/.env's DATABASE_URL points at.
pnpm db:dev:up
# migrate/seed go through the Prisma CLI, which (prisma.config.ts is
# present) does NOT read .env itself — export DATABASE_URL for these two:
export DATABASE_URL="postgresql://gpo:gpo@localhost:5434/tax_receipts_dev"
pnpm --filter @gpo/tax-receipts-api migrate:deploy
pnpm --filter @gpo/tax-receipts-api db:seed  # dev/eval seed data (sysadmin@gpo.test, etc.)
pnpm --filter @gpo/tax-receipts-api db:seed:fixtures  # manual-test fixtures (Split Sam, Lost Lena, ...)
# EO evaluation demo: records the demo issues, corrects, and resolves live,
# the "With contributor type" receipt layout, and every seeded login's
# password set to `gpo`. Local databases only, unless run with --allow-remote.
pnpm --filter @gpo/tax-receipts-api db:seed:demo
# EO sample files (#190): invented contributors with plausible dates, and
# the sample receipts, cancellation notice, and reports, written to --out.
pnpm --filter @gpo/tax-receipts-api db:seed:samples -- --out ./eo-samples

# `dev`/`db:seed` load apps/tax-receipts/api/.env themselves (tsx --env-file)
# — but env vars already exported in your shell win over .env, so if you
# exported DATABASE_URL above (or ever, in this shell), `unset DATABASE_URL`
# before running `dev` or it'll keep pointing at whatever you last exported.
pnpm --filter @gpo/tax-receipts-api dev      # Fastify on :3000
pnpm --filter @gpo/tax-receipts-web dev      # Vite on :5173, proxies /api -> :3000
```

The Playwright suite in `apps/tax-receipts/e2e/` drives the real app in a
browser. It needs only the dev Postgres (`pnpm db:dev:up`): it resets and
seeds its own `tax_receipts_e2e` database on every run and starts its own api
(:3100) and web (:5174) servers, so dev data is left alone. Qomon stays off,
because the fresh database never enables it. The suite covers every row of
the EO Evaluation Tool: plans in `e2e/specs/`, tests in `e2e/tests/eo/`. It
is not part of `turbo run test`; see its README.

```bash
pnpm --filter @gpo/tax-receipts-e2e e2e
```

CI is `.github/workflows/tax-receipts-ci.yml`: lint, typecheck, tests
(against a Postgres service container), and builds, on every PR touching
`apps/tax-receipts/**` or `packages/**`.

### Claude Code cloud sessions

Cloud sessions don't use Docker for Postgres: Docker Hub rate-limits image
pulls from them (HTTP 429). They run the image's Postgres 16 instead, on
:5432, which differs from CI's 17. The `gpo-monolith` cloud environment is
set up as follows (copy it to recreate the environment):

| Setting | Value |
| --- | --- |
| Network | Limited: package registries, plus `binaries.prisma.sh` (Prisma engine download) |
| Environment variable | `DATABASE_URL=postgresql://gpo:gpo@localhost:5432/tax_receipts_test?schema=public` |
| Secrets | None: tests mock Qomon, Resend, and BigQuery |

Setup script (runs once per environment build, from the folder holding the
checkout):

```bash
#!/bin/bash
set +e
if [ -d gpo-monolith ]; then
  cd gpo-monolith
  corepack enable
  pnpm install --frozen-lockfile || echo "gpo-monolith: pnpm install failed" >> ~/.cloud-setup-errors.log
  pnpm build || echo "gpo-monolith: pnpm build failed" >> ~/.cloud-setup-errors.log
  pg_ctlcluster 16 main start
  su postgres -c "psql -qc \"CREATE ROLE gpo LOGIN SUPERUSER PASSWORD 'gpo'\"" || true
  su postgres -c "psql -qc 'CREATE DATABASE tax_receipts_test OWNER gpo'" || true
  su postgres -c "psql -qc 'CREATE DATABASE tax_receipts_dev OWNER gpo'" || true
  pg_ctlcluster 16 main stop
fi
exit 0
```

Running processes don't persist from the build, so
`.claude/hooks/start-postgres.sh` (a SessionStart hook) starts Postgres in
each cloud session. With that and the variable above, `pnpm check` runs
unchanged.

## Deploying

`apps/tax-receipts/Dockerfile` builds three images from the repo root: `api`
(the Fastify server), `api-tools` (runs `prisma migrate deploy`, and the
evaluation seed on request), and `web` (nginx serving the SPA and proxying
`/api/*` to the api, the same contract as the Vite dev proxy).
`apps/tax-receipts/docker-compose.staging.yml` runs the whole stack, and
`apps/tax-receipts/DEPLOY.md` is the hand-off for operations: topology,
environment variables, rollout order, and the single-instance constraint
(PDFs on local disk, in-process email dispatcher). The api's `build` copies
the generated Prisma client into `dist/`, so `node dist/server.js` runs on
its own.

On SIGTERM or SIGINT the api closes Fastify (in-flight requests finish, then
the email dispatcher, sweep queue, and Prisma stop) and exits 0. It handles
the signal itself because Node runs as PID 1 in the container, where an
unhandled SIGTERM is ignored. A shutdown still running after 25 seconds, or a
second signal, exits 1 at once.

Note: this setup makes use of [multi platform builds](https://docs.docker.com/build/building/multi-platform/)
which require some [specific prerequisites](https://docs.docker.com/build/building/multi-platform/#prerequisites)
to leverage. Namely: Docker Engine > v29.0 and ensure that the option
"Use containerd for pulling and storing images" is enabled under Settings->General.

You can then build the images by running `docker buildx bake`.

## Data model and invariants

The Prisma schema (`apps/tax-receipts/api/prisma/schema.prisma`) is the 20
domain entities from the private data model, plus one join table and three
infrastructure tables (kill switch, RTD holiday calendar, sessions). Five
structural invariants are enforced in the database by triggers in the
`invariants_1_5` migration, not just in the service layer:

1. the sum of a contribution's issued allocations never exceeds its eligible
   amount (no double counting);
2. a receipt total is always derived from its allocations (there is no total
   column);
3. receipt numbers come from one monotonic sequence, are immutable, and are
   never freed by cancellation;
4. contributions, contacts, receipts, allocations, and change-log rows are
   never hard-deleted;
5. every mutation of contributions, contacts, receipts, or allocations
   happens inside a change-logged transaction (actor, reason, before,
   after), verified at commit. Later migrations extended this guard to
   `contribution` and `contact`.

All mutating code paths go through `withChangeLog` (`src/changelog/write.ts`).
Period and contribution-limit edits under Admin also take a reason and are
change-logged, though those tables are not guarded by a trigger. Tests that
need a contact or contribution row directly use `fixtureContact` and
`fixtureWrite` in `api/src/test/db.ts`.

## CiviCRM history

`src/legacy/` imports CiviCRM's contributors, contributions, and receipts
from a folder of CSV files (#191), keeping CiviCRM's contact ids and receipt
numbers. Receipts arrive with number source `LEGACY` (exempt from the
sequence trigger, like `FOREIGN`, and never reprinted, emailed, or printed),
contributions on `LEGACY_IMPORT` payments keyed `civicrm:contribution:<id>`,
and every row is change-logged. The run then raises the GPO- sequence past
the highest CiviCRM number. [`civicrm-import.md`](civicrm-import.md) has the
file format, how to run it, and the reconciliation report.

## Contributors

Contributors (`contact` rows) are added and edited under **Contributors**
(`/contributors`), from the donor picker on payment entry, and from a
contribution's detail page. All writes go through `api/src/contacts/write.ts`.
Cedar is the system of record for contributors; Qomon holds a read-only
copy (#159). Whether copies are sent depends on whether Qomon is enabled.
That is a database setting (`qomon_settings`, `api/src/qomon/settings.ts`), not an environment
variable: a system administrator enables the party-level space under
**Admin > Qomon** with an API key, and until then the tool never talks to
Qomon, so a fresh database (a new deployment, the e2e suite) is
Qomon-free whatever its environment holds. The setting is read on each
request, so a change takes effect without a restart. The key is write-only:
the API reports only whether one is on file, and the `QomonSettings`
change-log entry records the same. Riding spaces (Admin > Ridings) use the
party-level base URL unless they set their own.

- **Every write is Cedar first.** Adding or editing a contributor writes
  the `contact` row in its own change-logged transaction and, in the same
  transaction, marks its `contact_qomon_copy` row PENDING. Every contact
  is editable, linked to Qomon or not, whether or not Qomon is on.
- **Then the copy** (`api/src/contacts/qomon-copy.ts`). With Qomon on,
  `copyContactToQomon` runs straight after the save. A linked contact is
  updated in Qomon with Cedar's values (read, merge, full replace, via
  `QomonApi.updateContact`; a blank email or address in Cedar is left out
  rather than cleared). An unlinked one is first looked up with
  `QomonApi.findContacts` (Qomon's contact search: same email and surname,
  or, with no email, same first name, surname, and postal code); a match
  is linked and updated, the lowest id winning, and only no match creates a
  new Qomon contact. Making the link writes `qomonContactId` with its own
  `Contact` change-log entry. A Qomon contact already linked to another
  Cedar contact is refused, with a message to merge the two. A linked
  contact the party space does not have (deleted there, or an id from a
  riding's own space) fails rather than being recreated, so a person
  decides.
- **Failures never undo the save.** The copy row records SENT, or FAILED
  with the error and attempt count. `copyPendingContactsToQomon` retries
  every PENDING or FAILED copy (and any unmerged, unlinked contact with no
  row, such as a seeded one) after each party sweep run
  (`sync/execute-target.ts`, counts only in the run result), from
  `POST /contacts/qomon-copy/send` (Admin > Qomon), and per contact from
  `POST /contacts/:id/qomon-copy`.
- **Nothing in Qomon changes a Cedar contact.** The import sweep calls
  `importQomonContact`: a linked contact is returned untouched and Qomon is
  not even asked; an unlinked, unmerged Cedar contact with the same email
  and surname is linked (its copy marked PENDING so Qomon gets Cedar's
  values); otherwise a new contact is created from Qomon's fields, with its
  copy already SENT. There is no "refresh donor from Qomon" any more.
- Copies go to the party space. A contact imported from a riding space
  carries that space's contact id (there is no space column) and is not
  copied unless edited; editing one sends the copy to the party space under
  that id, as edits did before #159, and fails if the party space has no
  such contact.

Every contact has a `contributorId`: the `Contributor ID` on EO filings
(RTD, ALL, S2P2, DC-1A) and receipts, at most 10 alphanumeric characters.
It is always a plain number, so EO sees one scheme (#170). The database
assigns it at insert from a sequence that starts at 10,000,000, whether or
not the contact is linked to Qomon; the Qomon contact id is kept only as
`qomonContactId`. Numbers below 10,000,000 are reserved for the CiviCRM
contact ids EO already holds: the historical CiviCRM import sets
`contributorId` explicitly to each contact's CiviCRM id. A check constraint
refuses anything but digits, and a trigger refuses any later change
(migrations `contact_contributor_id` and `contributor_id_one_format`).
Contributions carry no id of their own; filings and receipts read it from
the contact.

Every contact change, including the import sweep's and the Qomon link,
has a `Contact` change-log entry: the sweep's with no actor, the others
with the user's (or none for a retry after a sweep). A contact edit re-runs
validation on that contributor's active contributions.
`GET /contacts/settings` tells the web form whether a copy will be sent.
Adding and editing contributors, and resending copies, needs the
`contact.manage` permission.

## Card payments (virtual terminal)

Staff and riding volunteers charge a donor's card from the contributor page
(#183). The code is `api/src/card-payments/` and `routes/card-payments.ts`;
the modal is `web/src/components/card-payment-modal.tsx`. Card numbers go
from Stripe's card field in the browser straight to Stripe: the tool only
sees Stripe's ids, so it never handles card data.

**Processor.** `CardProcessor` (`card-payments/processor.ts`) is the Stripe
boundary. `StripeCardProcessor` calls Stripe's REST API with `fetch` (not the
SDK) so each response body can be stored exactly as received, pins the API
version, and sends an idempotency key with every create and confirm.
`FakeCardProcessor` is an in-memory stand-in for tests, development, and
e2e; it answers to Stripe's test payment method ids (`pm_card_visa`,
`pm_card_chargeDeclinedFraudulent`, and so on) and plays the success webhook
itself. `CARD_PROCESSOR` picks one (`off`, `fake`, `stripe`; `off` by
default in production). A live Stripe key is refused at start unless
`STRIPE_LIVE_ALLOWED=true`, so staging and the demo space can only hold
test-mode keys.

**MOTO.** The donor is usually not present, so every payment is a
mail-order/telephone-order payment: the intent is confirmed server-side
with `payment_method_options[card][moto]=true`. Without MOTO, Stripe can
ask for a 3D Secure check nobody can complete; the tool treats that answer
as a failure rather than leaving the payment hanging. Stripe enables MOTO
on an account by request, and GPO must have it enabled before going live.

**Lifecycle.** `service.ts` holds it, change-logged throughout (subject type
`CardPayment`, with the payment and contribution rows logged as usual):

1. **Start.** A `payment` (source `VIRTUAL_TERMINAL`, method `CARD`, state
   `PENDING`), its `contribution` (status `PENDING`), and a `card_payment`
   (idempotency key, the user who took it, their IP address and browser)
   are saved, then the Stripe payment intent is created. If Stripe cannot
   be reached, no intent exists and the records are voided at once.
2. **Confirm.** The browser turns the card into a Stripe payment method and
   the server confirms the intent. A decline cancels the intent in Stripe,
   then voids the records, logging the decline and the fraud and retry
   warnings the user is shown as their own change-log entries.
3. **Settle.** Stripe's webhook (`POST /webhooks/stripe`, signature checked
   over the raw body) confirms the records: payment `RECEIVED`,
   contribution `ACTIVE`, and a `PAYMENT_CONFIRMATION` email queued through
   the outbox (never a receipt; the kill switch does not hold it). The
   webhook never creates a record. A cardholder name unlike the donor's
   opens a `PAYMENT` work item (`CARD_NAME`) and never blocks the payment.
4. **Sweep.** Every five minutes the api cancels in Stripe, then voids, any
   card payment still pending after an hour, unless Stripe says it
   succeeded, in which case it is confirmed. Cancel always comes before
   void, so a late success cannot land on a closed record; if one does, a
   `CARD_LATE_SUCCESS` work item opens for a refund.

`PENDING` and `VOIDED` are new members of `PaymentState` and
`ContributionStatus`. Receipting, RTD, reports, and validation read only
`ACTIVE` contributions (and RTD only `RECEIVED` payments), so a pending row
cannot reach any of them. The `virtual_terminal` migration lets a `PENDING`
contribution change status (to `ACTIVE` or `VOIDED` only) and counts it
toward invariant 1's payment sum. Card payments cannot be edited through
Fix a payment, and nothing more can be attributed to a pending or voided
one.

**Room.** `GET /contacts/:id/card-payment-options` lists the entities open
now (party; an association per active riding; a campaign only while an
election period covers its riding; each active leadership contestant, by
the same rule as validation A3) and the donor's room for each, counting
pending contributions too. `contributionRoom` in `tax-receipts-core` groups
gifts exactly as rule B2 does, so the room shown agrees with what B2 checks
later. The cap is enforced in the form only; the server takes any amount,
and B2 catches an excess. A riding-scoped user sees only their ridings'
associations and campaigns.

**Raw records.** `stripe_record` keeps every Stripe API response and
webhook body exactly as received. A trigger refuses any update or delete.
Reading them needs `stripeRecords.read`; *Read all records* deliberately
does not reach them (`cannot('read', 'StripeRecord')` in
`defineAbilitiesFor`).

**Permissions.** `payment.charge` (CASL `charge Payment`) is separate from
`payment.enter`. The migration gives it to the party CFO and receipt
administrator roles and adds the built-in `riding_volunteer` role, which
holds only it.

Not built yet: monthly card payments, payout reconciliation (the
`stripePayoutId` column waits for it), and refunds from the tool.

## Auth

Passport local + bcrypt, stateful sessions in Postgres. Authorization is
CASL, keyed on the user's role permissions plus per-riding grants. Only the
party CFO or an authorized designate may issue receipts, and a statutory
kill switch (`assertIssuanceEnabled`) gates every issuance path.

Roles are data, not code. Each user holds one row in `role`, and a role
holds permission keys (`role_permission`). Administrators create and edit
roles under Admin, Roles, and assign them under Admin, Users. The
permissions themselves are a fixed catalogue in `api/src/auth/permissions.ts`
that maps each key to the CASL rules the routes check, so a new system
function means a new catalogue entry. The eleven roles the tool ships with
(`BUILT_IN_ROLES`) are seeded by the `role_table` migration (the riding
volunteer by `virtual_terminal`) and by `ensureBuiltInRoles`. Built-in roles can be edited but not deleted, the
system administrator role is locked, and every role write is change-logged
under subject type `Role`. A user's permissions are reloaded on each
request, so a role edit takes effect on the user's next request.

Every signed-in user can read the operational surface (contributions,
receipts, the work queue, filings, periods, and limits). Entity reports are
deliberately outside it: listing, viewing, and downloading them needs
`entityReport.read` (or `records.readAll`), so report access is a role given
only to privileged users (EO evaluation row 66). A permission added after
roles exist reaches the built-in roles through a migration that inserts its
`role_permission` rows, as `contact.manage` and `entityReport.read` did.

Users manage their own account from the account menu: **Edit profile**
changes their name and email (an email change needs the current password,
since the email is the sign-in name), and **Change password** needs the
current password and signs out the user's other sessions. An administrator
holding `users.administer` can edit any user's name and email and reset a
password (which signs out every session of that user, apart from the
admin's own when they reset their own) from Admin, Users. User
creates and edits are change-logged under subject type `User`, never with
the password hash. Sessions are tied to their user through
`session.userId` and the passport field in the session data
(`sessionsOfUser` in `api/src/auth/session-store.ts`).

`users.administer` is not a path to `system.manage`: the role and user
routes in `api/src/routes/admin.ts` refuse (403) any write by a user without
`manage all` that adds `system.manage` to a role or removes it, or that
moves a user onto or off a role holding it.

The web app's root layout (`web/src/router.tsx`) gates every route on
`GET /auth/me`: while signed out it renders only the login form, and the nav
shell and all app routes stay hidden until sign-in succeeds. The Admin
area shows only the sections the user's role has a use for: each entry in
`ADMIN_SECTIONS` (`web/src/routes/admin.tsx`) carries an `allowed` check
against the `can` flags from `/auth/me`, the header hides Admin when none
pass, and a link to a hidden section redirects to the first permitted one.
This is presentation only; the API enforces each permission itself.

## What is faked in Phase 0

- The Qomon transaction `metadata` field does not exist yet, so the
  qomon-client contract suite covers metadata round-tripping against the fake
  only.
- The BigQuery warehouse is not seeded, so `warehouse-client` runs against a
  local fake and the BigQuery reader is exercised through a stub query
  client.
- Qomon change dumps will arrive in an S3 bucket that does not exist yet; the
  "where incremental changes come from" boundary is abstracted behind
  `ChangeFeedSource`.

## Qomon sweep paging

The synchronous trigger uses `runPagedMirrorSweep` to drain the source in bounded ingestion pages
(`limit`, default 2,000 transactions). It saves the feed-specific cursor only
after a terminal page and successful reconciliation. Failures restart from
the original cursor; imported transactions are reused on replay. The
`emergencyCeiling` option defaults to 1,000,000 transactions and throws on
overflow, without cursor advancement or deletion detection.

Full sweeps mark observed links with a run identifier in PostgreSQL, then
check absent links in bounded database batches only after the source drains.
Links carry their feed kind so a riding scan cannot flag party links as
deleted. Existing links default to the party feed; deployments with historic
riding imports must correct their feed assignment before full reconciliation.
No receipt data is deleted.

The polling adapter uses newest-first offset pagination, not a source
snapshot. Concurrent source edits can shift offsets and cause repeated or
missed records during a scan. Paging alone cannot guarantee a consistent
snapshot; periodic full reconciliation remains necessary. A cursor is never
saved from an intermediate page or an incomplete scan.

The original `runMirrorSweep` and `pull` entry points retain their capped,
single-batch behaviour. Complete scans use `runPagedMirrorSweep` and `pages`
explicitly.

## Sweep target execution

`api/src/sync/execute-target.ts` exposes `executeSweepTarget`: a mode and a
party or riding identifier are sufficient to execute a complete sweep.
It reads current database settings when called, including riding activity,
credentials, and the riding URL override or party URL fallback. A disabled
party space does not disable an independently configured riding space.
Party and riding feed kinds retain separate durable cursors.

The synchronous HTTP trigger delegates to this operation after its existing
authentication and sysadmin checks. A worker can call the same operation
without a Fastify request, session, or process lifecycle dependency.
`SweepTargetError.code` identifies disabled, unknown, inactive, or missing-key
targets. `SweepExecutionError` supplies a safe message and retryability flag
without retaining the original error or response body. Contact warnings redact
the resolved API key. Client factories remain injectable for offline tests.

## Asynchronous party sweeps

The first asynchronous slice queues manual party incremental sweeps through
`POST /admin/sweeps` (202), with durable status at `GET /admin/sweeps/:id`.
Both endpoints require the existing sysadmin capability. Omitted mode defaults
to incremental; the Admin button explicitly requests incremental mode. Full
mode remains available through the API. Disabled or
missing-key party targets return 409 before creating work.

`sweep_run` stores application history indefinitely, including the requesting
user, lifecycle timestamps, result, and sanitized failure. A Prisma transaction
creates the run and inserts its pg-boss job through the same transaction
connection; neither remains if enqueueing fails. Job data contains only the
run ID. Execution resolves current Qomon credentials through
`executeSweepTarget`.

pg-boss 12.38 owns the separate `pgboss` namespace. Its generated installation
SQL and sweep queue creation are committed in the Prisma migration history,
so `migrate:deploy` applies all database setup in one controlled step. The
migration adopts an existing version-46 installation without deleting jobs and
rejects incompatible versions. Future pg-boss upgrades need a new generated
SQL migration; the library version is pinned. API and worker use
`migrate: false` and verify schema compatibility and queue existence on startup.
Only the worker registers a consumer. A singleton queue allows one active job
globally; the initial worker has one consumer and one replica. Queue maintenance
runs in the worker, with scheduling disabled.

The existing API image can start either `dist/server.js` or
`dist/sweeps/worker.js`. The worker needs only `DATABASE_URL`; it owns no HTTP
server, session, or email dispatcher. SIGINT and SIGTERM stop consumption and
allow 30 seconds for active work to finish. A handled sweep failure persists
FAILED, fails the job, and stops the worker with a non-zero exit code.

Worker logs report startup, readiness, and shutdown. Each job logs its start
and finish or failure with the queue name, pg-boss job ID, application run ID,
and elapsed milliseconds. Successful execution also logs its terminal status,
mode, pulled and created counts, and contact-warning count. Logs exclude raw
upstream errors, credentials, and contact details.

Finished pg-boss jobs expire after 30 days by default. Set
`SWEEP_JOB_RETENTION_DAYS` on the API to a positive whole number of days
(at most 24,855) to change retention for newly queued jobs. The worker's queue
maintenance removes expired internal jobs; application run history and results
remain available indefinitely. Existing jobs retain the policy recorded when
they were queued. Unprocessed queued jobs expire after a fixed 30 days,
independently of finished-job retention.
This slice does not yet implement retry/recovery, scheduling, cancellation,
history browsing, riding queue targets, or heartbeat-based abandonment.
An abrupt worker loss can leave a RUNNING record requiring investigation;
automatic recovery is follow-up work. The synchronous trigger and Dev Tools
remain available temporarily. Operators must avoid overlapping synchronous
and queued sweeps.

The queue integration follows the upstream
[job transaction interface](https://pgboss.io/api/jobs) and
[runtime schema checks](https://pgboss.io/api/ops), checked 2026-11-01.
