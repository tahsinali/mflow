# MFlow Improvements — Master Implementation Roadmap

> **For agentic workers:** This is a *master roadmap* that organizes 19 change-list items
> (`docs/superpowers/CHANGES-TODO.md`) into dependency-ordered **workstreams**. It is NOT itself a
> bite-sized task plan. Each workstream is a self-contained, shippable unit; generate a detailed
> bite-sized TDD plan (via `superpowers:writing-plans`) for a workstream when you pick it up.

**Source of asks:** `docs/superpowers/specs/` n/a — requirements captured in
`docs/superpowers/CHANGES-TODO.md` (#1–#20).

**Date:** 2026-06-23 (`main`, live in prod). Recon grounded against current code.

## Resolved design decisions (2026-06-23)

- **#1 coding/filling:** batch coding (release + application) must be **complete before pouch
  filling starts**; coding runs early/parallel to the milling track. Filling is the convergence
  point (needs coding done + flour ready).
- **#6 expiry base date:** expiry = **packing date + shelf life**; packing date is a **QM-entered**
  field (not deduced).
- **#4/#10 receiver phone:** dispatch task is removed (#10); receiver phone moves onto the **Challan
  form as optional**.
- **#12 finished goods:** **deferred** (no FG on-hand model exists). Apply adjustment to Raw /
  Intermediate / Packing now. FG inventory tracking captured as **#20** (backlog).
- **Role coverage (QM absence):** solved operationally by assigning `quality_manager` to the plant
  manager's `roles[]`. No code. (Mid-task takeover deliberately not built — YAGNI.)

## Open question still to confirm (low stakes, non-blocking)

- **#1:** does `packer_code_all_pouches` still gate on the sample-pouch QM review (print → photo →
  `qm_review_batch_code_photo`), or only on `qm_release_batch_code`? Default assumption for planning:
  **keep the sample-pouch review** as a gate (it's the QM's check that the code prints correctly
  before mass coding).

---

## Workstream map (recommended execution order)

| WS | Theme | Items | Risk | Size | Depends on |
|----|-------|-------|------|------|-----------|
| **WS-0** ✅ | Quick form/label fixes — **SHIPPED 2026-06-23** | #5, #8, #9, #14, #15 | low | S | — |
| **WS-1** ✅ | Siever card bug — **SHIPPED 2026-06-23** | #3 | low | S | — |
| **WS-2** ✅ | Workflow restructure + dispatch→challan — **SHIPPED 2026-06-23** | #10, #2, #4, #1 | **high** | M | — |
| **WS-3** | Batch-code data & display | #6, #7 | med | M | WS-2 (#1 touches release task) |
| **WS-4** | Stock adjustment + invoice ingestion + nav | #12, #17, #18, #19, #13 | med | L | — |
| **WS-5** | PO overhaul + progress tracking | #11, #16 | **high** | L | WS-0 (#15) |
| **WS-6** | User skills + intentional My Tasks ordering | #21 | med | M | shares files w/ WS-0 (#8, #15) |

Rationale: WS-0/WS-1 are low-risk confidence builders touching isolated files. WS-2 has the highest
blast radius (workflow graph) and unblocks the challan/dispatch story (#2, #4). WS-3 builds on the
release task touched in WS-2. WS-4 and WS-5 are larger, mostly independent subsystems; do after the
workflow is stable. Within WS-5, #11 is the heavy lift — sequence last.

---

## WS-0 — Quick form & label fixes (low risk, do first)

**Goal:** Five small, independent UI/validation fixes that need no schema or workflow changes.

- **#5 Lot entry mandatory (grain inspection).** `frontend/src/tasks/forms/GrainInspectionForm.tsx`.
  Today only `result` gates submit (`disabled={loading || !result}`, ~line 156); lots are optional
  and empty rows filtered out (~lines 64–76). Change: require ≥1 declared lot —
  `ready = !!result && declaredLots.length > 0`. Test: submit blocked with no lot.
- **#8 Remove "who logged this", auto-capture user.** Forms with the manual roster picker:
  `BoxCartonForm.tsx:85–90` and the shared `IncrementalCountLogger.tsx:179–184` (used by fill +
  coding). Replace the "Tap your name" roster with the logged-in user from `useAuth()`
  (`AuthContext.tsx` → `user.displayName`); send it as `loggedByName` automatically. Drops the
  `/users/roster` dependency for these. Test: tally row records the auth user's name without a pick.
- **#9 Box & Carton show packed/sealed qty.** `BoxCartonForm.tsx:52–76` already shows cartoned
  units vs `target` (PO). Gap to confirm with Tahsin: he wants the **sealed** quantity surfaced too
  (from the seal step) so the floor sees packed-vs-sealed-vs-expected, not just cartoned-vs-expected.
  Likely pull the seal-step tally (`packer_seal_pouches`) total alongside. *(Confirm exact numbers
  wanted before building.)*
- **#14 Rename menu item.** `frontend/src/nav/navItems.ts` (~line 47): `'Ingest Purchase Orders'`
  → `'Review Purchase Orders'`. One-line change. (Trivial; can fold into WS-5 nav work instead.)
- **#15 Job name includes PO number.** Jobs show `shortId` (e.g. `SH-7`) via
  `services/shortId.ts`; `poNumber` is already stored on `ProductionJob` (`routes/po.ts:294`).
  Surface `poNumber` in the job label on task cards / My Tasks (frontend display join, similar to
  the existing `shortLabel` join in `/tasks/my`). Decide format e.g. `SH-7 · PO-1234`. No schema
  change (poNumber already present).

**Ships as:** independent commits; each is its own reviewable unit.

---

## WS-1 — Siever task cards disappear bug (#3)

**Goal:** Cards stop vanishing after each sub-step in the siever account.

**Root cause (identified):** `VarietyRunCard.tsx:154` passes `onStart={onComplete}` to its inner
`TaskCard`. On **start**, that triggers the parent `TaskQueue.fetchTasks()` refetch immediately
(`TaskQueue.tsx:61–78`); if the next sub-step hasn't unlocked yet, the card is filtered out of the
active list and disappears until the 30s poll / manual refresh brings it back.

**Fix direction:** decouple the start refetch from the completion path so starting a task updates it
in place (optimistic local state) rather than refetching-and-filtering; or have the refetch preserve
in-progress cards. TDD: reproduce with a fixture where starting sub-step N leaves N+1 briefly locked;
assert the in-progress card stays rendered. *(Investigate fully at build time per
systematic-debugging — root cause above is the hypothesis, not yet proven by a failing test.)*

---

## WS-2 — Workflow restructure: dispatch → challan, batch-code parallelization (#10, #2, #4, #1)

**Goal:** Production workflow ends at Box & Carton; the challan becomes the dispatch action; the
batch-code track runs early and in parallel; challan eligibility actually works.

**Highest blast radius — touches the task graph. Sequence the sub-steps:**

1. **#10 — end at Box & Carton, remove dispatch task.**
   - `backend/src/workflows/flour.ts`: remove the `dispatcher_dispatch` task (seq 28); Box & Carton
     becomes the terminal task.
   - `backend/src/services/taskEngine.ts:262–273`: remove the `dispatcher_dispatch` completion
     handler (the `status: 'dispatched'` write + `maybeCompletePo` + `consumeReceivedLot:dispatch`).
     Re-home the outsourced `consumeReceivedLot` + `maybeCompletePo` to **challan finalization**
     (`routes/challans.ts`) so flow-through consumption still happens on dispatch-via-challan.
   - On Box & Carton completion, set the terminal job state the challan reads (see #2) and surface
     the message: *"Congrats! Job completed. Ask supervisor to provide the Challan and dispatch the
     goods."*
2. **#2 — fix challan eligibility.** `routes/challans.ts:25` filter
   `{ status: 'completed', dispatchState: { $ne: 'dispatched' } }` is broken: nothing ever sets
   `status: 'completed'` (Box & Carton at `taskEngine.ts:205` only writes packed totals). Re-key
   eligibility to **packing-complete** (Box & Carton done — e.g. set a terminal status there, or key
   off `packedUnits > 0` + no challan). Pairs directly with #10's terminal-state write.
3. **#4 — receiver phone → challan, optional.** Add optional `receiverPhone` (and driver/truck if
   wanted) to the challan create form (`frontend/src/.../challan` create UI) + `routes/challans.ts`
   POST body allowlist. Remove the required check from the (now-deleted) `DispatchForm`.
4. **#1 — batch-code parallelization.** `backend/src/workflows/flour.ts`:
   - `qm_release_batch_code` (seq 18): drop `dependsOn: ['qm_flour_moisture_test']` → make it a
     root task (alongside `qm_grain_inspection`).
   - `packer_code_all_pouches` (seq 22): keep dependency on the sample-pouch review chain (per open
     question) but ensure that chain no longer transitively waits on the moisture QC (it won't, once
     release is root).
   - `packer_fill_pouches` (seq 23): add `dependsOn: ['packer_code_all_pouches', 'qm_flour_moisture_test']`
     — filling now waits on **both** coding-complete and flour-ready (convergence point).
   - Verify `taskEngine` unlock logic (`taskEngine.ts:338–359`) handles the new multi-dependency
     fan-in correctly.

**Heavy testing area:** these are graph changes. Use the route-contract harness + a full
job-walk fixture asserting the new unlock order. Re-seed demo data (`seed-m6-challan.ts`,
`seed-packing-job.ts`) to match the new terminal state.

**Migration note:** existing in-flight prod jobs with a live `dispatcher_dispatch` task — decide
whether to migrate or let them drain on the old graph.

---

## WS-3 — Batch-code data model & display (#6, #7)

**Goal:** QM enters packing date + shelf life (expiry derived); packer sees mfg/expiry/MRP.

- **#6 Release Batch Code form.** `frontend/src/tasks/forms/ReleaseBatchCodeForm.tsx` (fields at
  14–17, 33–48; validation 19–20). Add **packing date** (QM-entered, required). Replace the
  **expiry date** input with **shelf life** (e.g. days or months). Derive
  `expiryDate = packingDate + shelfLife`. Persist `packingDate`, `shelfLifeDays`, derived
  `expiryDate` on the job — `taskEngine.ts:275–292` already records release fields onto
  `ProductionJob` (`batchCode`, dates, MRP); extend the allowlist + `ProductionJob` schema
  (`models/ProductionJob.ts`) with `packingDate` / `shelfLifeDays`.
- **#7 Batch-coding application display.** `frontend/src/tasks/forms/BatchcodeForm.tsx:10,15–18`
  currently shows only `task.jobId?.batchCode`. Also display **mfg date, expiry date, MRP** (now all
  on the job from #6). Read-only pills next to the code. No backend change beyond ensuring
  `/tasks/my` (or the task payload) includes those job fields.

**Depends on WS-2** only because #1 also edits the release task; do WS-3 after to avoid churn on the
same file. Otherwise independent.

---

## WS-4 — Stock adjustment, invoice ingestion, stock nav (#12, #17, #18, #19, #13)

**Goal:** Adjust on-hand across the 3 tracked stock types; add packing-material invoice ingestion;
fold invoice add-paths into the stock pages; consolidate PO-raising menu.

- **#12 Inventory adjustment (Raw / Intermediate / Packing).** Intermediate already has it
  (`StockAdjustment` model, `POST /stock/adjustments`, `StockView` panel). Extend the same pattern:
  - **Reason set** → unify to the five required reasons (**Found stock, Lost stock, Data Correction,
    Damaged, QC Failed**) across all three. Update `routes/stock.ts:12` `REASONS`; add adjustment
    to Raw (`RawMaterialLedger` reason `adjustment` exists — add UI + signed-delta route on
    `RawMaterialsStockPage`) and Packing (`MaterialLedger` — add an `adjustment`/signed route + UI
    on `MaterialsView`). Both increase & decrease (signed delta) with required reason + `createdBy`.
- **#17 + #19 Packing-material invoice ingestion (one feature).** Today packing stock is manual /
  PO-receipt only — **no invoice PDF path**. Build it by mirroring the raw-material vendor-invoice
  flow (`routes/vendorInvoices.ts`, `parseVendorInvoice`, `VendorInvoiceDraft`,
  `VendorInvoiceUploadPage`/`ReviewPage`) for packing materials → writes `MaterialLedger` receipts.
  Then present **two add options on the Packing Materials Stock page** (`MaterialsView.tsx`):
  **manual** and **invoice PDF** — no separate menu link.
- **#18 Raw-materials add-paths inside the stock page.** Remove the **Vendor Invoices** menu item
  (`navItems.ts:57`); surface the upload inside `RawMaterialsStockPage` as one of two options
  (**manual** inwarding, already there, + **invoice PDF**, already exists at
  `VendorInvoiceUploadPage` — just relocate the entry point).
- **#13 Consolidate "raise PO" into one menu link.** Today separate entries (`Packing Material POs`
  at `navItems.ts:55`, raw-material PO flows under raw-materials). One link → ask PO type:
  **raw material / repacking / outsourced / packing material**, then route to the right create flow.

**Nav reorg is shared** across #18/#19/#13 — do the `navItems.ts` changes once, coherently.

---

## WS-5 — PO overhaul + progress tracking (#11, #16)

**Goal:** Explicit PO dates, multi-step ingest with create/discard, re-ingest overwrite, delete;
plus a per-PO progress page.

- **#11a Dates.** `services/poParse.ts` currently extracts `deliveryDate` + `poExpiryDate` via
  Claude. Change: **stop extracting dates** in the parser. Force the user to enter **PO expiry
  date** and **PO dispatch target date** (new field) in review. App-wide, **use only dispatch
  target date** — audit `PoListPage`/`routes/po.ts:168` (shows `poExpiryDate`) and
  `ProductionJob.deliveryDeadline` derivation (`po.ts:292`, currently `poExpiryDate`) → switch
  display + scheduling to dispatch target date. `PoDraft` schema gains `dispatchTargetDate`.
- **#11b Multi-step ingest.** Today: upload → review → create (already 2-step-ish). Make explicit:
  ingest → **Create PO / Discard**; on Create, **prompt to create jobs**; add **delete PO + jobs**
  (no delete route exists today — `routes/po.ts`) with a **warning if any task is completed**.
- **#11c Re-ingest.** Today dedup **blocks** re-ingest of a `created` PO (`services/poDedup.ts`).
  Change to **overwrite** associated jobs (no duplicates) with a warning that **job progress will be
  erased**. Needs a job-replace path + the delete capability from #11b.
- **#16 Track Progress page.** New page showing per-active-PO completion. Reuse `services/poMonitor.ts`
  (`buildMonitorRows` already computes per-PO job/task state + risk) as the data source; add a
  progress visual (progress bar or pie per PO). Benefits from **#15** (PO number in job names) for
  readability.

**Heaviest workstream — #11 touches parser, model, ingest UI, job lifecycle, delete, and re-ingest
semantics.** Sequence #16 (read-only, low risk) before #11c (destructive overwrite) if you want an
early win.

---

## WS-6 — User skills + intentional My Tasks ordering (#21)

**Goal:** Assign skills to users; surface skill-matched, due-sooner, flow-stable task cards first.

**Two parts:**

- **21a Skills on users.** Add `skills[]` to the user (Firebase custom claim + Mongo user doc;
  mirror the `roles[]` many-to-many pattern from the multi-role work). Add a skill picker to the
  **Users & Roles** page (`/admin/users`, `frontend/src/admin/...` + `routes/users.ts`). Define a
  **skill → taskType mapping** (start hardcoded in a shared module, e.g. `services/skills.ts`):
  milling→`miller_milling`, sieving→`siever_*`, batch-coding→`packer_code_all_pouches`,
  filling→`packer_fill_pouches`, sealing→`packer_seal_pouches`, cartoning→`packer_box_and_carton`.
  Skills are **affinity only** — they do NOT change `canDoTask` gating.

- **21b Ranking in `/tasks/my`.** Today the queue order is incidental
  (`routes/tasks.ts:/my` + `TaskQueue.tsx` render). Replace with a **deterministic** comparator,
  precedence locked 2026-06-23 (amended 2026-06-23 to add the fresh-arrival layer — see 21d):
  0. **Fresh arrival (21d)** — a task that just dropped from an upstream step sits **above everything,
     including the engaged job** (Tahsin's call: a new handoff interrupts current flow rather than
     waiting below it). Outermost layer.
  1. **Engaged-job pin (stability)** — the job the user is actively progressing (in-progress task /
     recent action) is grouped and pinned so its cards don't reorder mid-flow. Was outermost; now
     sits just under fresh arrivals.
  2. **Skill match trumps urgency** — among the rest, taskType ∈ user's skills sorts ahead of
     non-skill tasks.
  3. **Due date** — earlier first within a tier.
  4. **Deterministic tie-break** (jobId + sequence) so the order is reproducible across 30s polls.

- **21c Completion dwell → move-to-bottom (card lifecycle).** *(Added 2026-06-23; supersedes the
  WS-2 box&carton flash-message attempt — generalize the dwell message to ALL task completions, not
  just the terminal step.)* On completing a task, the card must:
  1. **Dwell in place for 2s, pinned at the top** (consistent with the 21b engaged-job pin — the
     just-finished card is the most-engaged, so it stays put during the dwell), showing the message
     **"Task Completed. It will be moved to the end of your list"**.
  2. After the 2s dwell, **slide down to the bottom of the list** in the normal reorder animation,
     landing as a **tap-to-reopen** entry (today's "Completed — tap to reopen" section, `reopenable`).
  - **Current state to change:** `TaskCard.tsx` plays a `phase: idle→done→removing` animation
    (~1.3–1.8s) that **fades the card out** (`maxHeight:0`), then `TaskQueue.fetchTasks()` drops it
    from `/tasks/my` and it reappears in the separate `reopenable` block (`/tasks/reopenable`,
    rendered at `TaskQueue.tsx:195–225`). The new behavior replaces fade-out-then-reappear with
    **dwell-in-place → animate to bottom of the same list**, so the card visibly travels to its
    reopen position rather than blinking out and showing up elsewhere.
  - **Open design qs (resolve at build via brainstorming):** does the completed card animate as a
    single continuous list-reorder (e.g. FLIP/`layout` animation) or dwell→remove→insert-at-bottom
    with a slide-in? How does this interact with the consolidated `VarietyRunCard` runs (siever/
    miller) whose completed steps fan out? Keep the 2s dwell + exact copy fixed; the travel
    mechanism is the implementation choice.

- **21d Fresh-arrival badge + top-sort (card lifecycle).** *(Spec'd 2026-06-23; build WITH 21b — it is
  the outermost layer of the same comparator, so it must not be a separate ad-hoc rule.)* When a task
  **just dropped from a prior step**, surface it loudly so handoff latency can't hide it.
  - **What "fresh" means:** a `ready`, not-yet-started task the user **hasn't seen before** — keyed off
    `task.readyAt` (already on the Task model; no backend change). Client-side only.
  - **Don't badge the whole queue on first load:** on first-ever mount, seed a baseline (acknowledge all
    currently-visible task IDs / max `readyAt`) in `localStorage` per user, so only tasks arriving *after*
    you've looked get badged.
  - **Sort:** fresh arrivals pinned **above everything incl. the engaged job** (layer 0 of 21b). Multiple
    simultaneous arrivals: newest `readyAt` first.
  - **Clear on engage:** the badge + top-pin persist across the 30s polls until the user **starts/opens**
    the task (it leaves `ready` on start, so this is largely automatic; persist an acknowledged-IDs set in
    `localStorage` to survive reloads). Decision: clear on *engage*, not on mere view — a glance shouldn't
    kill the cue.
  - **Just-landed only — NOT aging.** This badge means "newly arrived." A task **sitting ignored too long**
    (buffer-burn / SLA risk) is a *different* signal owned by the **watch-tower** (`poMonitor`); do not
    conflate them under one color. An aging treatment on My Tasks, if wanted, is a separate amber pass.
  - **Copy:** punchy primary badge (e.g. **"⚡ Your move"**) with the full **"Act now to avoid delaying the
    workflow"** as one-line subtext. No sound/vibration (audio-suppression precedent — pings wear thin).
  - **Timeliness:** bounded by the existing 30s `/tasks/my` poll (up to ~30s late). Real-time push is a
    bigger lift, not worth it now.

**Decisions settled (2026-06-23):** within-role specialization is the intent; skills are
**affinity/soft-boost only** (never touch `canDoTask`); **skill > due date** (no debate); engaged-job
pinning is the stability mechanism (group-by-job + pin, not a third sort key). **Cleaning is included
as a skill now** even though no cleaning task exists yet — the cleaning checklist is a separate future
item (#22); assigning the skill now lets us route cleaning work to good cleaners when it lands.

**Build-time (low stakes):** skill catalog fixed vs configurable; mapping hardcoded vs config (start
hardcoded). No brainstorm needed — design is settled.

**Shares files with WS-0:** #8 (My Tasks forms) and #15 (job label in My Tasks) touch the same
view; sequence WS-6 near WS-0 or after it to avoid churn.

---

## Cross-cutting reminders (apply in every workstream)

- **Security rules (CLAUDE.md):** `orgId` from `res.locals`, `createdBy` from `res.locals.uid`,
  explicit field allowlists, atomic task transitions, role checks on start+complete.
- **`isTest` footgun:** any new job-creating path must set `isTest` explicitly.
- **Frontend verify with `npm run build`** (`tsc -b`), not `tsc --noEmit`.
- **Test layer:** extend the L2 route-contract harness for new/changed routes; re-seed demo data
  after workflow-graph changes (WS-2).
- **Deploy caution (memory):** prod deploy ships the whole working tree — check `git status` and
  confirm readiness before commit/deploy; land workstreams on branches.
