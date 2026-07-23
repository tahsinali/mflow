# MFlow HRMS — Master Design

**Date:** 2026-07-23
**Branch/worktree:** `feat/hrms` (`~/code/mflow-hrms`)
**Status:** Vision approved. This is the umbrella design; each slice below gets its own spec → plan → build over the coming days.

---

## 1. Purpose

Add a Human Resources Management System to MFlow so the MillStory flour mill can run
attendance, leave, and payroll for its floor + office crew inside the same app that already
runs production. HRMS reuses MFlow's existing engines (schedule/log + cron, ledger, recurring
template → monthly draft, money-access gating) rather than introducing parallel machinery.

**Primary users:** a dedicated **HR** person (new role, money-trusted), supervisors (leave
approval), plant manager (oversight), and every worker (self-service: own attendance, leave,
payslip, advances).

## 2. Goals

- Geo-fenced self check-in / check-out on each worker's own smartphone, with anti-fraud that
  never traps a genuine worker.
- Cheerful, human check-in/out experience with a **hard checkout gate** that stops workers
  leaving with loose ends (open tasks, due compliance logs).
- Leave management: 4 categories, balances, request + approval workflow, self-service.
- Attendance-driven monthly payroll (gross), including overtime and leave loss-of-pay.
- **Salary advances** with EMI-style recovery from payroll (India-critical).
- HR dashboard + reporting: muster roll, salary statements, leave/vacation balances, advances.

## 3. Non-goals (deferred, not designed here)

- Statutory filings / registers (PF/ESI challans, Form 16), automated statutory deductions —
  payroll computes **gross**; PF/ESI/PT/TDS are **manual payslip line items** for now.
- Full & final exit settlement.
- Statutory bonus (Payment of Bonus Act / Diwali bonus).
- Rebuilding reimbursements — MFlow already has a Reimbursements module; HRMS **links** to it,
  does not duplicate it.
- Multi-location geo-fence (single mill location assumed; model leaves room to extend).
- Actual money movement / bank integration — payslip net pay + advance disbursement **reference**
  bank/UPI details but the payout itself stays manual/outside the app.

## 4. Decisions locked (from brainstorm)

| Topic | Decision |
|---|---|
| **Attendance capture** | Every worker self-checks-in on their **own smartphone**; per-device GPS provides the geo-fence. No kiosk/muster split. |
| **Geo-fence policy** | **Soft — always allow** check-in. Stamp distance-from-mill + accuracy. If **outside fence OR GPS unavailable**, require a **check-in selfie** and flag it to an HR review queue. Selfie is the exception path only (cheap storage). |
| **Checkout gate** | **Hard block** until the worker has no loose ends: (a) no MFlow `Task` still `ready`/`in_progress` + no running timer; (b) no hygiene/maintenance/pest `ComplianceSchedule` due today and unlogged. **Escape:** worker may clock out by selecting a **reason** → routes to supervisor/HR as a review item (audit trail, not silent). |
| **Work schedule** | **Shift templates + per-worker override.** HR defines named shifts (start/end/expected hours); each worker is assigned one and may override start/end/hours on their profile. Weekly-off configurable, **default Sunday**. Holiday calendar in config. |
| **Overtime** | OT = time worked **beyond that worker's own expected hours** (a 12h-shift worker earns OT only after 12h). Multiplier configurable, **default 2×** (Factories Act), editable. |
| **Leave categories** | Earned (EL), Casual, Sick, Unpaid. |
| **Leave entitlement** | Casual + Sick = **fixed annual quota** (HR-set), credited up front. EL = **drips by days actually worked** (statutory ≈ 1 day per 20 worked). Unpaid = unlimited. Carry-forward configurable per category. |
| **Leave approval** | **Supervisor approves/rejects**; **HR has full visibility + override**. |
| **Payroll scope** | **Attendance-driven gross**: wageType (daily/hourly/monthly — already on `User`) × attendance + OT + leave LOP. Deductions manual. Monthly pay period. Run = draft → review → lock → publish payslips. |
| **Advances** | Worker requests → HR approves → disbursed (outside payroll) → recovered as a **fixed EMI deduction over N months** until cleared. Per-worker advance ledger; shows on payslip + HR dashboard; supports early settlement + skip-a-month. |
| **HR role** | New `hr` role with **`hasMoneyAccess`** (sees/sets wages, runs payroll, sees all attendance/leave/payslips). Held by a **dedicated HR person** (seed `hr@millstory.in`-style account); designed to be delegable. |
| **Money visibility** | Wage/pay numbers = HR + plant_manager only. Workers see **only their own** attendance/leave/payslip/advance. |
| **Included extras** | Comp-off, employee documents (Aadhaar/PAN/contract/bank on profile via Firebase Storage), birthday/anniversary check-in cheer, bank/UPI payout details on profile. |
| **Core (not extra)** | Attendance regularization/correction requests, holiday calendar, late-mark grace period, employee self-service "My HR", payslip PDF, muster-roll export, push-notify on approvals/payslips (reuses MFlow notify infra). |

## 5. Roles & access model

- **`hr`** (new, `hasMoneyAccess`): employee profiles, config, all attendance, leave override,
  payroll runs, advances, all reports. Lands on HR dashboard.
- **`supervisor`**: approves/rejects leave for their crew; sees their crew's attendance;
  receives blocked-checkout review items.
- **`plant_manager`**: oversight of everything HR (money-trusted), can act as HR.
- **All workers**: "My HR" self-service — own attendance history, leave balances + request,
  own payslips, own advance balance. No visibility into anyone else's pay.

Add `hr` to `services/roles.ts` `ROLES` + `ROLE_PRIORITY`, `User.ts` roles enum, and Firebase
custom-claim plumbing. Extend the money-access gate (`hasMoneyAccess`) to include `hr`.

## 6. Architecture & reuse

| HRMS need | Reused MFlow pattern |
|---|---|
| Attendance/leave overdue + EL accrual + advance-recovery sweeps | `ComplianceSchedule`/`ComplianceLog` + Cloud Scheduler cron (sweeps consolidated ~07:00 IST) |
| Advance outstanding, payroll payout, cash-flow impact | `AccountEntry` ledger + Cash Flow page |
| Monthly payroll run (template → editable monthly draft → lock → publish) | `RecurringExpense` → monthly "expected" draft model |
| Checkout compliance gate | existing `ComplianceSchedule`/`Log` "due today" query |
| Checkout workflow gate | existing `Task` engine (`assignedTo`, `ready`/`in_progress`, timers) |
| Money gating | `hasMoneyAccess` / ₹ = PM-only convention |
| Payslip / muster PDF | `services/pdfPrimitives.ts` |
| Selfie / document storage | Firebase Storage (client-side upload, like existing photo surfaces; `MAX_PHOTOS` convention) |
| Notifications | MFlow notify + `notifyEmail` fallback; escalation ladder (`services/escalation.ts`) |

**Test-data note:** HRMS rows are org-scoped config/operational data, **not** keyed off a
production job. They are **not** purged by "Purge test data" (which only touches test *jobs* +
children). Scope all HR scripts by `orgId`.

## 7. Data model (new)

Field lists are indicative; finalized per-slice.

- **`HrConfig`** (one per org): leaveQuotas {casual, sick} , elAccrualRule (perDaysWorked),
  carryForward per category, weeklyOffDefault, otMultiplier (default 2), otThreshold policy,
  holidayCalendar [{date, name}], geoFence {centerLat, centerLng, radiusM}, lateGraceMins,
  halfDayThresholdMins, cheerfulMessages {checkIn[], checkOut[], birthday[], anniversary[]},
  checkoutGate {workflow: on, compliance: on}, payDayOfMonth.
- **`ShiftTemplate`**: orgId, name, startTime, endTime, expectedHours, breakMins, isActive.
- **User (extended)**: joiningDate, dateOfBirth, department, designation, shiftTemplateId,
  scheduleOverride {startTime?, endTime?, expectedHours?}, weeklyOff, bankDetails {…}, upiId,
  documents [{type, url, uploadedAt}]. (wageType/wageRate already exist.)
- **`Attendance`** (one per worker per day): userId, orgId, date, checkInAt,
  checkInGeo {lat, lng, accuracyM, distanceM, inFence}, checkInSelfieUrl?, checkOutAt,
  checkOutGeo, status (present | half_day | absent | weekly_off | holiday | on_leave | late),
  workedMinutes, otMinutes, lateMinutes, checkoutOverride {reason, itemsOutstanding[]}?,
  flags [], regularization {requestedBy, reason, approvedBy, status}?.
- **`LeaveRequest`**: userId, orgId, category, fromDate, toDate, days, reason, status
  (pending | approved | rejected | cancelled), approvedBy, decisionAt, hrOverride?.
- **`LeaveBalance`**: userId, orgId, year, category, entitled, accrued, taken, balance
  (+ EL accrual entries / ledger for the per-days-worked drip).
- **`SalaryAdvance`**: userId, orgId, amount, reason, status (requested | approved | rejected |
  disbursed | recovering | closed), approvedBy, disbursedAt, installmentAmount, months,
  outstanding, schedule [{month, planned, recovered, status}], earlySettledAt?.
- **`PayrollRun`**: orgId, month, status (draft | locked | published), generatedBy, totals.
- **`Payslip`**: userId, orgId, runId, month, attendanceSummary {present, absent, leave, ot},
  earnings [{label, amount}], deductions [{label, amount}] (manual PF/ESI/PT/TDS + advance
  recovery), advanceRecovery, gross, net, pdfUrl.
- **Comp-off**: tracked as a special leave-balance category credited when `Attendance.status`
  is worked on a weekly_off/holiday; consumable like other leave.

## 8. Build sequence (each = its own spec → plan → build)

### Slice 0 — Foundation
`hr` role end-to-end (roles.ts, User enum, Firebase claims, `hasMoneyAccess`, seed account).
Employee profile extension (joiningDate, DOB, department, designation, shift, weeklyOff,
bank/UPI, documents). `HrConfig` + `ShiftTemplate` models + HR config screens. HR nav shell +
"My HR" self-service shell. No behavior yet — the scaffold everything else builds on.

### Slice 1 — Attendance
Geo-fenced check-in/out UI (own phone, GPS). Soft-flag + selfie-on-exception + HR review queue.
Cheerful messages (incl. birthday/anniversary). Hard checkout gate over `Task` + `ComplianceLog`
with reason/override → supervisor/HR review. Attendance status computation (present/late/half/
absent/OT) against shift. Regularization requests. Attendance sweep cron (mark absentees, close
dangling check-ins).

### Slice 2 — Leave
4 categories, `LeaveBalance` (fixed quotas + EL per-days-worked accrual + comp-off credit),
`LeaveRequest` + supervisor approval + HR override, self-service request/cancel/see-balance,
carry-forward at year boundary, notify on decision.

### Slice 3 — Payroll & Advances
Monthly `PayrollRun`: draft from attendance + OT + leave LOP; manual deduction lines; advance
recovery pulled in. `SalaryAdvance` request → HR approve → disburse (AccountEntry) → EMI
schedule → recover on each run. Lock + publish → `Payslip` PDFs to workers. Cash Flow impact.

### Slice 4 — HR dashboard & reporting
HR dashboard (headcount, today's attendance, pending approvals, out-of-fence flags, advances
outstanding). Reports: muster roll (legal register export), per-worker salary statement,
leave/vacation balance statement, advance-balance report. Worker "My HR" complete.

## 9. Cross-cutting best practices baked in

- **Never trap a worker:** soft geo-fence, checkout override with reason, regularization path.
- **Audit trail everywhere:** overrides, HR leave overrides, advance approvals, payroll locks.
- **Deny-by-default money:** wage numbers HR/PM-only; workers see only their own.
- **Org-scoped, not job-scoped:** all HR data scoped by `orgId`; excluded from test-data purge.
- **Delightful, not just functional:** rotating cheerful messages, birthday/anniversary cheer,
  a checkout that feels like "all clear, go home" rather than a punch clock.

## 10. Open questions to resolve at slice-spec time

- EL accrual exact formula + rounding (per-day-worked → fractional days; how displayed).
- OT multiplier for work on weekly-off/holiday vs normal-day OT (same 2× or different?).
- Comp-off: full day vs pro-rated by hours worked on the off-day; expiry window.
- Payslip delivery channel beyond in-app PDF (email? WhatsApp?) — infra exists, decide later.
- Half-day pay treatment and late-mark → half-day conversion thresholds.
- Whether net pay auto-posts to Cash Flow or stays a manual reconciliation.

---

*Next: this umbrella spec is reviewed, then Slice 0 gets its own detailed spec → implementation plan.*
