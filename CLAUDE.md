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
- **Hosting:** Firebase Hosting (frontend) + Cloud Run `mflow-api` (backend, region `asia-south1`) — **LIVE in prod** at `mflow-millstory.web.app` / `mflow.web.app`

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
- **Test-data convention:** any seed that creates *test* data must set `isTest: true` on every standalone row it writes (`PackingMaterial`, `MaterialBom`, `MaterialLedger`, `Vendor`, `StockAdjustment`, `MaterialPO`, `StockFlag`, `Driver`, `Truck`, `PoDraft`). Job rows already set `isTest`; job-children and `SystemFlag` are purged via the test-job ids; `Challan`/`PoDraft` also match via their job links (`lines.jobId` / `createdJobIds`). At runtime these standalone rows are auto-tagged in pilot mode via `services/orgMode.ts` (`isPilotMode`) — same logic that tags jobs. The admin "Purge test data" button (`services/testData.ts`) relies on this — untagged standalone rows will not be swept.

Run any with: `cd backend && npx ts-node src/<script>.ts`

## Local Credentials

- `backend/.env` — MongoDB URI + Firebase project ID + CORS origins (gitignored)
- `frontend/.env` — Firebase client config (gitignored)
- gcloud ADC configured for tahsin@millstory.in (needed for Firebase Admin to work locally)
