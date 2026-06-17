# MFlow — Pending Items / Backlog

Living list of outstanding work, as of 2026-06-17 (`main`, pushed to origin).

## 0. Shipped 2026-06-17 (on `main`)
- **Backward-scheduled per-task due dates** — stage tags on the workflow; working-day math
  (off-days + seeded 2026 holiday calendar); per-task `dueDate` = `max(dispatch − stage offset, today)`;
  rush-clamp + **RUSH** badge; org-level offsets editable in `/admin`; backfill script.
  (Spec/plan: `…-backward-scheduling*`.)
- **Intermediate-goods stock (per-variety atta)** — stock **derived** from existing primitives
  (`Σ sieved SubLots − Σ packed + Σ adjustments`, keyed on `grainVariety`); no new ledger store.
  Shortfall **projection** over configurable `stockHorizonDays` from packing/sieving due dates;
  `StockView` (`/stock`). **L1b:** packer declared-empty cross-check + remaining-stock bar +
  supervisor flag (`StockFlag`) resolution. **L2:** in-app low-stock alert banner for miller/siever.
  (Spec: `…-intermediate-goods-stock-design.md`; plan: `…-stock-ledger-l1a.md`.)
- **Outsourced jobs** — per-job `outsourced` flag (spice default); `receive → incoming-goods check
  → pack → dispatch` (bypasses mill/sieve/grain-inspection); new `inbound` scheduling stage + offset;
  incoming check is a gating QC; receipts feed the stock ledger tagged `outsourced`. In-house milling
  now shared across flour/spice/mix. (Spec: `…-outsourced-jobs-design.md`.)
- **Reliability / dev** — purge RTDB-hang **fixed** (Mongo-first delete + bounded fire-and-forget
  timer cleanup); **ADC preflight** (`npm run check:adc`, folded into `dev.sh`); real `npm test`
  (3 assertion suites: scheduling, purge-cleanup, stock); stock/scheduling **seed script**.

## 1. Designed, plan ready — not yet built
- (none)

> **Roadmap milestones still open** (vs the original 8-week forecast — production engine is now
> *ahead* of plan, but the "usable by the floor" pieces remain): **Week 6** — PO ingestion,
> job-creation UI, Ops Manager job board (scheduling + consolidation done). **Week 7** — grain
> inwarding + dedicated Inventory Manager screen, FCM notifications. **Week 8** — **deploy to
> Firebase Hosting + real-team pilot (never deployed; runs local-only)**. Rough priority for "real
> team using it": job-creation UI → deploy → notifications → PO ingestion.

## 2. Not yet designed (need brainstorm → spec → plan)

### Ops Manager / Week 6 — the remaining vision
- [ ] **PO ingestion.** PDF/email upload → Claude parse → auto-create jobs. **This is where the
  SKU→product catalog/mapping belongs** — a first-class catalog (client SKU string, e.g. "Noice
  Sharbati 400g" → internal product + grain variety + pack size). NB: we **deliberately skipped a
  standalone SKU→product model split** — `grainVariety` already serves as "product" for
  milling/sieving consolidation and the stock ledger, so the catalog is only needed once PO
  ingestion has to map incoming SKU strings.
- [ ] **Ops Manager UI.** Unified job board across stages (the ops_manager currently lands on
  `/tasks`).
- [ ] **Floor orchestration & planning model (MAJOR — DESIGN DONE in vault, no impl plan).** Full
  operating model: pull-queue routing, mixed station gating, single-claim vs poolable modes,
  skill-aware queue, capacity/at-risk projection, gaming-resistant idle measurement, role→menu
  registry. See `~/mill-story/ops-design/2026-06-15-orchestration-planning-model-design.md`.
  Decompose into separate specs.
- [ ] **Notification / comms module (FCM/WhatsApp).** Unblocks several items below; also upgrades
  **stock L2** from in-app banner → real push, and enables **QC SLA escalation**. Needs a
  server-side deadline watcher (Cloud Function/cron) + per-task SLA config.

### Production / quality
- [ ] **Sub-lot QC SP2 — per-sub-lot QC.** QM queue of pending sub-lots, acceptance form
  (PSD + moisture) per sub-lot, release/hold, quarantine. Replaces single `qm_qc_gate_1` + standalone
  moisture test. (Held sub-lot disposition — rework/scrap/re-test — was deferred with it.)
- [ ] **Sub-lot QC SP3 — packing integration.** Wire released sub-lots into the batched packing flow.
- [ ] **PSD check after sieving, before packing.** Required particle-size check on sieved flour;
  decide per-sub-lot vs job-level gate; likely folds into SP2.
- [ ] **Ops-manager per-job reconciliation / retrospective.** Run after milling + sieving complete;
  milled-vs-sieved variance vs an org tolerance; correct mis-entered inputs or record loss/damage
  disposition. (Now pairs naturally with the stock ledger's produced-vs-consumed view.)
- [ ] **Miller in-run fineness + temperature remedy flow.** Lightweight Normal/Fine/Coarse check
  through the run alongside the 45-min temp check, with a remedy → "mark corrected" loop.
- [ ] **Grain inwarding / inventory module.** Grain *deliveries* as first-class inventory (supplier,
  lot/batch, qty, variety) + quality check at inwarding; jobs draw from it. (Distinct from the
  intermediate-goods stock, which is the *flour* pool — this is the *grain* pool.) Not urgent.
- [ ] **Delayed / 3-hr sensory quality log.** Async, non-blocking QM record against a job/batch,
  logged when the delayed sample is evaluated; pairs with the notification module.
- [ ] **QC task notifications + SLA escalation.** Ready→notify + pending-24h reminder → 48h escalate
  to plant manager. Depends on the notification module.

### UI / UX gaps
- [ ] **Job-creation UI (with the outsourced toggle).** Today jobs are created via API/seed only;
  the `outsourced` flag rides the API (spice-default) but there's no form. Needs a create-job screen
  with the Outsourced toggle (pre-set by category) + the scheduling/SKU fields.
- [ ] **User accounts for real individuals + role-assignment UI (plant manager).** Today users are
  generic role-alias mailboxes (`siever@millstory.in`, `packer@millstory.in`, …) created only by seed
  scripts. Move to **named individual accounts** (real person name + email), each **assigned a role**
  (a person can have one role; multiple people can share a role). Build a plant-manager screen to:
  create a user (name, email, role), assign / change / remove a role, and deactivate. Backend:
  Firebase Admin (`createUser` + `setCustomUserClaims` for role/orgId) + the Mongo `User` doc;
  manager-only, role-change propagation (custom-claim / token refresh), deactivate vs delete, audit
  of role changes. **Migration:** map existing role-alias logins to individuals (or run both during
  transition). Ties into per-entry **name attribution** already present on shared-tablet packing
  (`PackTally.loggedByName`) — individual accounts make that attribution real rather than a free-text
  name pick.
- [ ] **Progress indicators across all worker task forms.** Consistent "done / left" bar everywhere
  (milling/sieving have it) — packing (pouches vs target), dispatch (boxes vs total), checklists.
- [ ] **"Group by job" toggle for My Tasks.** Optional explicit group-by-job view (secondary to the
  default urgency sort).
- [ ] **Expiry-today alert ribbon (small, paused mid-build).** Red ribbon under My Tasks when a
  task's job `expiryDate` is today/overdue. (~15 lines in `TaskQueue.tsx`.)
- [ ] **Vendor master** (outsourcing) — replace the free-text vendor on the receive form.

### Gamification
- [ ] **Floor Feed + private personal index (DESIGN DONE; vault §9a).** Live team/job celebrations,
  shared daily goal, records, quality streaks; private normalized personal pace index. No public
  individual leaderboard. Depends on the product short-name catalog.

### Packing → dispatch tail
- [ ] (a) App-generated **invoice PDF** (needs pricing model + render). (b) **GRN reconciliation**
  (client-email GRN parse → invoice-vs-GRN match). (c) Metal Detection + QC Gate 2 as **real
  hard-stop gates** (currently tap-done). (d) Sample-pouch **photo upload**.

## 3. Older built work — still needs browser testing (pre-2026-06-17)
- [ ] **Sub-lot QC SP1** end-to-end (lot size config + audit; log/edit/delete sub-lots; role-guard).
- [ ] **Edit-last-submission** end-to-end (reopen + prefill, successor re-lock, owner-only, audit).
- [ ] **QM bookend PSD** end-to-end (Trial PSD, QC Gate 1 PSD fold, range editor + audit).

## 4. Open product decisions / findings (raised, not resolved)
- [ ] **Finding #1** — Grain Inspection allows PASS with all 8 fields blank.
- [ ] **Finding #2** — Torn mesh records `integrity: fail` but the chain proceeds (force re-do?).
- [ ] **Finding #5** — `qc_hold` is terminal: a held job can only be Closed/cancelled; no
  release-back / re-inspect path.

## 5. Known issues / cosmetic
- [ ] `/admin` banner hardcodes **"Mode: PILOT"** — won't reflect live mode.
- [ ] `psdSpec` / `lotSizeDrums` supplied by schema default on read, not persisted on pre-existing
  docs — fine today, but a future `.lean()` query would miss them.
- [ ] **Backend RTDB needs valid gcloud ADC** — if expired, backend RTDB ops fail (the purge no
  longer hangs on it, and `npm run check:adc` / `dev.sh` now warn). RTDB security re-architecture for
  the mill-check timer still pending.

## 6. Previously deferred (~Week 8)
- [ ] Photo upload — pouch + cleaning photos (clean steps show a placeholder note).
- [ ] Quarantine disposition workflow; CAR / mycotoxin handling.
- [ ] Server-authoritative form validation (currently client-side).
