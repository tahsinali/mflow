# Testing Suite Strategy (design — deferred)

**Status:** Idea parked 2026-06-21. Pick up *after* the remaining feature build. Not yet planned/scheduled.

**Why deferred:** still building features; standing up CI + new test layers mid-feature-churn would thrash. Revisit when the feature set stabilizes.

## Where we are today (baseline — genuinely solid)
- **Backend:** Vitest + `mongodb-memory-server`, per-test collection wipes, ~32 `test-*.ts` files (flat in `backend/src/`), good split of pure-function vs service-integration tests, prod-URI guard (`assertNotProdUri`, `NODE_ENV=test`). `vitest.config.ts`: `fileParallelism:false` (shared in-memory connection), setup at `src/test/setup.ts`.
- **Gaps:** no HTTP/route-layer tests, no frontend tests, no E2E, no CI, no injected clock.

## The linchpin: make side-effecting collaborators injectable seams
Core logic must be testable without touching the outside world.

| Dependency | Strategy |
|---|---|
| MongoDB | `mongodb-memory-server` (already) |
| Firebase Auth/Admin | thin `auth` adapter; tests inject identity (uid + claims) |
| Firebase RTDB (timers) | `timers` interface + in-memory fake |
| Anthropic LLM (PO recs) | mock client; test prompt-build + response-parse as **pure functions** |
| PDF parse/generate | parse fixture PDFs → golden JSON; for generation assert the **structured model**, never the binary |
| **Clock** | inject `now()` everywhere instead of `new Date()` |

> Highest-leverage item for THIS app: inject a clock. Scheduling, PO expiry, rush detection, FY-based challan numbering are all date-driven; `new Date()` in domain code is the #1 flakiness source.

## The pyramid
- **L0 — Pure unit** (widest, ms). Domain logic, zero I/O. Already strong (`durations`, `gst`, `amount-in-words`, `scheduling`, `shortid`, `po-recommend`). Keep business rules in pure functions; push coverage here.
- **L1 — Service/integration** (in-memory Mongo). What exists today. Keep. Don't mock Mongoose — use the real in-memory DB.
- **L2 — HTTP/route contract** (biggest gap). `supertest` against the Express app with `requireAuth` stubbed to populate `res.locals`. Encodes the CLAUDE.md security invariants at the boundary:
  - role gating → 403 for wrong role
  - **multi-tenant isolation** — org A cannot read/mutate org B (expect 404)
  - field allowlists — extra body fields (`isTest`, `orgId`, `createdBy`) ignored, not mass-assigned
  - request validation + error shapes
- **L3 — Frontend** (currently zero). Vitest + React Testing Library + jsdom + **MSW**. Test behavior, not implementation, on high-stakes screens: task-queue claim/handoff, and the **destructive admin flows** (Purge / Go-live confirmations gate the call).
- **L4 — E2E** (few, critical-path only). Playwright + **Firebase emulator suite** (Auth + RTDB) + ephemeral Mongo. Cover the money path: *PO ingest → job creation → miller→siever→packer→dispatch → challan/GRN*. Keep deliberately few.

## Risk-based priorities (where to spend the budget)
1. **Task-engine state machine** — 28-task atomic `findOneAndUpdate` handoffs; exhaustive legal/illegal transitions + concurrent-claim/double-submit.
2. **Multi-tenant isolation** — dedicated cross-org leak suite expecting denial.
3. **Money/tax** — GST intra/inter, invoice values, GRN variance, amount-in-words. Golden tests.
4. **Purge isolation** — already covered (`test-purge-isolation.ts`); the model destructive-logic guard.
5. **Scheduling/date math** — backward scheduling, weekly-offs, holidays, frozen clock.

## Cross-cutting practices
- **Factories over inline literals** — `makeJob(overrides)`, `makeUser(role)` in `factories.ts`. Current tests repeat large literals → refactor-brittle.
- **Naming/tags** — colocate as `*.test.ts` next to source; tag heavier suites (`*.int.test.ts`, `*.e2e.test.ts`) so fast unit runs in watch, CI gates the rest.
- **CI (none today)** — GitHub Actions: `lint + typecheck + L0–L2` on every PR (in-memory mongo, cache mongod binary); `L3 + L4` separate job. Block merge on green. Coverage threshold on services/domain (~80%), not a global 100% chase; don't measure coverage on PDF/LLM adapters.
- **Anti-patterns to avoid** — over-mocking Mongoose, snapshot-testing volatile output (PDFs/timestamps), E2E for logic a unit test covers, shared mutable state across tests.

## Suggested sequencing when picked up
1. Inject a clock (unblocks deterministic date tests) — small, high payoff.
2. L2 `supertest` route-contract harness + first cross-org isolation suite — closes the scariest gap for floor deployment.
3. CI gate — lock it in.
4. Frontend: MSW + RTL on destructive admin flows + task queue.
5. One Playwright critical-path smoke against the emulators.
