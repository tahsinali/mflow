# MFlow — Pending Items / Backlog

Living list of outstanding work, as of 2026-06-14 (branch `week4-siever-qm`).

## 1. Designed, plan ready — not yet built
- (none — SP1 built; see section 3 for testing)

## 2. Not yet designed (need brainstorm → spec → plan)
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
