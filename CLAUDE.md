# MFlow — Claude Operating Manual

## Project Overview

MFlow is a role-based production operations app for MillStory flour mill. 9 roles, 28-task flour workflow, deployed to the floor in 8 weeks at 2h/day.

**Owner:** Tahsin Ali (tahsin@millstory.in)
**Repo:** ~/code/mflow/ (private GitHub repo under tahsin.ali@gmail.com)
**Live work queue:** `docs/superpowers/BACKLOG.md` — the source of truth for what's next (groom this).
**Roadmap:** `docs/superpowers/plans/2026-06-14-mflow-implementation-plan.md` — the original pre-project 8-week *forecast*, kept as a coarse milestone/history view only (NOT maintained at task granularity; reality has diverged). Per-feature design → `specs/`, per-feature build plans → `plans/`.

## Where Design Docs & Plans Go

Code lives at `~/code/mflow/`; the Obsidian notes vault is separate at `~/mill-story/`. Follow this split when writing docs:

- **Implementation specs & plans** (per-feature/per-week build plans tied to this code) → **stay in this repo** under `docs/superpowers/specs/` and `docs/superpowers/plans/`. This is the default for the `brainstorming` and `writing-plans` skills — do NOT redirect them elsewhere. They version-control with the code they describe.
- **Domain/product design** (app-agnostic ops vision, WBS, HACCP — the "what & why") → lives in the vault at **`~/mill-story/ops-design/`**. Read it for context (`2026-06-11-ops-app-design.md`, `2026-06-12-wbs-design.md`); only edit it there.

Rule of thumb: if it describes *how to build the code*, it belongs in this repo. If it describes *what the mill operation should be*, it belongs in the vault.

## Tech Stack

- **Frontend:** React 19 + Vite + TypeScript + **Tailwind v4** (use `@import "tailwindcss"` in CSS, `@tailwindcss/vite` plugin — NOT v3 config file or `@tailwind` directives)
- **Backend:** Express 5 + TypeScript + Mongoose (MongoDB) + **Firebase Admin v14** (modular imports only — `import { initializeApp } from 'firebase-admin/app'`, NOT `import admin from 'firebase-admin'`)
- **Auth:** Firebase Auth (Email/Password) with custom claims (role, orgId, displayName)
- **Database:** MongoDB Atlas M0 (Mumbai) + Firebase RTDB (Singapore) for real-time features
- **Hosting:** Firebase Hosting (frontend) + Cloud Run `mflow-api` (backend, region `asia-south1`) — **LIVE in prod** at `mflow.web.app` (the `mflow-millstory.web.app` site was retired 2026-06-22; `mflow.web.app` is the single canonical URL)

## Starting Dev Servers

Always need two terminals:
```bash
# Terminal 1 — backend
cd ~/code/mflow/backend && npm run dev
# Expected: "MongoDB connected" then "Server running on port 4000"

# Terminal 2 — frontend
cd ~/code/mflow/frontend && npm run dev
# Expected: Vite dev server at http://localhost:5173
```

## Parallel Work (worktrees)

This repo is worked on from multiple Claude sessions at once. To keep them from
sharing files, **new features go in an isolated git worktree, never in the
primary checkout.** A worktree isolates the *working directory*; it does not
isolate branches, merges, or deploys.

- **Primary checkout `~/code/mflow` is the integration + deploy point.** It stays
  on `main`. Don't do feature editing here — reserve it for merging and
  deploying, so a deploy from here is always integrated `main` and never ships
  someone's half-finished work (`gcloud run deploy --source` and `firebase
  deploy` ship the whole working tree of wherever they run).
- **When asked to start a new feature, offer to provision a worktree** via the
  `/feature <name>` command (it runs `git worktree add ~/code/mflow-<name> -b
  feat/<name> origin/main` and prints the path). The feature is then worked on
  in a **separate session launched with its cwd set to that worktree** — a
  command can create the worktree but cannot start the session; the user does
  that last step.
- **Rebase feature worktrees onto `main` often** (`git fetch && git rebase
  origin/main`) so conflicts stay small.
- **Integrate + deploy only from the primary checkout, after merge.** Always
  `git status` first — a shared checkout can carry changes another session made.
- **Clean up after merge:** `git worktree remove ~/code/mflow-<name>` then
  `git branch -d feat/<name>` (the lowercase `-d` refuses unmerged branches — a
  safety net; don't force with `-D` without confirming the work is dead).
- **Session self-check at startup:** `git rev-parse --show-toplevel` and
  `git branch --show-current`. A feature session sitting in `~/code/mflow` on
  `main` is in the wrong place — it should be in its worktree.

## Security Rules (never break these)

- `orgId` always comes from `res.locals.orgId` (Firebase token claim) — NEVER from `req.body`
- `createdBy` always from `res.locals.uid` — never from request body
- Explicit field allowlists on all `Model.create()` calls — no `...req.body` spreads
- Task state transitions use atomic `findOneAndUpdate` with condition filter (no blind updates)
- Role check on both start AND complete for task routes
- Error details logged server-side only — opaque codes to client (`task_start_failed` etc.)
- CORS restricted to explicit origin list via `CORS_ORIGINS` env var

## Key Architecture Decisions

- **Task workflow:** Linear 28-task graph per production job. Tasks are `locked` → `ready` → `in_progress` → `done`. Unlocking is automatic when all dependencies complete.
- **Role routing:** All task-based roles (miller, siever, packer, dispatcher, inventory_manager, quality_manager, supervisor) route to `/tasks` → `TaskQueue` component
- **Firebase RTDB:** Used for real-time features (mill check timers). Timer path: `/timers/{orgId}/{taskId}`
- **MongoDB:** All persistent business data (jobs, tasks, users, equipment, org)

## Workflow-Change Checklist (run EVERY time you touch the task graph or a task's terminal/gating behavior)

Editing `workflows/flour.ts` (the graph) or a task's completion side-effects ripples into many silent
wirings. Walk this list every time — most breakages are things that go *quiet*, not things that crash.

1. **Module load / derived graphs.** `repack`/`blend`/`outsourced` build from shared arrays and grab
   tasks by name (`flourWorkflow.find(t => …)!`). Removing a task turns those into `undefined!` and
   crashes at import. Rebuild each derived graph; run the graph-shape tests (`test-workflow`,
   `test-ws2-workflow-restructure`, `test-fill-parallel`).
2. **All four modes.** Trace the change through in_house/packing-only, `repack`, `blend`, `outsourced`.
   Shared `PACKING_AND_DISPATCH` propagates automatically; outsourced/blend usually need manual rewire.
3. **New-jobs-only drain.** Every simplification is new-jobs-only — in-flight jobs keep their old tasks.
   Keep the removed taskType registered: `GATING_TASK_TYPES`, frontend `taskForms`, `durations.ts`,
   `TaskCard` display maps + `PACK_TASK_TYPES`, `skills.ts`. Gate new behavior on a field only the new
   form sends (e.g. `completionData.result`) so legacy completions are untouched.
4. **Terminal / gating behavior.** If a task became gating or terminal: guard FG/rollup side-effects on
   `result !== 'fail'`; a fail must set `qc_hold` and return early (no FG, no downstream unlock); confirm
   `releaseHeldJob` reopens the right `heldByTask`.
5. **Alarms / flags.** (a) Does the `qc_hold`/shortfall/reconcile flag still emit from the *new* owner?
   (b) Are any flags now firing on a path they shouldn't (suppress on fail)? (c) Any escalation/sweep
   that alarmed on the removed task now orphaned/stale? (d) Does the `flagEmail` alarm→email bridge still
   cover it?
6. **Reporting / analytics (read-by-taskType goes blind when a record moves).** Traceability PDF +
   on-screen trace (`tracePdf.ts`, `trace/traceLabels`), QM dashboard (`qualityDashboard` CHECKPOINTS —
   and keep packer tasks OUT of the quality-team perf set), QC digest (`qcDigest`), `poTracer`/`poMonitor`
   stage maps, `productionProgressDb`/`productivityDb` stage maps, `dailyReview`, challan/dispatch
   fields.
7. **Route validation (`routes/tasks.ts` /complete).** Zero-output (`OUTPUT_PRODUCING_TASKS`), flour gate
   (`FLOUR_GATED`), skill gate, sensory/photo/override checks — do they still apply to the moved task?
8. **Seeds / demos.** `stageJobToStep(…)` calls and demo seeds referencing the removed taskType break at
   runtime — repoint or delete.
9. **Verify.** Backend `npx tsc --noEmit`; frontend `npm run build`; the targeted test set + a new test
   for the new behavior; `verifier-ui` for the worker flow.

## Roles & Users (seeded)

| Email | Role | 
|-------|------|
| tahsin@millstory.in | plant_manager |
| shobhit@millstory.in | ops_manager |
| vedika@millstory.in | quality_manager |
| sonu@millstory.in | supervisor |
| raja@millstory.in | supervisor |
| miller@millstory.in | miller |
| inventory@millstory.in | inventory_manager |
| siever@millstory.in | siever |
| packer@millstory.in | packer |
| dispatcher@millstory.in | dispatcher |

Passwords were randomly generated at seed time — check terminal output from seed-users.ts run.

## Build Status

The full 28-task flour workflow (auth, task engine + handoffs, all role UIs, miller/siever/packer/dispatch, PO lifecycle, materials/stock, HACCP gates) is built, merged to `main`, and **live in prod** (Firebase Hosting + Cloud Run). This section is intentionally NOT a per-week checklist — it went stale weekly. For what's done vs. next, read the live queue at `docs/superpowers/BACKLOG.md` (source of truth) and the coarse roadmap at `docs/superpowers/plans/2026-06-14-mflow-implementation-plan.md`.

## TypeScript Rules

- Backend: `npx tsc --noEmit` before every commit. (`strict: true`, `module: commonjs`, `target: ES2020`.)
- **Frontend: verify with `npm run build` (`tsc -b && vite build`), NOT `tsc --noEmit`.** The build's
  `tsc -b` (project-references / `tsconfig.app.json`) is stricter and catches errors `tsc --noEmit`
  misses — a real one (`MillStatusBar` role typing) only surfaced at deploy-time `npm run build` after
  passing `tsc --noEmit` repeatedly. Always run the actual build before claiming the frontend is green.
- Firebase Admin v14: all imports must be modular (`firebase-admin/app`, `firebase-admin/auth`)

## Seeding Scripts (backend/src/)

- `seed-org.ts` — creates MillStory Bangalore org (slug `millstory-bangalore`) + 5 mill Equipment docs
- `migrate-org-rename.ts` — one-off: rewrites Firebase claims + Mongo orgId when renaming an org slug
- `seed-users.ts` — creates 5 core users (plant mgr, ops, QM, supervisor, miller)
- `seed-more-users.ts` — creates remaining 4 roles (inv mgr, siever, packer, dispatcher)
- `seed-test-job.ts` — creates a Ragi Flour job with 28 tasks for testing
- `set-leave-policy.ts` — one-off: switches LEAVE BALANCES on for an org (`settings.leave`). The
  deployed backend already gates accrual and the which-balance prompt on `accrualFrom`, so this
  script alone turns leave on in prod with no deploy. Dry run by default; refuses to move
  `accrualFrom` earlier without `--force` (that back-credits the whole roster). Superseded by the
  in-app editor (`PATCH /api/hr/leave/policy`) once that is live.
- **Test-data convention (`isTest`):** test data is keyed off the **production job**, not standalone rows.
  - `ProductionJob.isTest` **defaults to `true`** at the schema level. App routes (`jobs.ts`, `po.ts`) override this per-org: `isTest = settings.mode === 'pilot'` read inline (so live-mode jobs are real; there is no longer an `isPilotMode`/`orgMode.ts` helper). **Footgun:** any *new* code path that creates a job without explicitly setting `isTest` inherits the `true` default and becomes invisible test data (e.g. filtered out of Watchtower). Always set it explicitly.
  - **Master/config models default `isTest: false`** (`Vendor`, `PackingMaterial`, `MaterialBom`, `MaterialPO`, `PoDraft`, `StockAdjustment`, `StockFlag`, `Driver`, `Truck`). These are reference data you build once and carry across go-live, and **"Purge test data" never touches them** — even if a row is tagged `isTest: true`. Routes do NOT pilot-tag them.
  - **Purge scope** (`services/testData.ts`): only test *jobs* + their operational children — tasks, sub-lots, pack tallies, mill runs, job-linked `MaterialLedger` consumption, job-linked `SystemFlag`, and test-job `Challan` (matched via `lines.jobId`). A seed that wants purgeable test data should create a test **job** and hang rows off it; throwaway test master/config rows must be cleaned up by hand.

Run any with: `cd backend && npx ts-node src/<script>.ts`

## Local Credentials

- `backend/.env` — MongoDB URI + Firebase project ID + CORS origins (gitignored)
- `frontend/.env` — Firebase client config (gitignored)
- gcloud ADC configured for tahsin@millstory.in (needed for Firebase Admin to work locally)
