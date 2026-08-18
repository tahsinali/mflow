# Attendance & Wages — employee master, daily vs monthly pay, manual attendance

**Date:** 2026-08-12
**Branch:** `feat/attendance-wages`
**Status:** design

Five changes, one idea: the mill actually runs on a mix of **monthly-salaried** and
**daily-wage** workers, on a **manually kept attendance sheet**, with employment records
(who they are, when they joined, how to pay them) that today live nowhere. The current
system assumes everyone is monthly-salaried, attendance comes from geo-fenced punches, and
"who is on payroll" is inferred from whoever happens to have a wage row. Each of those
assumptions is now wrong for how MillStory operates. This aligns the software with the
operation without throwing away the punch machinery — which becomes a *later mode*, not a
deleted one.

Sits on top of, and does not supersede: `2026-08-05-geo-attendance-design.md` (punch Phase 1),
`2026-08-06-payroll-payout-design.md` (payout Phase 2), `2026-08-11-hr-ops-design.md`
(worker-facing surfaces + per-worker OT trigger).

---

## The load-bearing decision: the roster moves from the wage register to the person

Today enrolment — "who shows up on the confirm queue, the month grid, and the payout" — is
**`enrolledWorkers()` reading `WorkerWage`** (`services/attendanceCalendar.ts`). Having a wage
row *is* being on payroll, and `WorkerWage.active` is the on/off switch. That was a reasonable
shortcut when the wage register was the only worker list.

It stops working the moment we (a) let the Wages page drop its deactivate/delete controls
(§2) and (b) put employment dates on the person as the source of truth (§1). So the roster
moves:

> **Enrolment = a `User` employed in the month** — `joinedOn ≤ monthEnd` AND (`leftOn` empty OR
> `leftOn ≥ monthStart`) — **who carries a wage rate.** A missing rate still warns (as today);
> a *departed* worker (past `leftOn`) simply drops out of the queue instead of generating
> unresolved days forever.

Consequences that ripple through every other section:

- **`WorkerWage.active` is retired from the enrolment path.** Departure is `leftOn`, not a
  wage-row toggle. The column may stay dormant for one release, but nothing reads it to decide
  who is paid. (Per the "beta — breaking data is OK" standing decision, it can be dropped
  outright in a follow-up migration.)
- **The wage register is now purely a *rate book*** — what each person earns, effective-dated —
  not also the roster. Cleaner: one question per model.
- Every roster read (`enrolledWorkers`, `computeMonth`'s `employedInRange`, `sumWagePool`,
  `labourByRole`) resolves against `User` employment. `employedInRange` already does this for
  the closed-month path; the change extends it to the open-month estimate (§5) and to the
  queue/grid materialization.

Everything below assumes this pivot.

---

## 1. The employee master — a real page, fields on `User`

### The page

A new **Employees** page under the HR-Ops section (added 2026-08-11), plant-manager gated.
Today the employment window is edited on **Users & Roles**, a page that is really about
*access* (email, roles, login code, PIN, `isActive`). Employment dates, wage type, phone, and
bank details belong to the person-as-employee, not to their app-login — so they move here, and
Users & Roles goes back to being purely about access.

The page is a list + edit form. Per employee:

| Field | Where it lives | Notes |
|---|---|---|
| Display name, roles | `User` (unchanged) | shown, edited on Users & Roles as today |
| Phone | `User.phone` (new) | contact / future payslip delivery |
| Address | `User.address` (new) | single text field; not structured |
| Bank | `User.bank` (new subdoc) | `{ accountNumber, ifsc, holderName }` — for payouts |
| **Joined on / Left on** | `User.joinedOn` / `User.leftOn` (exist) | **editor moves here from Users & Roles** |
| **Wage type** | `User.wageType` (exists, currently dead) | the daily-vs-monthly checkbox — §3 |
| Current rate | `WorkerWage` (money-gated) | read-only mirror; edited on the Wages page (§2) |

### Why fields on `User`, not a new `EmployeeProfile` collection

The data is strictly 1:1 with the user, and `joinedOn`/`leftOn`/`wageType` are already on
`User` and read in the payroll hot path. A separate collection buys a join on every
roster/payroll query and a second doc to keep in sync, for flat current-value fields. There is
already precedent for a sensitive field on `User` behind `select: false` (`pinHash`).

**The tripwire for splitting later** (recorded so we don't argue it twice): when the HR record
grows *history* or *attachments* — salary revisions, contracts, ID scans, past addresses.
Versioned/attached records justify a second model; flat fields do not. Not now.

### `User.wageType` is being revived, not invented

`wageType: ['daily','hourly','monthly']` and `wageRate` already exist on `User` and are read by
**nothing**. We revive `wageType` as the checkbox's home (`'monthly'` default; `'daily'` when
checked; `'hourly'` stays in the enum, unused). `wageRate` stays dead — the rate amount lives in
the effective-dated `WorkerWage`, not as a single current value on `User` (see §3). We do not
add a field the Wages page would then have to fight for ownership of.

### Aadhaar and other regulated PII — held, deliberately

Aadhaar was discussed and **is not built.** It is regulated PII whose only likely use is the
accountant's statutory filing, which happens outside the app. Pulling it into MFlow adds a
compliance surface (masking, reveal-gating, no-logging, encryption-at-rest questions) for no
in-app operational gain. Phone/address/bank earn their place because the app would *use* them
(contact, payments). Aadhaar goes in "Not built" until there is a concrete in-app use, at which
point it lands as a `select: false` field, masked to last-4, reveal-gated to plant_manager, and
never logged.

### Gating

The Employees page and its write route are **plant-manager gated** — it carries pay-driving
fields (`wageType`, employment dates) and bank details. This matches the existing money-gate on
rates. `attendance_manager` does not get it; a supervisor confirming days does not need bank
account numbers.

---

## 2. Wages page — a rate book, simplified

The Wages page keeps one job: **what each person earns, effective from a month.** Everything that
made it also a roster-management surface is removed.

**Removed:**

- **Deactivate / Activate.** Enrolment is employment now (the roster pivot). A wage row is never
  "turned off" — a departed worker leaves via `leftOn`, and their historical rate rows stay as
  the record of what they earned.
- **Inherited-row rewrite.** Today, editing an *inherited* row silently writes a new row for the
  viewed month, and editing a *real* row rewrites the months it governs. That dual behaviour is a
  footgun. Editing is always "set the rate effective this month" — a new (or upserted) row for the
  viewed month. History is never rewritten by an edit.

**Added:**

- **Copy last month.** The single most common action — "same rates as last month" — is one button:
  for every employed worker without a rate row in the viewed month, create one inheriting the
  latest prior rate. Idempotent; skips workers who already have a row for the month; never touches
  a departed worker. This is what "no ghost rows" means operationally — the month starts fully
  populated instead of the supervisor hunting for who's missing.

**Rate entry is typed by the worker.** A monthly worker's row carries a **monthly** amount; a
daily worker's row carries a **daily** amount (§3). The page reads `User.wageType` to label the
field ("Monthly wage ₹" vs "Daily rate ₹") and to pick which `WorkerWage` field it writes. A
worker with no `wageType` set is treated as monthly (the safe default).

The existing "N workers have no wage on file" warning stays and now reads against the **employed**
roster, so it means exactly "employed people the payout can't pay yet."

---

## 3. Daily vs monthly payroll computation

Today `computeMonth` (`services/payroll.ts`) has **one** path: full monthly wage, minus
`unauthorisedDays × (monthlyWage / absenceDivisor)`, plus OT, minus advances, with a
partial-month proration for mid-month joiners/leavers. That is correct for a salaried worker and
wrong for a daily one.

### The two models

**Monthly (unchanged):** the monthly wage covers the month. Absence *deducts*; the divisor
(default 26) turns the monthly wage into the per-absence day rate. Partial months prorate.

**Daily (new):** you earn for days you actually work. There is no monthly figure to prorate and
no absence to deduct against — a day not worked is simply a day not earned.

```
monthly:  earned    = partialMonth ? dailyRate × payableDays : monthlyWage
          dailyRate = monthlyWage / absenceDivisor
          deduction = unauthorisedDays × dailyRate
          net       = earned − deduction + otPay − advanceRecovered

daily:    earned    = dailyRate × presentDays        // dailyRate stored, not derived
          deduction = 0                               // no absence math — you don't earn, you don't lose
          net       = earned + otPay − advanceRecovered
```

- **`presentDays`** for a daily worker = days with disposition `present` (plus approved OT hours
  on those days). `weekly_off`, `holiday`, `approved_leave`, `unauthorised_leave`, and unmarked
  absence are all simply **unpaid** — the daily worker earns nothing on them. (A future paid-leave
  policy for daily workers would change this; not now.)
- **OT pricing is shared:** `otPay = (approvedOtMinutes/60) × (dailyRate / dailyHours) × otMultiplier`.
  For a monthly worker `dailyRate` is derived; for a daily worker it is the stored rate. `dailyHours`
  (per-worker, default 8) is the OT trigger baseline exactly as fixed on 2026-08-11 — unchanged.
- **No `partialMonth` for daily workers.** Mid-month join/leave is inherent: you only accrue
  `present` days inside `[joinedOn, leftOn]`, so proration falls out for free. `employedInRange`
  still gates who appears.

### Where the daily rate is stored

`WorkerWage` stays the effective-dated rate book. It gains a **`dailyRate`** field alongside
`monthlyWage`; exactly one is populated per row, chosen by the worker's `User.wageType`. We do
**not** overload `monthlyWage` to hold a daily number — the MIS sums `monthlyWage` as a monthly
figure (§5), and a daily rate summed there would under-count by ~26×. `wageForMonth` /
`wageForWorkerMonth` return `{ type, monthlyWage?, dailyRate?, dailyHours, ... }`; `computeMonth`
branches on `type`.

`PayrollMonth.lines` (the freeze) gains `wageType` and `dailyRate` so a closed payslip records
which model it was computed under, alongside the `monthlyWage`/`dailyHours` it already freezes.

### My Wage projection

`MY_WAGE_ENABLED` is still `false` (shared floor logins — 2026-08-11). When it turns on, the
daily branch actually makes the projection *simpler*: "₹rate × days present so far, and ₹rate per
working day remaining if you come in" — no partial-month proration gymnastics. Noted, not built.

---

## 4. Two input channels that coexist, and an overtime approval flow

### There is no mode. Clock-ins and manual marking are both always on.

The earlier framing — "manual now, punch later, behind a flag" — was **wrong** and is dropped
(Tahsin, 2026-08-12). Phone clock-in is not a future cutover. **The attendance sheet and phone
clock-in coexist permanently:** a day can be filled by a worker's own clock-in *or* by someone
marking them present, and both feed the same `AttendanceDay`. There is no `attendanceMode` flag.

This is cheap because the substrate already composes the two cleanly:

- **Clock-in path (auto):** `AttendancePunch` → `recomputeDay` derives `firstInAt`,
  `workedMinutes`, `otMinutes`, `status`, `exceptions`. Unchanged from today.
- **Manual path (human):** a supervisor marks the day's `disposition` (present / weekly_off /
  holiday / approved_leave / unauthorised_leave) directly, no punches required. `dispositionSource`
  is `'human'` for anything typed, `'auto'` for what the calendar materialized.
- **They compose, they don't fight.** `disposition` is the pay truth and is **human-owned** — a
  recompute never touches a `'human'` disposition. So if a worker clocked in, their day is derived
  *and* still dispositionable; if they didn't, a supervisor marks them present with no punch. Same
  row, same substrate, both channels live at once.

The **month grid is an editable sheet** over the existing disposition-write endpoints
(`/day/:id/disposition`, bulk) — "copy the calendar, then fix exceptions." Nothing about it
assumes punches are off; it simply also works when they are.

### Overtime: prepopulated from clock-ins, editable, and approved through a workflow

Two changes to overtime (Tahsin, 2026-08-12):

**1. Prepopulated but editable — and both routes need approval.** `otMinutes` is derived from
clock-ins as today (the prefill). **HR, a supervisor, or a manager can also mark or adjust OT** on
any day — including a day with no punches, where they type the minutes in. So OT has an auto source
and a human source, exactly like attendance itself. **Crucially, auto-derived OT is NOT auto-paid**
(Tahsin, 2026-08-12): when a punch-out produces `otMinutes > 0`, that day enters the same `pending`
approval state and fires the same approval email as hand-marked OT. Nobody's overtime — typed or
clocked — reaches a payout without a human approving it.

**2. A real approval workflow with email — approve / send back / reject.** Today `otDecision` is a
single terminal `approved | rejected` with no notification. That becomes a **submit → notify →
decide** flow, modeled directly on the mature `ReimbursementClaim` pattern (`submitted / sent_back /
resubmitted / approved / rejected`, `sendBackReason`, `notifyReimbursementEvent` emailing each
transition — `services/reimbursementNotify.ts`). Reuse that shape; do not invent a second one.

- **OT enters `pending` and triggers an approval email** to the approver (default `plant_manager` +
  `ops_manager`; confirm the approver role) — whether it was **derived from a punch-out** or
  **marked by hand**.
- The approver can **approve** (optionally partial — approve 60 of 90 minutes, the existing cap
  against inventing pay stays), **send back** (returns to the person who marked it, with a reason,
  to fix the minutes and resubmit), or **reject** (terminal, not paid).
- Each transition emails the relevant party (submitter on send-back/approve/reject), through the
  existing `flagEmail` / notify bridge — nothing new in the email layer.
- **Only `approved` minutes reach a payout.** `sent_back` and `pending` are open items; `rejected`
  pays nothing.

**The email-storm trap.** `recomputeDay` runs on *every* punch event, so a naive "email on
`otMinutes > 0`" fires the approval mail on every mid-shift punch and re-fires it as minutes tick
up. The submission must be **idempotent per day and settle-triggered**: raise the `pending`
submission + email **once**, on the day's closing punch-out (or a first hand-mark), and never
re-email a day that is already `pending`/`sent_back`/settled. A later punch that *changes* the
minutes updates the pending amount silently; it does not re-notify. This is the one genuinely new
piece of logic in the OT flow — the states and email plumbing are reused.

`AttendanceDay.otDecision` grows a `state` (`pending | sent_back | approved | rejected`) and a
`sendBackReason`, and `history` gains `ot_submitted` / `ot_sent_back` events alongside the existing
`ot_approved` / `ot_rejected`.

### What close blocks on

`hasBlockers` (payout refuses to close) checks "undispositioned days" and "pending OT". Under the
workflow, **OT that is `pending` or `sent_back` blocks close** — it is neither paid nor dismissed,
so freezing the month would silently forfeit or invent it. `approved` and `rejected` are settled.
Undispositioned employed days block close exactly as today. No other special-casing.

---

## 5. MIS labour pool bounded by employment

`labourCostForMonth` (open month) estimates via `sumWagePool × monthElapsed.fraction`. Today
`sumWagePool` (`services/wages.ts`) sums **every active `WorkerWage` row**, ignoring
`joinedOn`/`leftOn` entirely — only the *closed*-month path (`computeMonth` → frozen totals)
respects employment. So a departed worker, or one who hasn't joined yet, is counted at full wage
in the open-month estimate and corrected only once the month closes. That is a visible
month-to-month jump in the MIS labour line for no real-world reason.

**Fix:** the open-month estimate resolves its roster the same way close does — **Users employed in
the month** — and sums their rates:

- **Monthly worker:** monthly wage × elapsed fraction (as today).
- **Daily worker:** monthly-equivalent = `dailyRate × workingDaysInMonth(calendar)`, × elapsed
  fraction. (The *estimate* uses expected working days; the closed-month *actual* uses real
  `present` days — the estimate does not read attendance, deliberately, to stay cheap.)
- A mid-month joiner/leaver is included only for the part of the month they are employed, so the
  estimate no longer over- or under-counts them.

`labourByRole` (the detailed-P&L role split) gets the same employment bound on its open-month path,
so the CM MIS and the detailed P&L agree on who is in the labour pool. `contract_labour` (the
expense-fed piece-rate line, `pnlLines.ts`) is untouched — it is not payroll-fed and not affected
by this pivot.

---

## Blast radius (measure against prod before building)

- **`enrolledWorkers` pivot.** Everyone currently enrolled has a `WorkerWage` row; do they all have
  `joinedOn`? The 4 HR workers do (2026-08-01). Any enrolled worker **without** `joinedOn` would
  vanish from the roster under the pivot. Audit `User.joinedOn` coverage for everyone with a wage
  row *before* switching enrolment; backfill `joinedOn` for any gap (the seed pattern already sets
  it to the accounting-start month's first day).
- **`wageType` coverage.** Every existing wage row is monthly today. Defaulting `wageType` unset →
  `'monthly'` keeps every current worker on the existing math — no silent repricing. Only workers
  explicitly checked "daily" move to the new branch.
- **Coexisting channels.** Prod is punch-configured but barely used (per 2026-08-11, of 181 August
  day-rows only 3 carry worked time — all unclosed punch-ins). Manual marking is added *alongside*
  clock-in, not instead of it; nothing about the existing punch path is removed or gated off.
- **OT approval migration.** Existing `otDecision` rows are terminal `approved`/`rejected` with no
  `state`. Treat a missing `state` as its action (`approved`→`approved`, `rejected`→`rejected`);
  only newly-marked OT enters the `pending` workflow. No back-fill of historical OT.
- **No `PayrollMonth` has ever been closed** (2026-08-11) — no frozen payout can shift under the
  daily/monthly split or the roster pivot.

---

## Not built (YAGNI / deferred)

- **Aadhaar / regulated ID PII** — §1. Held until a concrete in-app use.
- **`EmployeeProfile` collection** — §1. Flat fields on `User` until the record grows history/attachments.
- **Paid leave for daily workers** — §3. Every non-present day is unpaid for now.
- **Per-worker shift *window*** — still only shift *length* is per-worker (inherited from 2026-08-11);
  `late_in` fires off the org-wide start time and only applies to clock-in days.
- **My Wage** stays dark (`MY_WAGE_ENABLED = false`) — shared floor logins, unchanged from 2026-08-11.
- **Dropping `WorkerWage.active` from the schema** — retired from logic now; column drop is a
  follow-up migration, not this change.
- **`wageType: 'hourly'`** — stays in the enum, unused. No hourly workers exist.
