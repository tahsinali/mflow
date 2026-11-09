# MFlow — Pending Items / Backlog

Living list of outstanding work, as of 2026-06-20 (`main`, pushed to origin).

## NEXT — 2026-11-09 inventory follows dispatches: follow-ups (Tahsin deferred to a new session)

LIVE (rev mflow-api-00566): packing and raw stock deduct per dispatch (`services/dispatchBackflush.ts`, every
dispatch writer calls `syncChallanStock`). Grain lands only on the material's seed lot ("unassigned"); milling runs
never change a grain total (Tahsin: the team records dispatch reliably, not milling). Catch-up since 2026-09-26 has
been applied: 51 packing and 39 raw materials are now negative because lifetime shipped exceeds received.

1. **Physical count** of the negative items (Tahsin). Then check whether receipts are being missed.
2. **UI:** show the seed lot as "Unassigned (shipped)" wherever lots appear.
3. **P1, one "owed per PO = qty − dispatchedByPo" helper:**
   - flour pool + Milling Planner/Mill to stock (`services/stock.ts`, `millingDemand.ts`; deduct shipped kg)
   - low-stock alert demand (`availability.ts`, `routes/materials.ts` alerts, `inventorySweep.ts`)
   - Demand Dashboard (`demandDashboard.ts`) and Daily Review delivery (`deliveryOutcomeDb.ts`, `productionProgressDb.ts`)
4. **P2:**
   - FG stock/value: white-label lots never debited by job-free dispatch; retire produced FG
   - MIS `pnl.ts` costing reads `job.grainVariety`; pass the SKU's variety
   - recall trace for job-free POs (decouple spec G3)
5. **P3:** Watch Tower RETIRED 2026-11-09 (scheduler `watchtower-sweep` paused, nav + page route removed, /sweep no-op).
   Still to retire or repoint: poMonitor/poTracer, throughput/Worker Trends, coded/packed tiles, QM order
   panels.

## BUILT, NOT DEPLOYED — 2026-09-21 leave switched on + employee leave applications + wage-type tabs

Worktree `~/code/mflow-leave-fix`, branch `feat/leave-fix`. Spec:
`docs/superpowers/specs/2026-09-21-leave-switch-on-and-applications.md`.

- **The leave feature had never been switched on.** `settings.leave` was unset on every org, and
  nothing in the app could write it — no route, no admin control, no script, only a banner naming
  a database path. Both reported symptoms (leave taken deducts nothing; no month-start accrual)
  are that one missing write: `accrueThrough` and `leaveTrackingEnabled` are both gated on
  `settings.leave.accrualFrom`. Ledger, accrual, debit and their tests all shipped in August 2026
  and sat dark for six weeks with every screen looking like it worked.
- **`PATCH /api/hr/leave/policy` + a policy panel on the Leave page** (HR_WAGES_ROLES). Rates in
  halves, 0–31. Moving the start month backwards answers `409 confirm_backfill` with the month
  count and needs `confirm: true` — accrual walks every completed month from the floor in one read,
  so a floor set months back is a windfall for the whole roster. The save credits immediately.
- **Accrual stays in ARREARS** (Shobhit, 2026-09-21) — September's days land 1 October. No code
  change. Accepted consequence: first-month leave shows a negative balance until month end, which
  is allowed by design.
- **August is frozen, September gets tagged** (Shobhit, 2026-09-21). `GET /hr/leave` returns
  `untypedDays` — paid-leave days with no type, from the accrual start month onward ONLY — with a
  casual/annual picker on the Leave page. Tagging goes through the existing disposition route, so
  there stays exactly one writer of a leave debit.
- **Employees now apply for their own leave, choosing the balance** (Shobhit, 2026-09-21: "goes as
  a request to plant manager"). `AttendanceDay.leaveRequest`, modelled on `wfhRequest`: a pending
  request writes no disposition and blocks month close. Multi-day applications are decided whole
  via `groupId`. Approver = `LEAVE_APPROVAL_ROLES` (plant_manager + hr, the latter as cover);
  every attendance role can SEE the queue via `canApprove: false`. Weekly offs and holidays inside
  a requested range are skipped, not charged. Email on submit and on decision.
- **Monthly / Daily tabs on the month grid and the payout.** The close and its blockers stay
  whole-month; the tabs are a reading lens. **Carries a real bug fix:** a whole-column bulk
  disposition used to hit the entire roster, so marking a holiday while reading the monthly tab
  silently gave daily wagers a zero-pay day. Now scoped to the visible group.
- **SICK LEAVE added as a third type** (Shobhit, 2026-09-21), configurable on the web like the
  others — its own org rate, its own per-worker override, its own balance, and applicable for by
  the worker. No special rules (no certificate threshold, no separate approver): every extra rule
  is one more thing the approver has to know. `unauthorisedReason: 'unwell'` is deliberately NOT
  sick leave and stays separate — it is an uncleared absence, not an approved paid balance.
- **The leave types are now ONE list.** A balance was a literal `{ casual, annual }` that every
  consumer destructured, so a third type touched eighteen call sites. `services/leave.ts`
  `LEAVE_TYPES` + `rateField()` is now the source; `LeavePolicy.rates` and `LeaveBalance` are
  `Record<LeaveType, number>`; accrual, the policy route, wage overrides, both grids, the pickers
  and the CLI all loop. A fourth type is ~6 lines.
- **Still to do before deploy:** browser verification (`verifier-ui` needs the seeded passwords),
  then HR must actually set the policy — the code changes nothing until somebody picks a start
  month. 51 leave tests green; both builds clean.

## SHIPPED — 2026-08-21 daily-wage-only overtime + salary-optional wage rows (live: mflow-api-00359-s27 + hosting)

Three floor-reported fixes on the Employees/attendance path. Merge `2291a20`.

- **Overtime is a DAILY-WAGE entitlement only** (`services/otApproval.ts otEligible`, off
  `User.wageType`). Eligibility had never been modelled: the OT baseline compared worked minutes to
  `dailyHours` for everyone, so salaried staff booked overtime whenever they stayed late. The
  Monthly/Daily control on Employees IS the overtime switch now. Enforced on derivation AND on
  hand-marking (`400 ot_not_eligible`); clearing to 0 stays open so pre-gate rows can be cleaned up.
- **The gate is NOT retroactive, deliberately.** An ineligible worker's existing `otMinutes` is
  FROZEN, not zeroed — zeroing strands `otDecision.state: 'pending'` on a day showing 0 minutes:
  unapprovable, unrejectable, blocking close forever. The DECIDE route stays ungated for the same
  reason. **16 unsettled monthly-worker OT rows (Sonu 8, Vedika 7, Shobhit 1, all Aug 2026) were
  live at ship and still need rejecting by hand** — nothing was approved, so no pay is affected.
- **A wage row no longer requires a salary.** Week off / shift start / hours / grace live on the wage
  row, which required `monthlyWage` — so for 16 of 17 daily workers a week off could not be saved at
  all, and it failed SILENTLY (grid dropped blank-rate rows, toast said "Saved N", reload wiped the
  edit; the drawer said "Saved <name>"). `monthlyWage` is now three-state like `shiftStart`: number
  sets, `null` clears, absent leaves alone. Stored **ABSENT, never 0** — 0 is a real salary that pays
  zero and clears the close blocker. Reverses two tests that pinned the old invariant.
- **Trade accepted knowingly (Shobhit, 2026-08-21):** a wage row is what enrols someone into payroll
  (`enrolledWorkers` reads `WorkerWage.distinct`), so saving one enrols them UNPRICED — attendance
  materializes and the month cannot close until they are priced. The confirm dialog names them and
  says so. **The first grid save after this deploy is the consequential one** — it will generate a
  large unresolved-days queue for those 16.
- **The grid now sends ONLY CHANGED ROWS.** It used to send every writable row, harmless while a
  blank salary meant "skip" — now it means "create a pay record", so one edit would have enrolled the
  whole unpriced roster in a single click.
- **Shift start made findable.** It shipped in `e2bcfc8` but the grid column was labelled just
  "Shift" and nobody could find it. Renamed + explained, banner naming daily workers with none, chip
  per roster row. The "no rate on file" banner now keys off the SALARY, not row existence — otherwise
  an unpriced row drops the worker off the one warning that still applies.
- **HR's input stays the committed MONTHLY figure for both types** — the day rate is derived per
  month as `monthlyWage / workingDays` and floats with the calendar (₹13,000 Sunday-off = ₹500/day in
  Aug, ₹481.48 in Jul, ₹520 in Nov). No per-day input exists anywhere; `dailyRate` is retired.
- **Not browser-verified at ship** — `verifier-ui` was not run; 1811 backend tests + both builds green.

## SHIPPED — 2026-08-20 per-worker wage model + bulk rate editing (live: mflow-api-00358-snz + hosting)

Replaces the flat divisor-26 pay rules with what the mill actually pays.
Design: `docs/superpowers/specs/2026-08-20-wage-model-and-bulk-rate-editing-design.md`. Merge `45662e6`.

- **monthly** = salaried employee: full salary, unauthorised leave docked only PAST a per-worker
  grace allowance (`WorkerWage.absenceGraceDays`, default 0 so the deploy granted nobody a rise).
- **daily** = `monthlyWage / that worker's working days × days present`. Working an own off day pays
  MORE than the salary — it is a rate basis, not a ceiling. Do not "fix" totals above salary.
- **Both types price off `monthlyWage`.** The stored `dailyRate` is a retired input, `$unset` by any
  write so no stale per-day rate can survive and be read.
- **Working days are per worker** (`WorkerWage.weeklyOffDay`): month − their own off day − holidays.
  **No org-level fallback by design** — monthly staff are all Sunday, daily workers vary, so an
  org-wide value is wrong for one group either way. `settings.attendance.absenceDivisor` is orphaned.
- **An unset off day is a BLOCKER, never a guess:** `computeMonth` flags `missingOffDay` and prices
  nothing, `openItems` blocks close and names them, `autoDisposition` auto-marks nothing so the day
  reaches a human. This makes the `weeklyOffDays ?? [0]` trap unreachable rather than merely fixed —
  `??` does not fire on prod's `[]`, so any fallback would count all 31 August days and cut every
  affected rate ~16% silently.
- **Employees gains an inline rate grid**: salary / hours / shift / week off / grace / pay TYPE across
  the whole roster, one Save behind a diff confirm, live per-day column showing the divisor used.
  Blank-salary rows are skipped, never written as 0 — a wage row is what enrols someone into payroll.
  Backed by `POST /reports/wages/bulk` with per-row results. `WorkerWage` also gained `updatedBy`.

**ON DEPLOY every prod worker had no `weeklyOffDay`, so payout showed ₹0 for all of them until the
grid was filled in.** Intended (blank is a blocker) but jarring — set off days first thing.

- **A human disposition can never be auto-corrected later.** `materializeRange` skips
  `dispositionSource: 'human'`. So an attendance backlog fix must NOT bulk-mark weekly offs: a
  blanket-Sunday pass permanently locks a wrong off day onto every daily worker whose day differs.
  Pinned by a test in `src/test-wage-model.ts`.
- **Not browser-verified at ship** — `verifier-ui` was not run; backend 1802 tests + both builds green.
- Reclassifying the floor monthly→daily is the dangerous follow-up: monthly pays regardless of
  dispositions, daily pays `dayRate × present`, so re-typing before attendance is dispositioned
  produces a near-zero payout from correct code. Count `present` days first.

## SHIPPED — 2026-08-05 geo-fenced attendance, Phase 1 (live: mflow-api-00253-677 + hosting)

Workers punch in/out from **My Warehouse → Punch In/Out**; irregularities go to an ops review queue.
This is the *capture* half of attendance → payout. **No pay is computed yet** — Phase 2.
Spec: `docs/superpowers/specs/2026-08-05-geo-attendance-design.md`. Merge `d15605a`.

- **Supersedes the 2026-08-01 punch-machine plan.** No weekly export upload, no parse pipeline.
  Identity is the Firebase UID, so the CSV name-matching problem never arises.
- **A punch is never blocked.** Location classifies it — `inside` / `outside` / `unknown` — and
  anything not `inside` queues for review. A vague GPS fix is `unknown`, **never** `outside`:
  "we don't know" must not become "they weren't here". Fence default is a deliberately generous
  200 m because a metal-roofed mill gives 50–200 m of error.
- **Server owns `at` and `verdict`.** Phone clocks are wrong and a client-side "I'm inside" is
  forgeable. The client sends coordinates + accuracy, nothing else.
- `AttendancePunch` is append-only; `AttendanceDay` is derived and recomputed on every write, but a
  recompute never touches `resolution`/`history` — it cannot erase a supervisor's decision. A shift
  is keyed to its **punch-in** date so a night shift stays one day.
- **Review gated to supervisor/ops_manager/plant_manager. No `hr` role was added** — irregularities
  are ops work; HR only matters at payout. Revisit if a real HR person joins.
- **Prod fence is SET**: `12.879658, 77.739229` @ 200 m — the mill *entry gate*, not the Maps place
  pin (~85 m off) and emphatically not a Maps URL's `@lat,lng` camera centre (~279 m off in the URL
  it came from). Re-run with `MONGODB_DB=mflow npx ts-node src/seed-attendance-fence.ts`.
- **Attendance is not job-tied** → `isTest` defaults false and it stays OUT of the test-data purge.
  Purging a pilot job must never destroy a payroll month.
- `backend/src/test-attendance.ts` — 21 pure-logic checks (fence geometry, IST date boundaries,
  session pairing across midnight). All green.
- **OPEN — blocks full payroll coverage:** workers with no MFlow login cannot be paid from this.
  `User` requires a unique `firebaseUid`, so supervisor-marking only works *on behalf of an existing
  user* (covers dead phones / forgotten punches, not account-less people). Decision: create logins
  for everyone being paid. Confirmed acceptable by Shobhit 2026-08-05 — to be solved on the floor as
  logins roll out.
- **NOT yet verified in the field.** No punch has been made from a real phone inside the mill. First
  task: stand at the gate, punch, read the recorded `distanceM`. If honest punches approach 200 m,
  widen the radius in **System Admin → Attendance & geo-fence** (config, not a deploy).

## SHIPPED — 2026-08-03 self-service password change (live: mflow-api-00251-vtj + hosting)

Every role can now change their own password from the drawer footer (`/change-password`), instead of
the plant-manager-gated admin reset being the only path. Verified end-to-end on a real account in prod.
Spec: `docs/superpowers/specs/2026-08-03-self-service-password-change.md`. Merge `d625d2f`.

- `PATCH /users/me/password` — no role gate, always targets `res.locals.uid`. Requires the current
  password (verified via Identity Toolkit REST — the Admin SDK can set a password but never check one)
  and revokes refresh tokens on success. Admin reset kept as the recovery path; **both now audit** to
  `ConfigAuditLog` under `scope: 'account_security'`, storing only `'self'`/`'admin_reset'`.
- **Cloud Run now needs `FIREBASE_WEB_API_KEY`** (same value as the frontend's `VITE_FIREBASE_API_KEY`;
  not a secret — it already ships in the bundle). Missing → `503 password_check_unavailable`, fails
  closed. Set it with `--update-env-vars`; `--set-env-vars` replaces the whole set and would wipe
  `MONGODB_URI` / `CORS_ORIGINS` / `RESEND_API_KEY`.
- **Accepted limit:** `requireAuth` verifies tokens offline, so an ID token issued *before* a change
  stays valid until it expires (≤1h). Deliberate — closing it costs a Firebase lookup on every
  authenticated request. Do NOT "fix" this by adding `checkRevoked: true`; see the spec.
- **No forgot-password flow, by design** — floor logins have no reachable inbox. Recovery is a
  plant-manager reset, so supervisors need to know that.

## SHIPPED — 2026-07-10 ops-polish batch (live: mflow-api-00097-c58 + frontend 0dbf9f0)

Ad-hoc live-usage fixes/features raised interactively with Tahsin, all committed to `main` + deployed
(targeted suites + tsc + build green per change; full suite not re-run). See memory `mflow_ops_polish_jul10`.

- **#15 remainder flow — DONE earlier + hardened here.** Makeup children now inherit parent PO
  `sourceAllocations` + suffix the parent id (SH-24 → SH-24a); a PO no longer auto-completes while a
  short job still owes a makeup, so "Produce remainder" stays available across partial loads.
- **Dispatch attribution root-cause fix.** `dispatchedToPo` over-credited a PO from consolidated
  multi-PO challans (summed every line), hiding makeup jobs from Prepare Dispatch. Now attributes each
  line to the PO its job serves. (Was the real cause behind SH-1/SH-31 "not dispatchable".)
- **PO risk badge** factors dispatch deadline + outstanding qty (past-due & unshipped → BEHIND) + skips
  dead all-cancelled drafts. **PO Progress** sorts by dispatch date then risk.
- **Dispatch History** filters/dates by ACTUAL dispatch date + "Dispatched On" column.
- **"Received By"** stamped on goods receipt + shown on PO cards (all 4 receive routes).
- **Find a Job** page (`/jobs`) + `/trace/:code` deep-link. **Client filter** on All/My Tasks.
- **Stock Alerts** page (`/stock-alerts`, all users, all stock types); low-stock banner removed from My
  Tasks; packing alerts show category (front/back label). **Batch codes** mapped for jowar/khapli/2x
  protein/chilla/mp-wheat.
- **Short codes** now rolling 1..99 per variety (no weekly reset) — see memory `mflow_short_code_scheme`.
- **Prod data one-offs:** reopened PO-121961 (undo premature short close) + gave SH-31 allocations;
  discarded 2 phantom duplicate PoDrafts.

## 0. Team-usage feedback — 2026-06-26 (1-day pilot — ALL SHIPPED to branch `feat/team-feedback-2026-06-26`)

15 items from the team's first day on the system, captured with Tahsin. **STATUS: all built + committed
on branch `feat/team-feedback-2026-06-26` (off `main`), backend 292 tests green + frontend builds clean
throughout. NOT yet deployed or browser-tested — that's the next gate.** Commit refs noted per item.
#4 was investigated and PARKED (not reproducible — see below). Original brainstorm #10 (batch-code
correction/reissue) was dropped; Tahsin folds it into a future "automate batch-code creation" design.
Numbering is the brainstorm order. Cross-refs point at existing line-items so we don't double-track.

> Commit map: #14 `b9a7ebe` · #15 `7675f14` · #11 `7289e55` · #13 `d7d431a` · #9 `9b39183` ·
> #1/#12+#2+#3 `fd47001` · #7/#8 `23bcbd6` · #10 `a3907d0` · #6 `c2aca86` · #5 (this commit).

### Tier 1 — Data-integrity bugs (fix first)
- [ ] **#14 — Multi-mill consolidation skips raw-grain consumption (BUG, confirmed live).** The
  consolidated-milling path (`method: 'milling_host'` lead job + `merged:true` followers) never calls
  `consumeInHouseMilling`, so **no grain is deducted for the whole merge group, and no discrepancy flag
  is raised**. Standalone milling consumes correctly (proven by live ledger rows), so it's specifically
  the merge path. *Confirmed on prod (`millstory-bangalore`):* PO `MBFPO150419` (jobs SH-10/11/12) +
  lead SH-4 (`BLRPO118169`) — host run milled **2,580 kg sharbati**, `rawmaterialledgers` consumption
  rows = **0**; declared lot `GRN-WH-001` still full/open. Hook lives at `taskEngine.ts:221-229`
  (`miller_milling && !skipMillRollup`). **Fix:** (a) run consumption on the merge path, debiting each
  member job's declared lot for that job's milled share; (b) add a reconcile/flag for any dispatched
  in_house job with an empty grain ledger (defense-in-depth, so the next missed path screams instead of
  drifting); (c) **one-off correction** for batches already milled/shipped un-consumed. Relates to M5
  Slice 4a (shipped `consumeInHouseMilling`).
- [~] **#4 — FG marked dispatched before challan — INVESTIGATED, PARKED (not reproducible).** Traced
  live (2026-06-26): FG qty (`recordDispatch`), job `dispatched` status, and the FG value report's
  `dispatched` flow are each written in EXACTLY ONE place — the challan `POST /:id/dispatch` action
  (challans.ts:138-142); every `dispatched` ledger row carries a valid `challanId` to a real dispatched
  challan with millisecond-matching timestamps. The floor dispatch task was removed (WS-2 #10). Prices
  are set for the live SKUs. The "value zero before challan" Tahsin saw is consistent with everything
  having already been dispatched at view time (on-hand correctly 0). **Parked at Tahsin's call** — bring
  back if reproduced. **One real latent risk noted for #15:** box & carton completing with `packedUnits=0`
  (no carton tally) creates NO FG lot via `recordProduction` → a job shows zero FG even pre-challan;
  guard against zero-count cartoning belongs with #15.
- [x] **#15 — Quantity-aware completion + remainder flow. SHIPPED** (shortfall flag + PO-tracker surface +
  Produce Remainder backorder child; hardened 2026-07-10 — see SHIPPED section at top). Job completion is purely task-graph-driven:
  `packer_box_and_carton` sets `status:'completed'` with **no check that `packedUnits >= targetUnits`**
  (`taskEngine.ts:239-266`), and a completed job **can't be reopened** (`reopenTask` throws "Job not
  editable" for non pending/in_progress — `taskEngine.ts:642-659`). So short-fills complete silently and
  the remainder is effectively lost. **Partial _dispatch_ of fully-produced goods already works**
  (`dispatchState ∈ {not_dispatched, partially_dispatched, dispatched}`, multi-challan via
  `Challan.lines[].dispatchedUnits`) — this is specifically partial _production_. Fix: (a) flag the
  shortfall at box&carton + surface on the PO tracker so the PO isn't silently "fulfilled"; (b) add a
  **"produce remainder"** action that spawns a backorder child job for `target − packed` linked to the
  same PO — **don't** reopen completed/dispatched jobs (preserves FG/challan audit integrity).

### Tier 2 — Features
- [ ] **#5 — GRN reconciliation as a standalone Production page (per-challan).** Today GRN only lives on
  the challan screen and **vanishes after dispatch** (M6 shipped it there). Make it a persistent last menu
  item under Production: table of all challans, **paginated 25**, search bar. Columns: *Challan# · PO# ·
  Dispatch date · Dispatched value · Upload GRN · GRN value · Discrepancy (dispatched − GRN)*. **Per-challan**
  (a PO has multiple dispatches). **Hard PO-match guard:** refuse upload if the GRN's PO ≠ the challan's PO.
  Cross-ref M6 (Dispatch Documents & GRN Reconciliation).
- [ ] **#7 — Merge Metal Detection into the QC Gate card.** Kill the click tax — fold MD in as the last
  checkbox alongside seal check / foreign particles on the final QC card. **Guardrail:** keep MD as its own
  **discrete logged pass/fail result** (it's a HACCP CCP — don't let it dissolve into a soft checkbox; the
  audit trail must still show a distinct MD verdict). Cross-ref "Packing → dispatch tail (c)".
- [ ] **#10 — Enrich the task drop-strip + 1-click submit for repetitive tasks.** Strip shows the urgent
  pill + dispatch-by date + an inline action button (don't let it resize/jump — floor stability rule).
  **1-click "pass with defaults"** for **grain inspection** (default pass) and **trial PSD** (default
  normal/pass), "open full form" always available. **Guardrails:** make PASS cheap but **FAIL forces the
  full form**; record it as a distinct **quick-pass** (honest audit trail, lets us spot rubber-stamping);
  soft sensory checks only — never metal detection / QC gate.

### Tier 3 — UX / display (cheap, high daily payoff)
- [ ] **#1 — Task goal = PO dispatch-by date** (+ SKU name + PO#) on every task card. *Decided:* dispatch
  date unifies everyone toward one goal. Tradeoff accepted: individual stages won't headline their own
  backward-scheduled due date (revisit a secondary "you owe it by" line only if workers pace to ship-date
  and squeeze a downstream stage).
- [ ] **#12 — Drop expiry date from worker cards, show dispatch-by instead** (trial-PSD card showed expiry).
  Generalize: **sweep all worker cards** for stray expiry-date displays → standardize on dispatch-by.
  (Same theme as #1 — do as one sweep.)
- [ ] **#2 — Cartoning completes like any task.** The terminal task currently vanishes into an ephemeral
  "ask your supervisor for challan" toast; instead push it into the **Completed** section like every other
  task, with the handoff cue trimmed onto the card ("→ Hand to supervisor for challan").
- [ ] **#3 — Darker Completed-card color + stronger section separation.** Current light blue is too faint.
  Keep it a non-urgency cool tone (color = urgency on the floor) and lean on a divider/header for the split.
- [ ] **#9 — PO Tracker card expansion: add current open task + its age.** Keep "X of Y steps done"; drop
  the redundant product-status line; add the **current open job task and how long it's been open** (the
  actionable "where's the holdup, for how long"). Needs a task ready/start timestamp — verify it exists.
- [ ] **#11 — Show PO created date/time on the PO cards** under the donuts (`createdAt`, IST).
- [ ] **#13 — Auto-populate MRP in the release-batch-code card** from the per-SKU price master
  (`ClientSkuMapping`) — pre-fill, leave editable for one-off overrides.

### Tier 4 — Compliance / trivial
- [ ] **#6 — Challan form: vehicle storage condition** — OK / Not OK / Notes + a **required photo**
  (HACCP evidence: vehicle cleanliness / cold-chain).
- [x] **#8 — Rename "QC Gate 2" → "QC Gate".** *(name confirmed; trivial, pair with #7.)*

> **Grouping notes for execution:** #7 + #8 are the same card (do together). #1 + #12 are one
> dispatch-by sweep. Tier-1 bugs (service-layer + a data backfill) should NOT share a branch with the
> Tier-3 frontend polish.


## 0. Shipped 2026-06-20 (on `main`, pushed)
- **🚀 DEPLOYED TO PRODUCTION — live at https://mflow.web.app** (also `mflow-millstory.web.app`).
  Frontend → Firebase Hosting (multi-site); backend → **Cloud Run** `mflow-api` (asia-south1,
  scale-to-zero, attached SA, no key file); Secret Manager (Mongo URI + Anthropic key); Hosting
  `/api/**` rewrite → Cloud Run; `$10/mo` budget alert. Required a **project-scoped DRS org-policy
  override** + linking billing ("My Billing Account 1"). Plan: `…2026-06-20-deploy-cloud-run-hosting.md`.
  Redeploy: `firebase deploy --only hosting` (FE) / `gcloud run deploy mflow-api --source backend
  --region asia-south1` (BE). **Post-deploy fixes** (a long debug): (1) **frontend API base** baked in
  `localhost:4000` (`VITE_API_URL` in `.env` + `import.meta.env.PROD` unreliable under rolldown-vite)
  → switched `api/client.ts` to **runtime `window.location.hostname`** detection; (2) **`millRuns.ts`
  route shadowing** — `PATCH /:id` (miller) declared before `PATCH /config` (plant_manager) captured
  `/config`, so the mill-check-interval save 403'd → moved `/config` above `/:id`; audited all routers
  (only millRuns affected; added guard comments to `materials`/`productConfig` early `/:param` routes).
  **Lesson:** verify the frontend with `npm run build` (`tsc -b`), not `tsc --noEmit` (now in CLAUDE.md).
- **Multi-role user admin — follow-ups.** Password reset (`PATCH /users/:id/password`, plant-manager,
  Firebase `updateUser`) + per-row "reset pw" UI; reworked Users-page feedback (sticky success/error
  banner, in-flight button locking — fixes the off-screen-error "no feedback" bug). Browser-verified
  end-to-end (list, edit-roles, deactivate/reactivate, pw validation). Also: setting the local ADC
  **quota project** unblocked Firebase Auth Admin locally, and all 10 existing accounts' Firebase
  **claims** were refreshed to `roles[]` (full parity with their migrated Mongo docs).
- **Per-SKU short labels on task cards.** `ClientSkuMapping.shortLabel`, editable in the SKU Catalog
  screen (`PATCH /sku-catalog/:id`); `/tasks/my` attaches each job's short label via a read-time
  `clientSku` lookup so edits reflect immediately; task + consolidated run cards show
  `shortLabel || product`. `test-sku-shortlabel` covers the join. Editor browser-verified.
- **Dropped per-product `ProductConfig.shortName`** (half-wired — only the job-creation dropdown read
  it; never reached the cards/feed its comments claimed). Removed the field, `deriveShortName`, the
  shortName-only catalog seed, and the dropdown usage (now shows `productKey`); unset the dead field
  from existing docs. Per-SKU `shortLabel` is the kept path.
- **MillRun purge gap fix.** The universal purge now deletes `MillRun` docs (job-child) + their RTDB
  nodes (`timers/{orgId}/{millRunId}` + `floor-mill-check`), closing the "purge left running mills in
  the miller's mill-check" bug; isolation test extended.

## 0. Shipped 2026-06-19 (on `main`, pushed)
- **Multi-role user admin** (branch `feat/multi-role-user-admin`). Plant-manager **Users & Roles**
- **Multi-role user admin** (branch `feat/multi-role-user-admin`). Plant-manager **Users & Roles**
  page (`/admin/users`): create accounts (email/name/initial-password) and assign one-or-more of
  the fixed 9 roles, edit roles, activate/deactivate. Single-role → many-to-many throughout: `User.roles[]`
  model + Firebase claim `roles[]` (derived primary role for landing only), `hasRole(res,X)` membership
  replacing 67 single-role gate checks, unioned task/flag visibility (`canDoTask(roles)`, `roleRequired ∈ roles`),
  endpoints `GET/POST /users` + `PATCH /users/:id/{roles,active}` with self-lockout guardrails
  (can't strip own plant_manager / deactivate self) and Firebase disable+revoke on deactivate. Existing
  10 users migrated to `roles[]` (Firebase claims refresh is prod-only — local Auth Admin is blocked;
  the auth middleware `[decoded.role]` fallback covers existing single-role tokens). Users are never test
  data (no isTest, excluded from purge) so accounts persist through go-live. `test-user-roles.ts` (primary
  role, membership gate 403/200, canDoTask union, guardrails) in `npm test`. Spec/plan `…-multi-role-user-admin*`.
- **Universal `isTest` tag + one-button purge** (branch `feat/universal-istest-purge`). The admin
  "Purge test data" button now removes *all* test data for the org, not just jobs + tasks. New
  pure-Mongo `services/testData.ts` (`getTestDataStats`/`purgeTestData`) reaches job-children
  (`Task`/`SubLot`/`PackTally`) + runtime rows (`MaterialLedger` consumption via `jobId`,
  `SystemFlag` via `payload.jobId`) through the `isTest:true` job ids, and standalone seed rows
  (`PackingMaterial`/`MaterialBom`/`MaterialLedger` opening stock/`Vendor`/`StockAdjustment`) via a
  new `isTest` field the test seeds now set. `ProductionConfig` + provisioning deliberately excluded.
  Admin routes delegate to the service (keeps the time-bounded RTDB timer cleanup); admin UI shows
  the full footprint. `test-purge-isolation.ts` proves test data is purged while same-org
  `isTest:false` data survives (wired into `npm test`). One-time legacy cleanup run against
  `millstory-bangalore` cleared pre-tag clutter (10 materials/3 boms/8 ledgers/1 vendor/1 stockAdj/1
  flag). Convention noted in CLAUDE.md. Spec/plan: `…-universal-istest-purge*`.
- **Seq-22 batch-coding + per-task packing-material deduction** (merge `680ca87`). Article-type
  branch derived from BOM categories (sticker = front/back labels coded at `packer_code_all_pouches`;
  printed-pouch coded there too) vs blank pouch/jar filled at `packer_fill_pouches`. Deduction moved
  off the single fill-time write to per-task writes (category→task map in `services/materials.ts`),
  validated server-side; printed pouch debits exactly once. **Leftover handling:** fill-completion
  hook emits a `packing_leftover` `SystemFlag` when coded > filled; inventory manager resolves
  **Reuse** (credits the ledger via `reuseCreditDeltas`, default BOM lines only) or **Discard** (no
  ledger change) from `MaterialsView`. **Consumables** never auto-deduct — packer one-tap flag
  (`ConsumableFlagButton` → existing `flag-low`). **Supervisor stock visibility:** `Materials` nav
  link + alerts banner + raise POs (managers approve). **Ad-hoc single-item PO** (`/po/adhoc`, org-
  scoped vendor/material FKs). BOM validation rejects label+printed or printed+blank. Test seed
  `npm run seed:batchcode` (self-cleaning, sticker + printed jobs at batch-coding). Spec/plan:
  `…-packing-batchcode-deduction*`. Final whole-branch review fixed 2 Important (reuse over-credit on
  non-default lines; ad-hoc cross-org FK injection) + the printed+blank guard.
- **Company Profile + reference-layout PO document** (merge `993abf2`). Plant-manager **Company
  Profile** page (`/company`): legal name, GSTIN, PAN, billing/shipping address (same-as-billing
  toggle), contact phone/email, **logo upload** (PNG/JPEG ≤500 KB, base64) — stored on a new
  `Organization.company` sub-doc via `GET`/`PATCH /api/org/company` (plant-manager only). **PO PDF
  redesign** (`poPdf.ts`) to the FirstClub procurement-PO layout: logo + buyer letterhead, Vendor
  Details, PO Details, Billing/Shipping, 14-col line table, totals, signatures, 10 terms — real where
  data exists, `—` placeholders for priced/tax columns + uncaptured vendor/PO fields (await the price
  catalogue). Built directly (no spec/plan doc, per Tahsin). Buyer = Rainier Foods & Health Pvt Ltd,
  GST 29AANCR7941R1Z5, PAN AANCR7941R, Dommasandra (Bengaluru 562125) address.
  - **Follow-ups (placeholders to fill later):** **price catalogue** (per-material unit cost + HSN +
    GST rate + COO → fills the PO tax columns, totals, amount-in-words; also unblocks the
    dispatch-time customer PO/invoice with prices); **expanded Vendor fields** (postalCode, PAN, split
    contact person/email/phone → fills the vendor block); **PO meta** (payment terms, release/expected-
    delivery dates).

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
- **Production modes (in_house / outsourced / repack)** — generalised the `outsourced` boolean into a
  3-way `productionMode`. Outsourced = `receive → incoming QC → pack → dispatch`; **repack** = light
  `receive → incoming QC → carton → dispatch` (vendor delivers sealed pouches); both bypass
  mill/sieve. New `inbound` scheduling stage + offset; incoming check is a gating QC; receipts feed
  the stock ledger tagged `outsourced`. In-house milling shared across flour/spice/mix. Editable
  **`productionModes.ts` config** (keyword→mode, deploys with code) + `refresh-sku-modes` script.
  (Spec: `…-outsourced-jobs-design.md`.)
- **Manual job-creation UI** (`/jobs/new`) — product/variety/client/dispatch/packing + 3-way mode
  picker; the *exceptions / ad-hoc* path (PO ingestion automates the bulk). Adds packing fields to
  `POST /jobs`.
- **PO ingestion (SP-A → SP-D)** (Spec: `…-po-ingestion-design.md`):
  - **SP-A `SystemFlag`** — bus-ready event primitive (`/api/flags`); producers already firing
    (RUSH, low-stock, declared-empty, new-SKU, rush-PO, needs-config).
  - **SP-C client SKU catalog + determination** — `(clientGstin, clientSku) → product/variety/pack/
    mode`, learning on first sight; Claude proposes unknowns, human confirms (`/sku-catalog`);
    layered onto `ProductConfig` via `grainVariety` (no duplication).
  - **SP-D upload + parse + review** — PDF → Claude (native, both PO formats) → review/correct UI
    (`/po`); **plan dispatch on the PO-expiry date**; **duplicate-PO guard** (file hash + PO number,
    with force override) → create one job per line via the existing substrate.
  - Anthropic SDK + **`npm run check:anthropic`** preflight.
- **Reliability / dev** — purge RTDB-hang **fixed** (Mongo-first delete + bounded fire-and-forget
  timer cleanup); **ADC + Anthropic preflights** (folded into `dev.sh`); real `npm test`
  (7 assertion suites); stock/scheduling/PO **seed + refresh scripts**.
- **Packing-materials inventory & procurement** (branch `packing-materials`, **pending Tahsin's
  in-browser test before merge**) — PM catalog + `Vendor` + append-only `MaterialLedger`
  (on-hand = Σdelta) + `MaterialBom` (keyed on **`clientSku`**; `ProductionJob.clientSku` now
  populated from PO lines) + `MaterialPO` (draft → plant-manager approve → **pdfkit** PO PDF →
  partial receiving). Consumption derived from **fill-stage** `PackTally` picks (packer
  substitution + back-label misprint scrap); reactive threshold + projected-demand alerts via
  `SystemFlag`; manual stock-in / write-off; new-SKU `needs_bom` hook into PO ingestion. New
  surfaces `/materials`, `/materials/config`, `/materials/po`. tsc both ends + 8 assertion
  suites green. Spec/plan: `…-packing-materials-inventory*`. A cross-tenant IDOR (scrap/stock-in/
  write-off) and a double-consumption bug (fill+seal) were caught in review and fixed.
  - **Follow-ups (tracked, non-blocking for pilot):** `MaterialLedger.find({orgId})` full-scan
    on every on-hand/alerts read (snapshot/rollup at scale); `poNumber` lacks a unique index;
    PO PDF `catch`-after-stream guard (`res.headersSent`); spec's "substitution auto-raises the
    primary's low flag" not yet implemented; cap/trim `note` on stock-in/write-off; minor
    frontend loader error-handling + lint nits.

## 1. Designed, plan ready — not yet built
- **M5 Slice 4b — repack/outsourced consumption + production-mode graph fix.** Deferred from Slice 4a
  (which shipped in-house grain→flour consumption). Per the 4a plan's "Slice 4b — Deferred" section:
  rewrite the repack/outsourced workflow graphs in `flour.ts` (they're effectively swapped) and add a
  `StockAdjustment` (−) consumption row against the existing per-variety intermediate-goods stock at the
  mode's trigger task (repack → `packer_fill_pouches`; outsourced → `dispatcher_dispatch`, which must
  also hook `completeDispatchTask` since it skips `applyCompletionEffects`). Likely drops the resolver's
  `direct`/`unconfigured` branches. **Carried-in 4a hardening (do here):** (a) server-side validation in
  `consumeInHouseMilling` that each declared lot exists, is in-org, and is `open` (today only the over-
  consumption flag + the open-lot picker UI backstop a bad `completionData`); (b) flag a declared lot
  whose `rawMaterialId` isn't in the product's recipe (currently silently ignored by `splitBlend`).

> **M5 Slice 4a SHIPPED to branch `feat/m5-raw-materials-slice4a`** (14 commits, full suite 149 green, FE
> builds clean; final opus review = ready-to-merge). In-house milling now auto-deducts raw stock
> (single + blend) from QM-declared lots at `miller_milling`, with append-only `RawMaterialLedger`
> consumption rows, lot exhaustion, `stock_discrepancy` flags, product→raw mapping editor, varietyKey
> dropdown, declared-lot picker at grain inspection, and lot/batch traceability routes. Purge now clears
> job-linked consumption rows. **Minor follow-ups:** FE `TestDataCounts` type could add `rawLedgers`
> (cosmetic — purge preview only shows job count); GrainInspectionForm silent lots-fetch failure shows
> an empty picker with no error feedback.

> **Roadmap milestones still open** (vs the original 8-week forecast — the production engine is now
> well *ahead* of plan; what remains is the "usable by the floor" layer): **Week 6** — Ops Manager
> job board (PO ingestion ✅, job-creation UI ✅, scheduling/consolidation ✅ done). **Week 7** —
> **notification bus + PA/TTS** (the `SystemFlag` producers are built; the consumer/routing side is
> what's left), grain inwarding + dedicated Inventory Manager screen. **Week 8** — **individual user
> accounts + deploy to Firebase Hosting + real-team pilot (never deployed; runs local-only)**.
> Rough priority for "real team using it": live-test PO flow → ~~user accounts~~ ✅ → **deploy (next)**
> → notification bus + PA.

## 2. Not yet designed (need brainstorm → spec → plan)

### Capability modules (M1–M6) — canonical roadmap (added 2026-06-20)

Six new-capability ideas organized into distinct modules. Each gets its own spec → plan → build
cycle. Cross-references below point at the older line-items they absorb — don't double-track.

> **Stock-page framework convention (decided 2026-06-20).** Every stock-level page (Intermediate
> Goods, Packing Materials, Raw Materials, Finished Goods) is structured **the same way, modeled on
> intermediate goods (`StockView`)**: title+meta header → optional alert banner → one card per item
> (on-hand number + inflow/outflow/adjustment breakdown + status badge) → "Adjust stock (physical
> count)" panel with signed delta + reason (`found_stock`/`spillage`/`write_off`/`correction`).
> **NOT** a shared ledger or shared domain — each type keeps deriving on-hand its own way; only the
> **page structure + the manual-adjustment primitive** are shared (factor out `<StockCard>` +
> `<AdjustmentPanel>` when the second module lands). Write-off works identically across all stock types.

- [x] **M1 — App Shell & Navigation.** *(SHIPPED 2026-06-20)* Role-aware shell: persistent top bar +
  hamburger drawer (drawer-for-all), domain-grouped + role-filtered menu; every page routed through a
  layout-route `<AppShell>`; empty role landings (`/ops`, `/quality`, `/supervisor`, `/inventory`,
  `/dashboard`) redirect to a useful page via `nav/roleLanding.ts`. Drawer registry is the single
  source of truth (`nav/navItems.ts`) — M2–M6 add one line each. Absorbed the bespoke TaskQueue header
  and removed redundant per-page Sign-out buttons. Real per-role dashboards remain **deferred** (see
  "Deferred per-role dashboards" below). Frontend-only. **Spec:** `…-2026-06-20-app-shell-navigation-design.md`.
- [ ] **M2 — Notifications & Assignment Bus.** Builds the **consumer** side of the `SystemFlag`
  primitive: in-app feed + **WhatsApp channel**, plus a new **"task ready / next step assigned to
  you"** producer event (today's producers are RUSH/low-stock/etc., not per-task assignment). v1 =
  in-app feed + WhatsApp "next step"; **defer** PA/TTS + the server-side SLA deadline watcher to a
  later slice. Becomes shared infra for M3 + M4. **Absorbs** the "Notification bus + PA/TTS
  (consumer side)" item below. Transport = **WATI** (account exists), behind a swappable
  `NotificationChannel`; **outbox + dispatcher** for reliable delivery; work-unit-ready producer
  deduped per `(job, role)`. Bus supports **both role- and user-level targeting** (`audienceUids` +
  `flagVisibleTo`) so M3/M4 individual notifications need no retrofit. Also a one-tap **"I need help"**
  producer (`help_request`, names the requester) → **PA speaks the name** (PA broadcasts by type; the
  name is message content, no rework needed). **Routing matrix** (`notificationRouting.ts`,
  type→{pa,whatsapp,alertsBoard,bell}) is the single source of truth, replacing scattered allowlists.
  **4 channels:** PA, WhatsApp, **ops-manager Alerts board** (`/alerts`: help/OOS/missed-checklist/
  rush/discrepancy), and the **webapp bell** (kept); a fuller personal in-app feed + native push is
  **deferred** (webapp-only). OOS hits the PA. **PA in-scope:** dedicated `/pa` station page → browser TTS
  (English v1, `SpeechEngine` interface for multilingual later) through a Bluetooth speaker,
  announce-once via atomic claim; same station plays a **break/lunch chime** at org-configured
  tea/lunch times. **Spec written:** `…-2026-06-20-notifications-assignment-bus-design.md`.
- [ ] **M3 — Action-Item Ticketing.** *(NEW)* Lightweight tickets: `TKT-#` short id, title, **owner
  + watchers**, due date, status icon (open/in_progress/blocked/done/cancelled), update/comment
  thread. **Anyone creates/assigns.** Assignment + **due-soon/overdue sweep** notify via M2 (in-app +
  WhatsApp); consumes M2's **user-level targeting** (`audienceUids`, now core M2 scope).
  **Stock auto-capture:** worker low/out-of-stock flags (`low_stock`/`declared_empty`/consumable low)
  auto-create an **open, unassigned** ticket (deduped per material), surfaced for owner+due assignment.
  Extracts a small shared `services/assignments` + due-sweep substrate that **M4** reuses.
  **Spec written:** `…-2026-06-20-action-item-ticketing-design.md`.
- [ ] **M4 — Routine Checklists & Compliance.** *(NEW)* **Template → Schedule → Run.** Builder
  (item types: check / pass-fail / number+range / note / **per-item photo**) → recurring schedule
  (daily/weekly/monthly, skip-off-days toggle) targeting a **role**, in two modes: **per_person**
  (fan-out — every active role holder gets their own run, e.g. "clean your area") or **shared** (one
  run any holder completes, e.g. weekly Mill-3 maintenance). Daily **generation + deadline sweep**
  materializes runs (so a missed one is visible); `dueTime` = completion deadline → **PA announces
  non-completion** (`checklist_overdue` → PA+WhatsApp+board) — *not* on every submit. Fill-out (items
  by type + photo, pass/fail) → submit. **Review/coaching/rework loop:** managers/supervisor send a
  **text or audio coaching note** (per-run, optional item pointer) + can mark **needs rework**; worker
  **acknowledges → reopens → fixes → resubmits** (submission/reopen history). Managers get a compliance
  board + **insights** (completion rate, most-failed, most-missed). Reuses M3 `services/assignments` +
  due-sweep + status icons; consumes M2 `audienceUids`. **Introduces a reusable media capability on
  Firebase Storage** (photo **+ audio** via `MediaRecorder`; client downscales → upload → store path;
  over base64 given Atlas M0 512 MB) — also wired into the **QM `qm_release_batch_code` approval** form
  + coaching audio, and available to other deferred photo spots later. Build slices: (1) core loop,
  (2) media+Storage+batchcode, (3) coaching/rework loop, (4) insights.
  **Spec written:** `…-2026-06-20-routine-checklists-compliance-design.md`.
- [ ] **M5 — Raw Materials Procurement + Inwarding + Lot Traceability.** **Parallel** raw-material
  models (reuse `Vendor` + `poPdf`; generalize `MaterialPO` with `kind:'raw'`). **Two layers:**
  `RawMaterial` catalog (price: unit cost/HSN/GST/COO — **lands the procurement-side price
  catalogue** → real PO totals/tax) vs **`GrainLot`** (per-delivery batch, qty + QC + status).
  **Primary populate path = vendor-invoice ingestion** (upload → Claude parse → review → confirm;
  reuses the PO-ingestion stack) → one invoice upserts material(s)+price **and** creates the received
  **pending-QC lot** + optional link to an open raw PO; manual/seed/auto-create are fallbacks. Append-only
  `RawMaterialLedger` (on-hand + lot-remaining derived). **Inwarding** (PO-linked or standalone) with
  QC (+M4 photo) creates lots; QC hold → quarantined. **Full lot-level traceability** captured at the
  existing **`qm_grain_inspection`** gate (QM declares an active lot **per component** from a dropdown
  **or creates inline** — inspection readings become the lot QC). **Product→raw-material mapping:**
  single-grain links implicitly (`RawMaterial.varietyKey ↔ job.grainVariety`); **blends carry a recipe
  on `ProductConfig`** (`grainRecipe:[{material,fraction}]`). **Auto-debit at `miller_milling`**
  completion: single-grain debits the whole `milledTotalKg` from the declared lot; blend splits by
  recipe fraction across component lots (FEFO) → auto-exhaust at ~0 / manual close-with-write-off /
  flag-on-negative-or-missing-component. Forward+backward recall (lot↔batch code). **Period + per-variety yield**
  reconciliation (grain in vs flour+choker from `siever_log_choker`); per-job reconciliation stays
  the separate Ops item below. Low-stock → M3 reorder action item. **Pairs** the "Grain inwarding /
  inventory module" item below. Build slices: (1) catalog+PO, (2) inwarding+lots+stock, (3) lot
  capture+consumption+traceability, (4) yield. **Spec written:**
  `…-2026-06-20-raw-materials-procurement-inwarding-design.md`.
- [x] **M6 — Dispatch Documents & GRN Reconciliation.** *(SHIPPED 2026-06-21, PR #1)* New `Challan`
  shipment entity (single-client; challan-no at creation, invoice-no at dispatch). Create Challan page
  groups packed jobs → Dispatch flips them + completes dispatch tasks; retired the per-job `Dispatch`
  model. Two PDFs: quantity-only **delivery challan** + GST **tax invoice** (auto CGST/SGST-vs-IGST,
  amount-in-words). **GRN** = manual upload → Claude parse → qty+value reconciliation → discrepancies
  board. **Price/tax flow from the client PO** (poParse `gstRate` → job → challan snapshot), NOT a
  manual catalogue — inline fallback for PO-less jobs. Absorbed the packing→dispatch invoice/GRN tail.
  Dev seed: `npm run seed:m6`. Spec/plan: `…2026-06-20-dispatch-grn*`.

> **Shared prerequisite:** the **price catalogue** (per-material unit cost + HSN + GST rate + COO)
> already tracked as a §0 follow-up — it gates both M5 and M6. Treat as a small foundational
> sub-task feeding both.

> **Deferred per-role dashboards** (M1 only redirects these landings; full versions are their own
> modules): **Ops Manager job board** (`/ops`), **Plant Manager dashboard** (`/dashboard`),
> **QM queue** (`/quality`, folds into Sub-lot QC SP2).

### Analytics / outcome metrics & adoption telemetry (added 2026-06-22)
- [ ] **Outcome-metrics summary + adoption telemetry (thin read-only layer).** *(NEW)* Turns the
  event substrate we already capture into an outcomes view — needed to tell the "operators adopted it
  and metric X moved" story, not just "we shipped features." **Audit (2026-06-22):** the raw events
  are already there and well-structured — per-stage cycle time (`Task.readyAt/startedAt/completedAt/
  durationMinutes` + `expectedMinutes` baseline snapshotted at creation → overrun), throughput/yield
  (`MillRun.hopperLoads` → `job.milledTotalKg` → `packedTotalKg/packedUnits/cartonCount`), waste
  (`StockAdjustment` signed `deltaKg`+reason), HACCP/quality (`MillRun.inRunChecks` temp/fineness/
  remedied, `preClean.grainVerified`, batch-code release), exception MTTR (`StockFlag` open→resolved),
  on-time dispatch (`deliveryDeadline` + `dispatchState` + Challan), and full actor attribution
  (`createdBy/assignedTo/changedBy/declaredBy/resolvedBy` + `ConfigAuditLog`). **Two real gaps:**
  (1) **No adoption/usage telemetry** — `User` has zero login/lastSeen/session fields; no DAU/MAU or
  "did operators open the app" (today only proxyable from `Task.completedAt`+`assignedTo`). (2) **No
  aggregation/reporting layer** — Watch Tower is real-time and **open-jobs-only** (excludes terminal
  states by design = operational alerting, not an analytics warehouse); `countDocuments`/`$group`
  appear only in tests/seeds; nothing rolls events up over time. **Proposed thin scope (days, no
  schema churn):** (a) `lastSeenAt`/activity stamp on the auth middleware (cheap throttled write) for
  adoption; (b) one read-only `GET /metrics/summary?from&to` aggregating cycle time, yield, waste,
  on-time %, exception MTTR, and active-users over a date range. **Smaller follow-ons / notes:**
  `pickupLatencyMs` is reserved/inactive until M2's notification bus lands (responsiveness not live);
  QC-gate results live in `Task.completionData` (Mixed = unstructured → harden if we want to aggregate
  exceptions); and nothing captures a **pre-app baseline**, so "moved metric Y by Z%" needs a
  measurement-design decision (capture starting point before broad rollout), not just code.

### Ops Manager / Week 6 — the remaining vision
- [ ] **Ops Manager UI.** Unified job board across stages (the ops_manager currently lands on
  `/tasks`). PO ingestion now feeds jobs; this is the consolidated view across them.
- [ ] **Notification bus + PA/TTS (consumer side).** *(→ now tracked as **M2**.)* The **`SystemFlag` producer primitive is built**
  (SP-A; RUSH, low-stock, declared-empty, new-SKU, rush-PO, needs-config all emit). What remains is
  the **consumer**: route flags to an in-app feed, FCM/WhatsApp push, and **warehouse PA / speaker
  announcements** (text-to-speech, audience routing). Upgrades **stock L2** to real push and enables
  **QC SLA escalation**. Needs a server-side deadline watcher (Cloud Function/cron) for SLA timers.
- [ ] **Floor orchestration & planning model (MAJOR — DESIGN DONE in vault, no impl plan).** Full
  operating model: pull-queue routing, mixed station gating, single-claim vs poolable modes,
  skill-aware queue, capacity/at-risk projection, gaming-resistant idle measurement, role→menu
  registry. See `~/mill-story/ops-design/2026-06-15-orchestration-planning-model-design.md`.
  Decompose into separate specs.
- [ ] **PO ingestion — remaining tails.** Email auto-forward ingestion (Gmail → parse, removes the
  manual upload step); OCR for scanned/image PDFs (v1 assumes text PDFs); per-line capacity check
  on rush POs. (Core upload → parse → review → create is **shipped** — see §0.)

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
- [ ] **Grain inwarding / inventory module.** *(→ receive-side half of **M5**.)* Grain *deliveries* as first-class inventory (supplier,
  lot/batch, qty, variety) + quality check at inwarding; jobs draw from it. (Distinct from the
  intermediate-goods stock, which is the *flour* pool — this is the *grain* pool.) Not urgent.
- [ ] **Delayed / 3-hr sensory quality log.** Async, non-blocking QM record against a job/batch,
  logged when the delayed sample is evaluated; pairs with the notification module.
- [ ] **QC task notifications + SLA escalation.** Ready→notify + pending-24h reminder → 48h escalate
  to plant manager. Depends on the notification module.
- [ ] **Batch traceability page (recall readiness).** Enter a batch code → full compliant chronology
  of that job: who did what & when (per-`Task` `assignedToName`/`startedAt`/`completedAt`/`notes`),
  machine conditions (`MillRun` equipment/`setup`/`inRunChecks` temp+fineness/`hopperLoads`/pre+post
  clean), PSD + moisture readings, packing-material genealogy (`ProductionJob.materialLots[]`), and any
  flags/notes raised against the batch. **Mostly a read-only projection** — nearly all of this already
  hangs off `jobId`; the page assembles it. *Design notes / gaps to resolve in brainstorm:*
  (1) **One-up *and* one-down** — also trace *forward*: grain lot → which finished batches → which
  dispatches/customers (`clientName`/`poNumber`/`clientSku` + `Dispatch`), so a recall is actionable,
  not just a backward report. (2) **Grain-lot gap** — `ProductionJob` stores only `grainVariety` (a
  string), not a physical grain intake lot, so "which grain batch" can't be answered until the
  **Grain inwarding / inventory module** (above) lands; depends on it. (3) **PSD/moisture are
  unstructured** today (buried in `Task.completionData` Mixed; moisture may not be explicitly captured
  — verify) → harden capture if we want query/validation. (4) **Compliance grade** — trace is assembled
  from mutable docs; consider an append-only/sealed snapshot + a "mock recall" drill + mass-balance
  (input kg vs output kg) reconciliation. (5) **Customer-facing QR view is a *separate, sanitized
  public projection* of this same genealogy** (provenance + quality params + FSSAI license +
  best-before; **no** staff names / internal flags / notes / PII) on an unauthenticated, rate-limited,
  opaque-code endpoint — depends on this internal trace being the source of truth.

### Costing / inventory valuation (added 2026-06-22)
- [ ] **Inventory-on-hand valuation — v1 (being designed now).** Periodic "cash tied up in stock"
  view, value broken out **by category**. **v1 scope = the two PURCHASED categories only**, at actual
  purchase cost: **raw materials** (grain + bulk **spices** + **makhana** — the latter two now modeled
  as cost-bearing `RawMaterial`s, not quantity-only intermediate-goods `StockAdjustment`s; see the M5
  reversal) and **packing materials** (`MaterialLedger` × cost). Spec → `specs/…inventory-valuation…`.
- [ ] **Inventory valuation — produced categories ("C later").** Value **intermediate goods**
  (in-house milled/sieved flour) and **finished goods** (packed-not-dispatched) via a **cost
  roll-forward** (grain + packing cost through yield). Needs a standard/actual costing basis per
  variety. Deferred from valuation v1 (Tahsin, 2026-06-22 — "A now, C later").
- [ ] **Per-product / per-batch COGS & margin ("B later").** What each batch actually cost to make
  (raw + packing + conversion, traced through yield) → product profitability. Builds on the
  roll-forward costing above. Deferred from valuation v1 (Tahsin, 2026-06-22 — "B later").

### Raw-material catalog hardening (added 2026-06-22)
- [ ] **Unique `{orgId, varietyKey}` index on `RawMaterial`.** The vendor-invoice confirm route upserts new
  materials by `{orgId, varietyKey}`; the index is currently non-unique, so a concurrent/duplicate confirm
  can race two catalog rows for the same key (after which determination's `findOne` is ambiguous). Add a
  `unique` compound index — but FIRST check no existing org already holds two materials sharing a
  `varietyKey` (the index build fails otherwise; may need a dedupe migration). Surfaced by the M5 Slice 3
  final review (the empty-`varietyKey` and identity-clobber halves were already fixed in `a08adef`).
- [ ] **Confirm-loop retry safety.** A mid-loop throw in vendor-invoice confirm leaves orphan quarantined
  lots for already-processed lines (draft stays `review`, so a retry re-creates lots for those lines). On
  retry, skip lines that already have `line.lotId` set. Low impact (quarantined = no ledger, no stock leak).

### Procurement / inventory alerts (added 2026-06-22)
- [ ] **Lead-time-aware low-stock alert engine.** Each catalog item (raw + packing) now carries a
  `leadTimeDays` field (**field shipped in M5 Slice 3, Tasks 9–10**; the engine itself is here).
  Track **trailing-30-day usage** per material → project a **run-out date** from the burn rate →
  subtract `leadTimeDays` to get the **order-by date**: emit a **red** alert on/after that date and an
  **amber** a few days earlier. Surface alerts in the manager view (candidate: extend **Watchtower**'s
  existing buffer-burn/constraint panel, or per-item badges on the stock pages). Both models already
  hold `parLevel`/`amberThreshold`/`redThreshold`/`orderMultiple` to build on. **Blocked on Slice 4a**
  (raw-material *consumption* ledger debits) — there is no usage rate to project from until 4a lands;
  packing-material usage history already exists. Examples (Tahsin, 2026-06-22): Sharbati ~next-day,
  Turmeric ~4 days, Rajgira ~10 days → same projected run-out date yields very different alert dates.
  Needs brainstorm → spec → plan (run-out math, amber lead-days threshold, alert surfacing + dedupe).

### UI / UX gaps
- [ ] **Form-field labels across data-entry pages (consistency pass).** Many config/data-entry forms rely on
  placeholder-only inputs (no visible labels), which makes it hard to tell which box is which — especially once
  a value is typed and the placeholder disappears. Labeled the **Raw Materials Config** add-form + thresholds
  (friendly labels, not camelCase keys) and the **Vendor Invoice review** per-line fields (2026-06-22, M5 Slice 3
  branch). Replicate the same `<label>`-wrapping pattern across the other forms: **Packing Materials Config**
  (`MaterialsConfigPage.tsx` — incl. its own `leadTimeDays`), **Product/SKU config**, the inline-edit grids, and
  any PO / vendor / stock-adjustment forms with bare placeholders. Audit all `placeholder=`-only inputs.
- [x] **User accounts + role-assignment UI — SHIPPED 2026-06-19/20 (see §0).** Went beyond the original
  one-role-per-person scope to **many-to-many** (a person holds 1+ of the fixed 9 roles), with create /
  edit-roles / deactivate / password-reset, self-lockout guards, and membership gating throughout.
  *Remaining tail:* migrate the generic role-alias mailboxes (`siever@`, `packer@`, …) to **named
  individuals** + an **audit log of role changes** (the screen exists; this is data migration + audit).
- [x] **Deploy / hosting — SHIPPED 2026-06-20. Live at https://mflow-millstory.web.app** Frontend on
  Firebase Hosting; backend on **Cloud Run** (`mflow-api`, asia-south1, **scale-to-zero**, attached SA
  `mflow-api@` with Firebase Auth+RTDB+secretAccessor roles, **no key file**); secrets in Secret
  Manager; Hosting `/api/**` rewrite → Cloud Run (same-origin, no CORS); `$10/mo` budget alert.
  Required a **project-scoped override of the org's Domain Restricted Sharing** policy to allow
  `allUsers` invoke (app still auth-gates every request via Firebase tokens). Plan:
  `docs/superpowers/plans/2026-06-20-deploy-cloud-run-hosting.md`. *Redeploy:* `npm run build` in
  frontend → `firebase deploy --only hosting`; backend `gcloud run deploy mflow-api --source backend
  --region asia-south1 ...`. *Note:* the ADC-staleness pain is now prod-impossible (metadata SA
  auto-rotates). **Tail:** custom domain (optional); consider min-instances=1 if cold starts annoy.
- [ ] **(superseded) original deploy notes.** Frontend static build → **Firebase
  Hosting**; the Express backend can't run on Hosting (static-only). **DECISION: host the backend on
  Google Cloud Run** with a **dedicated attached service account** (granted Firebase Auth / RTDB /
  Firestore roles). Rationale: `initializeApp({ projectId })` is already credential-less (see
  `check-adc.ts`), so on any GCP compute the metadata server supplies the service account and
  **auto-rotates its token hourly — no human `gcloud` re-auth, so the local ADC-staleness problem
  structurally cannot occur in prod**. No backend code change needed. Frontend reaches the API via a
  Hosting rewrite/proxy to the Cloud Run URL (or direct calls under the existing `CORS_ORIGINS`
  allowlist). **Avoid** shipping a service-account key JSON (`GOOGLE_APPLICATION_CREDENTIALS`) — a
  long-lived secret to store/rotate/leak; attached SA is strictly better. End-user Firebase Auth
  tokens already auto-refresh client-side and are unaffected. Sequencing: user accounts → deploy →
  notification bus.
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
  individual leaderboard. (The per-product short-name catalog it once depended on was dropped; use the
  per-SKU `ClientSkuMapping.shortLabel` / `shortId` for concise labels instead.)

### Packing → dispatch tail
- [ ] (a) App-generated **invoice PDF** (needs pricing model + render) *(→ **M6**)*. (b) **GRN
  reconciliation** (client-email GRN parse → invoice-vs-GRN match) *(→ **M6**)*. (c) Metal Detection
  + QC Gate 2 as **real hard-stop gates** (currently tap-done). (d) Sample-pouch **photo upload**.

### Demo / test data in production
- [ ] **Shippable demo seed + in-prod test-data create/purge.** (**Purge half SHIPPED** — universal
  `isTest` tag + one-button admin purge across all collections incl. MillRun; see §0. Remaining: the
  curated **demo dataset** + an in-prod **generate-test-data** button.) Ship a curated **demo dataset**
  (a few POs/jobs/tasks/stock across the workflow) so Tahsin can demo MFlow to people on the live
  deployment. Plus an in-prod, role-gated (plant_manager?) way to **generate test data** on demand
  and a **one-click purge** that removes only test-tagged data — never real production records.
  Design notes / open questions: a durable **`isTest` (or `demo`) tag** on every generated doc
  (PoDraft/ProductionJob/Task/SubLot/PackTally/MaterialLedger/flags/etc.) so purge is exact and
  safe; purge must cascade across all collections a job touches; demo data should be visually
  marked in the UI so no one mistakes it for real orders; decide whether demo seed loads on deploy
  vs. on a button. Supersedes the throwaway local `seed-po-lifecycle-test.ts` / `seed-*` scripts —
  this is the productized version. (Note: org already carries a `pilot` mode flag; the current ad-hoc
  test data in dev — `kuttu`, `PO-*-TEST`, orphaned-job POs — must NOT carry into the first prod DB.)

### Client Access Portal — PARKED (scoped, not designed further, 2026-08-21/22)
- [ ] **External client visibility into MFlow.** No build started, explicitly parked by Tahsin
  ("don't want to work on it yet"). The `feat/client-access` branch/worktree held no code and was
  retired 2026-08-24 — start fresh from `main`. Scope decided (in/out per nav item) at
  `docs/superpowers/specs/2026-08-21-client-access-scope.md`: combined PO-status+workflow-tasks
  page (trimmed, clientGstin-filtered Job Tracer), Traceability (clientGstin-scoped, mismatched
  batch code shows a scoping error), Held Jobs status, Finished Goods + Packing Materials stock
  (packing materials has a schema gap — no `clientGstin` field yet), Lab Reports + downloadable
  COA PDF, facility-wide hygiene/upkeep summary (not per-line — no equipment link on hygiene
  schedules to support that). **Not yet designed:** the client auth/access model itself (a new
  scoping dimension by `clientGstin`, not a `User` role) and a HACCP paper-record printability
  question (which client-facing/internal records need to be print/export-ready as real HACCP
  records) — both flagged as open topics in the spec doc.

## 3. Built — still needs browser testing
- [x] **PO ingestion end-to-end (2026-06-17).** Upload a real PO → review/correct → create jobs →
  verify they hit the queues with the right per-mode workflow + scheduling. **Live-tested 2026-06-17.**
- [ ] **Production modes / job-creation UI / outsourcing / stock L1b+L2 (2026-06-17)** — exercise the
  new floor surfaces (repack flow, `/jobs/new` mode picker, declared-empty, low-stock banner).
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
- [ ] **4 backend tests failing on `main`** (found 2026-08-03; 1201/1205 pass). Confirmed pre-existing
  and unrelated to the password work — a `main` baseline run and a feature-branch run produced
  *identical* failure sets. Nobody has triaged them, so they are noise that hides real regressions.
  - `test-throughput.ts` ×2 — "sums production since start of yesterday IST" and the
    yesterday-evening regression test. Both assert over IST date windows, so these look
    **time-of-run dependent** (likely flaky rather than broken); check by running them at a
    different hour before digging in.
  - `test-ws2-workflow-restructure.ts:143` — "completing Box & Carton marks the job completed and
    challan-eligible". The job is created without `isTest`, which **defaults to `true`** on
    `ProductionJob`, so challan eligibility filters it out. This is the exact footgun CLAUDE.md
    warns about; likely fixed by setting `isTest: false` in the fixture, but confirm the route's
    filter first rather than assuming.
  - `test-production-helpers.ts` — `computeJobFillKg` units→kg / sieved passthrough. Not triaged.

## 6. Previously deferred (~Week 8)
- [ ] Photo upload — pouch + cleaning photos (clean steps show a placeholder note).
- [ ] Quarantine disposition workflow; CAR / mycotoxin handling.
- [ ] Server-authoritative form validation (currently client-side).
