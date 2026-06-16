# MFlow — Pending Items / Backlog

Living list of outstanding work, as of 2026-06-15 (branch `week4-siever-qm`).

## 1. Designed, plan ready — not yet built
- (none — SP1 built; see section 3 for testing)

## 2. Not yet designed (need brainstorm → spec → plan)
- [ ] **Delayed / 3-hr sensory quality log (NEW 2026-06-15).** The 3-hr post-milling sensory check
  is delayed + occasional, so it was removed from the gating Intermediate Goods Quality Check (it
  couldn't be captured before the job moved to packing). Re-add it as an **async, non-blocking**
  QM record against a job/batch, logged when the delayed sample is actually evaluated (not every
  batch). Pairs with the QM-notification module (reminder to perform/record it). Captures
  shelf-life/staling sensory for traceability without holding up packing.
- [ ] **"Group by job" toggle for My Tasks (NEW 2026-06-15).** My Tasks now sorts by urgency
  (priority → deadline → waiting time) with light per-job cluster headers. Add an optional toggle
  to switch to an explicit group-by-job view for higher job concurrency (secondary to the default
  priority sort).
- [ ] **QC task notifications + SLA escalation (NEW 2026-06-15, needs comms/notification module).**
  When something is ready for the Quality Manager to act on (e.g. Intermediate Goods Quality Check,
  QC gates), she should get an **alert**. If a QM quality task stays **pending > 24 h**, notify the
  QM again; if **not done within 48 h**, **escalate to the plant manager**. Generalize the
  ready→notify + pending-SLA→reminder→escalation pattern across QC tasks (and likely other roles).
  Depends on the comms/notification module (FCM/WhatsApp per the mill-check production-readiness
  notes); needs a server-side deadline watcher (Cloud Function/cron) + per-task SLA config.
- [ ] **Progress indicators across all worker task forms (NEW 2026-06-15).** Tahsin wants a
  consistent "how much done / how much left" progress bar as a reinforcing mechanism for every
  worker, not just milling/sieving (both done). Apply where a task has a natural quantity target —
  e.g. packing (pouches filled vs job qty), dispatch (boxes vs total) — and a sensible completion
  indicator where there isn't (checklists). Standardize the bar component/pattern.
- [ ] **Ops-manager per-job reconciliation / post-job retrospective (NEW 2026-06-15).** A dedicated
  ops_manager view, one card per job, run **after both milling and sieving complete** — a
  retrospective on "what went well / didn't" for the job. Core is a **milled-vs-sieved variance**
  check: compare milled (grain in, `job.milledTotalKg`) against sieved output (sub-lots) + choker;
  flag when **loss % exceeds an org tolerance** (raw grain-in vs flour-out always differs by yield,
  so the metric is loss beyond tolerance, generalizing the existing Log-Choker mass-balance to the
  job level). Ops manager can **correct mis-entered inputs** (a mill-run's hopper loads, or
  sub-lots) with audit, **or** record a **loss/damage disposition** (qty + reason: milling loss,
  lost drum, spillage) that explains the variance and clears the flag. Open design Qs: tolerance
  metric & per-product expected yield; the ops view/surface (ops_manager currently lands on /tasks);
  edit-vs-disposition model + audit; whether clearing a flag needs sign-off.
  - **Context:** sieving now runs in **parallel** with milling (sieve setup depends on grain
    inspection, not milling completion), so reconciliation only makes sense post-job — hence this
    view, not an in-flow gate.
  - **Related cleanup:** the siever's **Log Choker** step computes a per-step mass-balance against
    `job.milledTotalKg`, which may be 0/incomplete under parallel flow — soften or drop that
    per-step alert; this job-level reconciliation is the authoritative check.
- [ ] **PSD check after sieving, before packing (NEW 2026-06-15).** A required particle-size
  distribution check on the **sieved flour** between sieving and packing — a real QC gate the
  product needs. Decide: per-sub-lot (overlaps Sub-lot QC SP2's per-sub-lot PSD) vs one job-level
  gate; how it relates to the existing `qm_qc_gate_1`; pass/fail → release vs hold. Likely folds
  into SP2's acceptance form. Must be implemented.
- [ ] **Close expired-incomplete jobs — role-restricted (NEW 2026-06-15).** When a job passes its
  `expiryDate` without being completed, allow it to be **closed**, but only by **supervisor /
  ops_manager / plant_manager** roles (not the line operators — miller/siever/packer/dispatcher).
  Applies to **all job types / stages** (milling, sieving, packing, etc.). Decide: close reason +
  audit; terminal "closed_expired" status vs reuse of qc_hold/cancelled; where it surfaces (a list
  of expired-open jobs for those roles); relation to the existing "close held job" valve. Backend
  must enforce the role check (not just hide the UI).
- [ ] **Sub-lot QC SP2 — per-sub-lot QC.** QM queue of pending sub-lots, acceptance form
  (PSD + moisture) per sub-lot, release/hold, quarantine. Replaces single `qm_qc_gate_1` and the
  standalone moisture test.
- [ ] **Sub-lot QC SP3 — packing integration.** Wire released sub-lots into the existing
  *batched* packing flow (packing stays batched, per your decision).
- [ ] **Grain inwarding / inventory module (option B).** Grain *deliveries* as first-class
  inventory records (supplier, lot/batch, quantity, variety) with a **quality check at inwarding**;
  jobs draw from inventory (one delivery → many milling runs). Needed for multi-grain receipt +
  lot traceability. **Not urgent** but required. (Option A — per-job receive-grain capture — built
  separately, see §3.)
- [ ] **Miller in-run fineness + temperature remedy flow.** The miller's lightweight
  Normal/Fine/Coarse check throughout the run, alongside the 45-min temperature check, with a
  remedy → "mark corrected" loop for both temp and fineness. This was "sub-project #2" of the
  PSD/temperature work (we built only the QM bookend PSD). Extends the Week 3 mill-check RTDB
  timer/alert, NOT the task forms — its own effort.

- [ ] **User management screen (plant manager).** Create users (email, name, role),
  assign / change / remove roles, deactivate — replacing the seed-script-only user creation
  today. Backend: Firebase Admin (`createUser` + `setCustomUserClaims`) + the Mongo `User` doc,
  manager-only. Decisions for design: invite vs temp-password flow, role-change propagation
  (custom-claim/token refresh), deactivate vs delete, audit of role changes.

- [ ] **Multi-mill milling subsystem (MAJOR — design next session).** A job runs on many mills
  concurrently. Mill count configurable (seed 10, max 20). Each mill is a first-class record with
  its own lifecycle: **setup → trial → QM PSD approval → running → stopped**. **Mid-run add**: the
  miller can bring a mill online anytime (e.g. start mill #7 while #1–4 run), and it gets its own
  setup + PSD. **Continuous per-mill hopper loading** — miller logs sack counts into whichever mill
  as he loads. **Job milled total = sum of hopper loads across all mills** at "milling complete".
  - Structurally parallels the **sub-lot subsystem**: parallel records + operator management UI +
    per-item QM approval queue. Replaces today's single-machine linear milling steps (mill setup,
    trial run, trial PSD, log hopper, full milling run).
  - **Overlaps to reconcile:** sub-lot **SP2** (same per-item QM-approval pattern); the Week 3
    **mill-check timer** (already per-mill — attach it to these mill records); the **miller in-run
    fineness/temp** item (per-mill, during the run).
  - Suggested decomposition: **MM1** mill records + miller management UI; **MM2** per-mill QM PSD
    approval queue; **MM3** mill-check timer integration + milled-total aggregation.
  - This is what the **continuous Log Hopper Input** folds into (per-mill loading), so that paused
    item is subsumed here — don't build it standalone.
- [ ] **Expiry-today alert ribbon (small, paused mid-build).** Under "My Tasks", show a red ribbon
  when any of the user's tasks belong to a job whose `expiryDate` is today or overdue — helpful when
  the queue has many tasks. (Half-started edit was reverted for a clean tree; ~15 lines in
  `TaskQueue.tsx`.)

- [ ] **Floor orchestration & planning model (MAJOR — DESIGN DONE, no impl plan yet).** Full operating
  model in vault `~/mill-story/ops-design/2026-06-15-orchestration-planning-model-design.md`: PO-driven
  dynamic jobs; per-worker **clearance sets** + **mixed station gating** (fill/seal/carton open;
  batchcode/QC/dispatch gated); **station tag** on tasks; **single-claim vs poolable** task modes;
  **skill-aware pull queue** + least-loaded tie-break; Ops priorities + exceptions (retires mandatory
  daily `PackerStationAssignment` → optional supervisor pin); **per-entry name-pick attribution** on
  shared station tablets (Web NFC badge-tap a later upgrade — needs HTTPS + NFC Android tablets);
  **gaming-resistant idle measurement** (output-cadence; flow-vs-worker idle; claim-without-output
  stall; supervisor gap annotation); **visibility-only** individual data + **team/quality bonus**;
  **capacity / at-risk / person-hours** projection (overtime decision-support); **role → menu registry**
  with management-wide dashboard visibility. Decompose into separate specs→plans→builds. Not built now.
- [ ] **Gamification — Floor Feed + private personal index (DESIGN DONE; vault §9a).** Common all-roles
  phone view: live team/job celebrations, shared daily goal, team/station records ("fastest this
  month"), quality streaks; plus a **private** normalized personal pace index (output vs own 4-wk avg) +
  personal bests. **No public individual leaderboard.** Depends on the **product short-name catalog**
  (org-scoped, plain `shortName`, ~12 seeded) — `shortName` is introduced now in the packing build for
  the unit meta line.
- [ ] **Packing→dispatch tail deferrals (from packing-dispatch build).** (a) **App-generated invoice
  PDF** from job/FG data (needs pricing model + PDF render). (b) **GRN reconciliation** — automated
  client-email GRN parse → invoice-vs-GRN match → discrepancy/loss surfacing. (c) **30-min "log your
  counts" reminder alarm** for the packing loggers (reuse mill-check RTDB+audio timer). (d) **Metal
  Detection + QC Gate 2 as real hard-stop gates** (currently tap-done). (e) Sample-pouch **photo
  upload** (also tracked in §6).

- [ ] **SKU → product mapping; product-level milling/sieving with shared intermediate stock (NEW 2026-06-16 — design next).**
  POs arrive at **SKU level** (e.g. Sharbati 400g / 1kg / 5kg — and the Swiggy "Noice" SKUs are Sharbati too). Multiple SKUs map to **one product** (Sharbati). Today a job is created per PO line (per SKU) and milling/sieving run per job — which is wrong. The production model should split:
  - **SKU → product mapping** (client SKU / PO line → internal product/grain variety). First-class mapping (relates to the `ClientProductMapping` idea in ops-design §5).
  - **Milling + sieving are PRODUCT-level, not SKU-level.** Consolidate all SKUs of the same product (+ delivery window / mill settings) into **one milling target = sum of the SKU purchase weights**, and one sieving flow — the miller sees a single combined target, not three tiny SKU runs. Builds on the ops-design "Milling Consolidation / MillingRun" concept (Module 2).
    - **Simplify miller/siever tasks by showing combined product quantities (NEW 2026-06-16).** The miller/siever UI should present the **merged per-product quantity to mill** (e.g. Sharbati 400g + 1kg + 5kg → one Sharbati target in kg), not separate SKU rows.
    - **Per-day consolidation, NOT global.** Aggregation happens **at a per-day (per delivery-window) level**, not across the whole backlog: if one Sharbati SKU is due today and two more are due two days later, the consolidation is **per due-date bucket** — today's milling target sums only the SKUs needed for today's dispatch, and the later SKUs roll up into their own day. Combine SKUs that share both **product** and **the day their intermediate goods are needed** (see the backward-scheduling item for how that "needed day" is derived).
  - **Packing stays SKU-level** — each pack size is its own SKU with its own batch-code / fill / seal / carton + target unit count.
  - **Shared intermediate-goods stock per product.** Milled+sieved output flows into a **shared "intermediate goods" stock** for the product (e.g. Sharbati atta); the SKU packing jobs **draw it down concurrently**. If 3 packers fill 3 Sharbati SKUs at once they all deplete the same atta and can **run out simultaneously**. So we need to: track intermediate-goods inventory per product (produced by sieving, consumed by packing); handle concurrent depletion (reserve/allocate per SKU? warn or block packing when stock is short? show packers the remaining intermediate stock); and reconcile produced-vs-consumed (ties to the ops-mgr yield reconciliation item).
  - **Model impact:** today's `ProductionJob` ≈ one SKU through the *whole* flow. This separates **product-level production (mill/sieve → intermediate stock)** from **SKU-level packing (draw from stock → dispatch)** — significant rework of the job/workflow model. Relates to: orchestration model, multi-mill subsystem, grain-inwarding/inventory, and per-job reconciliation. Needs its own brainstorm → spec → plan.

- [ ] **Backward-scheduled task due dates from the dispatch date (NEW 2026-06-16 — design next, pairs with SKU→product).**
  Today due dates are coarse (the job carries one deadline). Instead, **derive every task's due date by working backward from the dispatch/delivery date** so each stage finishes a few days early, not all on the wire. Illustrative lead-time offsets (to be made config, per product/stage):
  - **Dispatch** — on the delivery/dispatch date itself (day 0).
  - **Packing** — due **1 day before** dispatch.
  - **Sieving** — due **~2 days before** dispatch.
  - **Milling** — due **~2 days before** dispatch (so intermediate goods are ready ahead of packing).
  - On the day of dispatch, **only dispatch** should be outstanding — milling/sieving/packing already done.
  - **Ties into SKU→product consolidation:** the "needed day" for a product's milling/sieving is set by the **earliest dispatch date among the SKUs** that draw from it, minus the milling/sieving lead time — that derived day is the per-day bucket the consolidation groups on. So scheduling and consolidation must be designed together.
  - **Rush / compressed-lead-time POs (NEW 2026-06-16).** When a PO arrives due **same-day or next-day**, working backward yields task due dates **in the past** (or no room for the normal milling −2 / sieving −2 / packing −1 spread). In that case **don't compute negative dates** — **clamp all upstream task due dates to today**, **flag the job/tasks as URGENT**, and surface them at the top of the relevant My-Tasks queues (tie into the urgency sort + expiry-today ribbon). General rule: `taskDue = max(dispatchDate − leadTime, today)`; if any stage got clamped, mark the job urgent. Decide: a visible "rush" badge; whether to notify supervisor/ops on a clamped job; whether same-day dispatch is even feasible given mill/pack throughput (capacity check — relates to the orchestration capacity/at-risk projection).
  - **Design Qs:** where lead-times live (per-product? per-stage? org default + override); working days vs calendar days (skip weekends/holidays?); how this maps onto the linear task graph (per-task `dueDate` computed at job creation); how the My-Tasks urgency sort + expiry ribbon consume these finer dates; recompute on dispatch-date change. Needs its own brainstorm → spec → plan.

## 3. Built — needs browser testing
- [ ] **Sub-lot QC SP1** end-to-end: set lot size in Product Config (audit), log/edit/delete
  sub-lots on the Sieve Run task (siever), complete the run, role-guard (non-siever rejected).
- [ ] **Edit-last-submission** end-to-end (reopen + prefill, blocked-once-dependent-started,
  successor re-lock, owner-only, audit). (Task 8 of its plan.)
- [ ] **QM bookend PSD** end-to-end: Trial PSD on fresh job `…b91ec6` (#6 ready), QC Gate 1 PSD
  fold, "not tested" path, PSD range editor + audit.
- [ ] **Week 4 core** end-to-end walkthrough (siever/QM forms, gating fail → qc_hold, close held
  job, test-data purge) — the original session goal, only partly done.

## 4. Open product decisions / findings (raised, not resolved)
- [ ] **Finding #1 — Grain Inspection allows PASS with all 8 fields blank.** Decide whether the
  readings should be required before a pass.
- [ ] **Finding #2 — Torn mesh does not halt the line.** `ConfirmMeshForm` records
  `integrity: fail` but the chain proceeds. You leaned toward "force re-do" (replace mesh +
  re-confirm) rather than a full qc_hold — never built.
- [ ] **Finding #5 — `qc_hold` is terminal.** A held job can only be Closed/cancelled; there is
  no "release back into flow / re-inspect" path.
- [ ] **Held sub-lot disposition** (SP2): rework/scrap/re-test decisioning was deferred —
  SP2 only quarantines + flags.

## 5. Known issues / cosmetic
- [ ] `/admin` banner hardcodes **"Mode: PILOT"** — won't reflect live mode.
- [ ] Test-data **purge** RTDB cleanup needs `FIREBASE_DATABASE_URL` in `backend/.env`
  (best-effort today).
- [ ] `psdSpec` / `lotSizeDrums` are supplied by the Mongoose schema default on read, not
  persisted on pre-existing docs — fine for current code, but a future `.lean()` query would
  miss them.

## 6. Previously deferred (tracked in Week 4 spec; ~Week 8)
- [ ] Photo upload — pouch photos + cleaning photos. Mill/sieve clean steps currently show a
  "photo capture will be added later" note in lieu of the real upload.
- [ ] Quarantine disposition workflow; CAR / mycotoxin handling.
- [ ] Server-authoritative form validation (currently client-side).
- [ ] RTDB security re-architecture for the mill-check timer.

## 7. Branch housekeeping
- [ ] `week4-siever-qm` has grown large and is **unmerged / unpushed**. Decide merge vs PR via
  `finishing-a-development-branch` once testing settles.
- [ ] Workflow dependency fixes (sieve-setup ← milling run; label-drums ∥ sieve-run; QC Gate 1 ←
  moisture) apply to **new jobs only**; existing test jobs keep old wiring.
