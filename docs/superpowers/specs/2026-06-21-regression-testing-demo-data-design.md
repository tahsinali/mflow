# Regression Testing + Demo Data — Design

**Date:** 2026-06-21
**Status:** Approved, ready for plan

## Problem

MFlow has accrued ~27 backend test files (`backend/src/test-*.ts`) run via a single
`&&` chain in `npm test`. The suite is real and feature-mapped, but has three weaknesses:

1. **Tests mutate production.** `connectDB()` only reads `MONGODB_URI` — the one shared
   Atlas DB that prod and a parallel dev session also use. Integration tests create/delete
   real documents there. They self-clean *only if they pass*; a test that throws before its
   inline `deleteMany` leaves orphan `isTest` data in prod (the MillRun-orphan class of bug).
2. **The `&&` chain aborts at the first failure**, hiding every later break, with no per-test
   report and no teardown safety net.
3. **No shippable demo data.** Seed scripts exist (`seed:m6`, `seed:batchcode`) but they are
   minimal test fixtures (`isTest:true`, a handful of rows), not a coherent demo a person can
   open and walk through.

## Goals

1. Make the regression suite **safe to run anywhere, anytime** (never touches prod).
2. Make a failed run **report all failures** and **clean up after itself** automatically.
3. Ship a **stable demo tenant** seedable with one command, telling an end-to-end story.

Non-goals (YAGNI): frontend component/e2e tests; a CI pipeline (this design makes the suite
CI-*ready* but does not set CI up).

## Decisions (locked during brainstorming)

- **Scope:** all three workstreams in one PR (test-DB isolation + Vitest migration + demo data).
- **Test DB:** in-memory `mongodb-memory-server` (ephemeral, no network, nothing to clean up).
- **Demo story:** full-pipeline snapshot **plus** 1–2 live jobs at the workflow start to advance live.
- **Demo tenant:** dedicated `millstory-demo` org + one pre-provisioned Firebase login.
- **Demo names:** fictional placeholders (Acme, Globex, …) — **not** real client names.

## Architecture

Three workstreams sharing one foundation (the test bootstrap), landing as separable commits
within one PR.

### Workstream 1 — Isolated in-memory test DB (foundation)

New `backend/src/test/setup.ts`, loaded by Vitest before any test:

- Start `mongodb-memory-server`; connect Mongoose to **it**, not Atlas.
- **Prod-safety guard** in `connectDB()` (or the setup): if `NODE_ENV==='test'`, refuse to
  connect to any URI that resembles Atlas/prod (e.g. contains `mongodb+srv` / the prod host).
  A test can never reach prod even by misconfiguration. This is the core fix.
- Global `afterEach` clears all collections → every test starts clean and **teardown is
  automatic**, eliminating orphan data on mid-test throws.

The ~12 DB-touching tests drop their inline `deleteMany`/`findByIdAndDelete` teardown lines
(the hook owns cleanup). The ~13 pure-function tests (gst, amount-in-words, shortid) are
unaffected — they never used the DB.

### Workstream 2 — Test runner → Vitest

Mechanical migration of the 27 `test-*.ts` files (not a rewrite):

- `assert.*` stays valid, or becomes `expect(...)`. Each file's top-level `main()` +
  `process.exit` body wraps in `test(...)` / `describe(...)`.
- `npm test` → `vitest run`; add `npm run test:watch` → `vitest`.
- Vitest config points at `backend/src/test/setup.ts` as `setupFiles` and scopes to backend.

Gains: see **all** failures at once; per-test report; `afterEach` hooks (impossible with
standalone scripts); parallelism + watch mode.

Scope: **backend only.** Frontend keeps `lint` + `build` as its check.

### Workstream 3 — Demo org + narrative seed

**Org + login** (mirrors `seed-org.ts` / `seed-users.ts`):

- `millstory-demo` Organization doc + its 10 mills.
- One Firebase user `demo@millstory.in` with
  `setCustomUserClaims({ orgId: 'millstory-demo', roles: [admin, miller, siever, packer, ops] })`
  — a single multi-role login that can reach every screen. One-time setup.
- All demo data carries `orgId: 'millstory-demo'`; a `purge:demo` wipes the tenant by org with
  zero risk to `millstory-bangalore`.

**Seed** — `npm run seed:demo`, idempotent (delete-by-org, then rebuild):

- Reference data: 2–3 fictional clients (≥1 intra-state + 1 inter-state for the IGST/challan
  story — e.g. Acme Foods (KA), Globex Grocers (MH)); their ingested POs; SKU/product configs;
  packing-materials stock.
- **Snapshot — one job frozen at each stage** so every screen has content: one milling, one
  sieving, one packed/at-QM-release, one **fully dispatched** (challan + tax invoice + reconciled
  GRN), plus a flagged/quality example for the traceability screen.
- **Live — 1–2 fresh jobs at the workflow start**, so a job can be advanced mill→sieve→pack live
  during a demo.

## Data flow / lifecycle

- Tests: Vitest → `setup.ts` starts in-memory mongod → specs run → `afterEach` clears →
  server torn down at end. Nothing persists; nothing networked.
- Demo: `seed:demo` (delete-by-org → rebuild) against the target DB → log in as `demo@` →
  walk the snapshot, advance a live job → reseed to reset.

## Testing the testing

- Run `vitest run`: all migrated specs green; deliberately point a test at a prod-looking URI
  and confirm the guard throws.
- Confirm a thrown test leaves **no** residue (in-memory DB is discarded; `afterEach` clears).
- Run `seed:demo` twice → identical state (idempotent); `purge:demo` → demo org empty,
  `millstory-bangalore` untouched.

## Out of scope

Frontend tests, CI setup, changing prod `connectDB` behavior for non-test runs, reworking the
existing `seed:m6`/`seed:batchcode` fixtures (they stay as test fixtures).
