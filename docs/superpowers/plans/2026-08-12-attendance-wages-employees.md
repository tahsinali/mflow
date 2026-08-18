# Attendance & Wages — Employee Master, Daily/Monthly Pay, Manual Attendance — Implementation Plan

> **For agentic workers:** Implement task-by-task; each task ends with a runnable test + commit. Steps use `- [ ]`.

**Design reference:** `docs/superpowers/specs/2026-08-12-attendance-wages-employees-design.md`. This plan matches it.

**Goal:** Align MFlow's attendance/pay with how MillStory operates — a mix of monthly-salaried and
daily-wage workers, a manually kept attendance sheet, and an employee master (phone/address/bank +
employment dates + wage type) that is the source of truth for who is on payroll. The punch machinery
survives as a later mode behind a flag.

**Architecture:** Five interlocking changes, ordered so each lands on a green tree:
1. **Roster pivot** — enrolment reads `User` employment, not `WorkerWage`. (Foundational; everything else depends on it.)
2. **Employee master** — new fields on `User`, new Employees page, employment editor moves off Users & Roles.
3. **Daily/monthly wage** — `WorkerWage.dailyRate` + `User.wageType`; `computeMonth` branches.
4. **Wages page simplify** — drop deactivate/inherited-rewrite; add copy-last-month.
5. **Manual attendance** — `settings.attendance.mode`; grid-as-sheet; skip recompute; hide punch UI.
6. **MIS employment bound** — open-month estimate resolves roster like close does.

**Tech Stack:** Express 5 + TS + Mongoose (backend); React 19 + Vite + TS + Tailwind v4 (frontend).
Tests: repo `test-*.ts` via `npx ts-node`.

## Global Constraints

- **orgId** from `res.locals.orgId`; **createdBy/uid** from `res.locals.uid`. Never `req.body`.
- **Field allowlists** on every write — no `...req.body`.
- **Money gating:** rate values + bank details + payout gate on `hasMoneyAccess(res)` → `403 { error: 'forbidden' }`.
- **Employee-master writes** (wageType, employment, bank) gate on **plant_manager**.
- **IST months** via existing `istMonthRange` / `'YYYY-MM'`. Never `new Date()` for boundaries.
- **`wageType` unset ⇒ monthly.** Never silently reprice an existing worker.
- **`recomputeDay` never touches `disposition` / `dispositionSource:'human'`** — the cutover invariant. Preserve it.
- **Backend gate:** `npx tsc --noEmit` clean before every commit. **Frontend gate:** `npm run build` (`tsc -b && vite build`).
- **Scope every script/query by `orgId`.** Prod db is `mflow`; local is `mflow_dev` (`MONGODB_DB`). Prod scripts run with `MONGODB_DB=mflow`.

---

## Phase 0 — Audit before touching enrolment (no code)

- [ ] **0.1 `joinedOn` coverage audit.** Script (read-only, `MONGODB_DB=mflow`, orgId-scoped): for every
  `User` with a `WorkerWage` row in millstory-bangalore, report whether `joinedOn` is set. Any gap is a
  worker who would vanish from the roster under the pivot. Print the list. **Do not proceed to Phase 1
  until every enrolled worker has `joinedOn` (backfill by hand or by a one-off scoped to the audited list).**
- [ ] **0.2 Confirm no closed `PayrollMonth`** in prod (expected: none). If any exist, the daily/monthly
  split and roster pivot must be checked against their frozen lines before shipping.
- [ ] Commit: `docs(attendance-wages): audit joinedOn coverage before roster pivot` (audit script only).

---

## Phase 1 — Roster pivot: enrolment reads employment, not the wage register

- [ ] **1.1** `services/attendanceCalendar.ts` `enrolledWorkers()` → resolve against `User`: employed in
  month (`joinedOn ≤ monthEnd` AND (`leftOn` null OR `leftOn ≥ monthStart`)) AND carries a wage rate.
  Keep the "no wage on file" warning as a separate signal (employed but rate-less), not an exclusion.
- [ ] **1.2** Stop reading `WorkerWage.active` in the enrolment/materialization path. `employedInRange`
  (`services/payroll.ts`) already gates close by employment — make the open-month/queue paths consistent
  with it (single helper for "employed in month").
- [ ] **1.3 Test** (`test-attendance-calendar.ts` / new `test-roster-pivot.ts`): a worker with a wage row
  but no `joinedOn` is NOT enrolled; a worker employed with a rate IS; a worker past `leftOn` drops out of
  the month after departure; a rate-less employed worker is flagged, not dropped.
- [ ] `npx tsc --noEmit`. Commit: `feat(attendance): enrolment reads User employment, not WorkerWage`.

---

## Phase 2 — Employee master

- [ ] **2.1** `models/User.ts`: add `phone: String`, `address: String`, `bank: { accountNumber, ifsc,
  holderName }` (subdoc). Revive `wageType` semantics (default treat-as-monthly; no schema default change
  needed — unset ⇒ monthly in code). Leave `wageRate` dead. Add `bank` fields behind `select` discipline
  consistent with money-gating (do not ship in list endpoints by default).
- [ ] **2.2** `routes/users.ts`: extend the profile-write route (or add `PATCH /users/:id/profile`) with an
  **allowlist**: `phone, address, bank, wageType` — plant_manager gated. The existing
  `PATCH /users/:id/employment` (joinedOn/leftOn) stays but is now surfaced on the Employees page.
- [ ] **2.3** New `frontend/src/hr/EmployeesPage.tsx`: list employees (name, roles, phone, employment dates,
  wage-type badge, current rate money-gated) + edit form (phone, address, bank, joinedOn, leftOn, wageType
  checkbox "Daily wage"). Plant-manager gated.
- [ ] **2.4** `frontend/src/admin/UsersAdminPage.tsx`: **remove** the employment-window editor (moves to
  Employees). Users & Roles returns to access-only (email, roles, login code, PIN, isActive).
- [ ] **2.5** `nav/navItems.ts`: add **Employees** to the HR-Ops section, plant_manager gated (after Worker Wages).
- [ ] **2.6 Test** (`test-hr-ops.ts` / new `test-employee-master.ts`): profile PATCH allowlist rejects
  unlisted fields; non-plant-manager gets 403; bank details absent from the users list endpoint; wageType
  round-trips.
- [ ] `npx tsc --noEmit` + `npm run build`. Commit: `feat(hr): employee master page — phone/address/bank/wageType on User`.

---

## Phase 3 — Daily vs monthly wage

- [ ] **3.1** `models/WorkerWage.ts`: add `dailyRate: { type: Number, min: 0 }` (nullable). Exactly one of
  `monthlyWage` / `dailyRate` is populated per row, chosen by the worker's `wageType`. Relax `monthlyWage`
  from unconditionally-required to "required when the worker is monthly" (validate at the route, not the
  schema, to avoid breaking existing docs).
- [ ] **3.2** `services/wages.ts`: `wageForMonth` / `wageForWorkerMonth` return `{ type, monthlyWage?,
  dailyRate?, dailyHours, dailyHoursExplicit }` — `type` resolved from `User.wageType` (unset ⇒ `'monthly'`).
- [ ] **3.3** `services/payroll.ts` `computeMonth`: branch on `type`. **Monthly** = existing path untouched.
  **Daily** = `earned = dailyRate × presentDays`, `deduction = 0`, `net = earned + otPay − advanceRecovered`;
  no `partialMonth` proration; OT priced `(approvedOtMinutes/60) × (dailyRate/dailyHours) × otMultiplier`.
- [ ] **3.4** `models/PayrollMonth.ts` `LineSchema`: add `wageType` + `dailyRate` to the frozen line, so a
  closed payslip records its model. Freeze both at close.
- [ ] **3.5 Test** (`test-payroll.ts`): a daily worker with N present days earns `dailyRate × N`, zero
  deduction, and no proration on a mid-month join; a monthly worker's numbers are byte-identical to before
  (regression guard); OT prices correctly for both. Close freezes `wageType`/`dailyRate`.
- [ ] `npx tsc --noEmit`. Commit: `feat(payroll): daily-wage computation path alongside monthly`.

---

## Phase 4 — Wages page: rate book, simplified

- [ ] **4.1** `routes/workerWages.ts`: **remove** the `active` toggle route. **Remove** the inherited-row
  dual-write behaviour — an edit always upserts a row for the *viewed* month (set rate effective this
  month); never rewrites a prior row's governed months. Add **`POST /worker-wages/copy-last-month`**: for
  every employed worker (Phase 1 roster) without a row in the viewed month, create one inheriting the
  latest prior rate. Idempotent; skips existing; skips departed.
- [ ] **4.2** `frontend/src/reports/WagesPage.tsx`: drop deactivate/activate + inherited-rewrite affordances;
  add a **Copy last month** button. Label the rate field by `wageType` ("Monthly wage ₹" vs "Daily rate ₹")
  and write to the matching field. "N workers have no wage on file" now reads against the employed roster.
- [ ] **4.3 Test** (`test-worker-wages.ts`): copy-last-month populates only missing rows, is idempotent on a
  second run, skips a departed worker; an edit writes an effective-this-month row and does not mutate a
  prior row; the deactivate route is gone (404/removed).
- [ ] `npx tsc --noEmit` + `npm run build`. Commit: `feat(wages): simplify to a rate book + copy-last-month`.

---

## Phase 5 — Manual marking alongside clock-in (no mode flag) + OT approval workflow

**There is no `attendanceMode` flag.** Clock-in and manual marking coexist permanently; the manual
sheet is added alongside the existing punch path, which is untouched.

- [ ] **5.1 Manual marking with no punches.** `frontend/src/payroll/MonthGridPage.tsx`: fast-entry
  editable sheet — worker × day disposition cells over the existing `/day/:id/disposition` + bulk
  endpoints. "Copy the calendar, then fix exceptions" (`dispositionSource:'auto'` for calendar,
  `'human'` for typed). Confirm a supervisor can mark a day present **without** creating punch rows
  (disposition-only). Do NOT gate off or hide the punch nudge / `PunchPage` — both channels stay live.
- [ ] **5.2 OT enters approval from BOTH routes.** Editable by HR/supervisor/manager, including days
  with no punches (type minutes in). **Auto-derived OT counts too:** when `recomputeDay` produces
  `otMinutes > 0`, the day enters `pending` and fires the approval email — auto OT is never
  auto-paid. **Email-storm guard (the one new bit of logic):** raise the `pending` submission + email
  **once per day**, settle-triggered (closing punch-out or first hand-mark); never re-email a day
  already `pending`/`sent_back`/settled; a later punch that changes the minutes updates the pending
  amount silently without re-notifying. Make submission idempotent per `(orgId,userId,date)`.
- [ ] **5.3 OT approval workflow — model on `ReimbursementClaim`.** `models/AttendanceDay.ts`
  `otDecision`: add `state: 'pending'|'sent_back'|'approved'|'rejected'` + `sendBackReason`; add
  `ot_submitted`/`ot_sent_back` to the `history` enum. `routes/attendance.ts` (or payroll OT route):
  `submit` (idempotent; emails approver), `approve` (partial-able, keep the `minutes ≤ otMinutes` cap),
  `send_back` (reason required, returns to marker), `reject`. Each transition emails via the existing
  `services/reimbursementNotify.ts`-style bridge / `flagEmail` — no new email layer.
- [ ] **5.4 Approver + email.** Default approver role `plant_manager` + `ops_manager` (confirm with
  Tahsin). Reuse `services/email.ts` + the flag/notify pattern; add an `ot_approval` pipeline to the
  email catalog. Opaque error codes to client.
- [ ] **5.5 Close blocks on unsettled OT.** `hasBlockers` (payout): OT in `pending` or `sent_back`
  blocks close; `approved`/`rejected` are settled. Only `approved` minutes reach `computeMonth`.
  Undispositioned employed days still block (unchanged).
- [ ] **5.6 Migration safety.** Existing `otDecision` rows have no `state`: read a missing `state` as
  its terminal `action`. No back-fill of historical OT.
- [ ] **5.7 Test** (`test-attendance.ts` / new `test-ot-approval.ts`): mark OT on a no-punch day →
  `pending` + approver email fired (stub/assert the notify call); approve partial → only approved
  minutes reach payout; send-back sets `sent_back` + reason + marker email, and blocks close; reject
  pays nothing; a legacy row with no `state` reads as its action.
- [ ] `npx tsc --noEmit` + `npm run build`. Commit: `feat(attendance): manual marking alongside clock-in + OT approval workflow`.

---

## Phase 6 — MIS labour bounded by employment

- [ ] **6.1** `services/wages.ts` `sumWagePool` (open-month estimate): resolve the roster as **Users
  employed in the month** (reuse the Phase 1 helper). Monthly worker → monthly wage; daily worker →
  `dailyRate × workingDaysInMonth(calendar)`; both × elapsed fraction; each bounded to the employed part
  of the month.
- [ ] **6.2** `services/payroll.ts` `labourByRole` open-month path: same employment bound, so CM MIS and
  detailed P&L agree on the pool. `contract_labour` (expense-fed) untouched.
- [ ] **6.3 Test** (`test-pnl.ts` / `test-payroll.ts`): a departed worker is excluded from the open-month
  estimate; a mid-month joiner is counted only from `joinedOn`; a daily worker contributes
  `dailyRate × workingDays × fraction`; closed-month `actual` path is unchanged.
- [ ] `npx tsc --noEmit`. Commit: `fix(mis): bound open-month labour estimate by employment`.

---

## Phase 7 — Prod cutover (scoped, `MONGODB_DB=mflow`, orgId=millstory-bangalore)

- [ ] **7.1** Backfill any `joinedOn` gaps found in Phase 0 (should already be done to unblock Phase 1 — verify).
- [ ] **7.2** Confirm the OT approver role(s) for millstory-bangalore (default `plant_manager` + `ops_manager`).
- [ ] **7.3** Set `wageType` for the known daily-wage workers (from Tahsin/Shobhit), on the Employees page; everyone else stays monthly by default.
- [ ] **7.4** Enter daily rates for those workers on the Wages page (or a one-off scoped script).
- [ ] **7.5** Smoke: `verifier-ui` — plant_manager opens Employees, sets a daily worker; supervisor fills the
  manual month grid; payout shows the daily worker paid `rate × present days`. Capture evidence.

## Deploy

- [ ] Full pre-deploy gate scaled to change size: backend `tsc --noEmit` + targeted `test-*.ts` green;
  frontend `npm run build`. Merge to `main` from the primary checkout after `git status` clean.
- [ ] `gcloud run deploy mflow-api --source` (backend) + `firebase deploy --only hosting:mflow` (frontend,
  IPv4 `NODE_OPTIONS`, verify `.env` copied into the worktree bundle if deploying from here).
- [ ] Remove the worktree after merge: `git worktree remove ~/code/mflow-attendance-wages && git branch -d feat/attendance-wages`.

## Sequencing notes

- **Phase 1 is the foundation** — it must land green before 2–6, because the roster pivot changes what
  "enrolled" means everywhere. Phases 2–4 can be built in parallel worktrees once 1 is merged, but 3
  (daily wage) must precede 4's rate-field labelling and 6's daily-worker estimate.
- **Manual marking + OT approval (5) is independent of the wage split (3)** and could ship first if the
  daily/monthly work slips — the sheet and the approval flow work for monthly-only workers on day one.
- **Do not deploy partially.** The roster pivot + wages-page simplify must ship together, or the Wages page
  loses deactivate while enrolment still reads `active`.
