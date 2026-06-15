# Test Automation — Design

**Date:** 2026-06-15
**Status:** Approved (brainstorming) → ready for implementation plan
**Branch context:** `week4-siever-qm`

## Goal

Add lightweight, high-ROI automated testing to MFlow without fighting the heavy UI
iteration of the build phase. Two tiers:

1. **Backend logic suite** — fast, hermetic unit/integration tests for the dense,
   expensive-bug logic (the task workflow engine + route guards/validation).
2. **e2e smoke suite** — a small, on-demand browser smoke over the real flour workflow,
   formalizing the existing `verifier-ui` Playwright driver.

## Non-goals (explicitly out of scope for now)

- **CI** (GitHub Actions on push). Everything runs on demand, locally.
- **Firebase Auth emulator.** Not introduced; backend tests avoid auth entirely or mock
  it, and the e2e smoke uses the live stack.
- **Broad React component/unit tests.** The UI churns weekly; low ROI mid-iteration.
- Exhaustive e2e coverage. Two curated scenarios only.

Revisit CI + emulator after the floor pilot stabilizes the feature set.

---

## Tier 1 — Backend logic suite

### Runner & isolation
- **Runner:** Vitest (native TS, watch mode, `expect()` + `vi.mock`).
- **Database:** `mongodb-memory-server` — a throwaway in-memory `mongod` started once per
  run; collections wiped between tests. Hermetic, fast, offline, zero risk to real data.
- **Auth:** engine tests need none (they call service functions directly). Route/guard
  tests **mock the auth middleware** via `vi.mock` so a request header sets
  `res.locals.{role,uid,orgId}` — no tokens, no live Firebase. Routes are exercised with
  **supertest**.

### Enabling refactor
Split `backend/src/index.ts` into:
- `backend/src/app.ts` — builds and **exports** the configured Express `app` (CORS, json,
  routers). No `listen()`.
- `backend/src/index.ts` — imports `app`, connects DB, `app.listen(...)`.

This is the standard pattern that makes routes importable by tests and is a clean
improvement regardless.

### Layout
```
backend/
  vitest.config.ts                 # node env; include src/**/*.test.ts; setupFiles
  src/test/setup.ts                # start memory mongo, connect mongoose, wipe between tests
  src/test/auth-mock.ts            # vi.mock helper: header -> res.locals
  src/app.ts                       # (new) exported Express app
  src/services/taskEngine.test.ts
  src/routes/sublots.test.ts
```

### Coverage
The existing ad-hoc scripts `backend/src/test-gating.ts` and `test-task-engine.ts` are
**absorbed into these tests and deleted** (their cleanup-against-live-DB approach is
replaced by the in-memory DB). `test-db.ts` may stay as a manual connectivity check.

**`taskEngine.test.ts`** (call services directly against memory Mongo):
- `createTasksForJob('flour')` creates the 28-task graph with correct `dependsOn` links
  and initial `ready`/`locked` states.
- `completeTask` on a step unlocks its dependents (e.g. completing grain inspection makes
  the next miller step `ready`).
- **Gating:** completing a QC task with a failing result sets the job `status=qc_hold`
  and leaves downstream tasks `locked` (no unlock past the gate).
- `reopenTask`: success path flips `done`→`in_progress`, re-locks `ready` dependents,
  and writes a `ConfigAuditLog` row (`param:reopened`, prior completionData). Guard paths
  throw on wrong owner, wrong role, non-done task, and when a dependent has already
  started/completed.

**`sublots.test.ts`** (supertest against exported app + mocked auth):
- `POST/PATCH/DELETE /api/sublots` → **403** for non-siever roles.
- `POST` with `drumCount=0` or bad `quality` → **400** `invalid_value`.
- `POST` with unknown jobId → **404 job_not_found**.
- siever happy path: create → list → edit → delete a sub-lot (status codes + persisted
  shape: sequential `index`, `status:pending`).

### Scripts (backend/package.json)
- `"test": "vitest run"`
- `"test:watch": "vitest"`

### New devDeps (backend)
`vitest`, `mongodb-memory-server`, `supertest`, `@types/supertest`.

---

## Tier 2 — e2e smoke suite

### Home & shape
Extend the existing **`verifier-ui` skill** (`.claude/skills/verifier-ui/`) — add a
single `smoke` command to `scripts/drive.mjs`, reusing `signIn`/`openTask`/`FILLERS`.
No new repo dependency, no duplicated driver. It is an **on-demand local check**: requires
the app running (`:4000`/`:5173`) and `/tmp/mflow-creds.json`. Not hermetic, not CI.

### Scenarios (each prints a PASS/FAIL summary)
1. **Happy path** — create a fresh pilot job via the API, then drive the full flour chain
   (grain inspection → pre-run mill clean → mill setup → trial run → trial PSD pass →
   log hopper → full milling run → post-run mill clean → sieve setup → confirm mesh →
   pre-run sieve clean → sieve run w/ one sub-lot → log choker → moisture pass →
   post-run sieve clean → QC Gate 1 pass). Assert the job advances at each step and ends
   at the packer stage with no `qc_hold`.
2. **Gating fail** — fresh pilot job → grain-inspection *reject* → assert
   `status=qc_hold`, downstream `locked`, and it appears in the admin held-jobs list.

### Assertions
Read through the backend REST API, not by scraping UI text: mint an ID token in-process
via the Firebase REST sign-in endpoint (Node `fetch`, non-secret web API key) and
`GET /api/tasks/job/:id` to check job status + per-task states. Screenshots saved to
`/tmp/mflow-shots/` as evidence.

### New driver fillers
Add two `FILLERS` entries used only by the happy path:
- `miller_log_hopper_input` (LogHopperForm — fill grain/choker, save).
- `miller_full_milling_run` (bespoke in TaskCard: Start Milling → click "Milling
  Complete" immediately; the 45-min alert only fires at timer expiry, so it doesn't
  block).

### Safety & limitations (documented in SKILL.md)
- **Never** executes purge/close/go-live (sandbox-blocked and destructive). The smoke
  creates `isTest` jobs it cannot auto-purge → it reports the created job IDs for manual
  purge via `/admin`.
- Depends on the live Atlas + Firebase project and pasted credentials.

---

## Testing this work

Per the standing session preference, the owner participates in testing newly built
features. After implementing each tier, hand off to the owner for a test run (or get
explicit go-ahead) rather than self-verifying.

## Rollout / sequencing

1. Tier 1 first (highest ROI, hermetic): refactor `index.ts`→`app.ts`, add deps + config
   + setup, write `taskEngine.test.ts` and `sublots.test.ts`, delete absorbed scripts,
   confirm `npm test` green.
2. Tier 2: add `smoke` command + two fillers to the driver, document in SKILL.md.
