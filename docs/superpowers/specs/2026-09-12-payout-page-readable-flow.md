# Payout page: a row that reads left to right

**Status:** DESIGN — not built. Worktree `~/code/mflow-payoutfix`, branch `feat/payoutfix`.
**Raised by:** Shobhit, 2026-09-12 — "it does not read like a flow yet."
**Decisions by:** Shobhit, 2026-09-12, in the brainstorm recorded below.

**This supersedes two decisions from `2026-09-07-payout-days-and-offday-ot.md`:**
`absenceDivisor` is NOT retired — it becomes the monthly employee's divisor (§2). And "one day rate
everywhere" now means *one day rate per wage type*: daily wagers keep the real per-worker calendar,
salaried staff move to the flat divisor. That is deliberate, not drift — see §2.

## The complaint

The payout table is nine columns that don't tell a story. `Wage · Days · Unpaid · Earned ·
Deduction · OT · Advance · Net` — the eye has to jump, and `Earned` is already net of a daily
worker's absences, so there is no starting number anywhere on the row.

## The shape

**Salary − Deduction + Overtime − Advance = Net**, left to right, checkable by eye.

    Worker | Days | Unpaid | Salary | Day rate | Deduction | OT | Advance | Net

Still nine columns: `Wage` becomes `Salary`, `Earned` drops out, `Day rate` comes in. The day group
(Days, Unpaid) sits right after the name, as asked.

    Employee    Days     Unpaid   Salary   Day rate   Deduct    OT      Advance    Net
    Rajkumar    24/26      2      30,000    1,153.85  -2,308   +577     -2,000   26,269
    Sonu        26/26      -      45,000    1,730.77       -      -          -   45,000
    Ambika      21/26      5      18,000      692.31  -3,462   +231       -500   14,269

## 1. What `earned` becomes

Today `netPayable = earned − deduction + otPay`, and for a daily worker `deduction` is hardcoded `0`
(`services/payroll.ts:353`) — absent days never appear as a deduction, they simply never get added
to `earned`. So `Salary` as a first column would price nothing.

**Decision (Option A):** the Salary column carries the full monthly figure for both wage types, and
the Deductions column carries everything that pulls it down. Same rupees, presented as a
subtraction. `earned` stays on the API and in the frozen line — it is what MIS reads
(`labourCostForMonth`) and what a closed month's audit needs — it just stops being a column.

**Deductions are absences only** (Shobhit). Not damages, not canteen, not recoveries. If other
docks are ever needed they get their own column, not this one.

## 2. The two wage types are priced on different denominators — on purpose

**Monthly employee (salaried).** The month *is* `settings.attendance.absenceDivisor` days — 26 in
prod, org-configurable, and it stays in Setup → Attendance. The real calendar does not enter.

    planned  = absenceDivisor
    dayRate  = monthlyWage / absenceDivisor
    Days     = absenceDivisor − unpaidAbsenceDays      (see §3)
    Unpaid   = unpaidAbsenceDays
    Deduct   = max(0, unpaidAbsenceDays − absenceGraceDays) × dayRate
    Salary   = monthlyWage
    OT       = none; monthly staff are OT-ineligible (services/otApproval.ts otEligible)

**Daily wager.** Nothing about their computation moves. Real per-worker calendar, as shipped
2026-08-20 / 2026-09-07:

    planned  = workingDaysForWorker(month, their weeklyOffDay, observesHolidays = false)
    dayRate  = monthlyWage / planned
    Days     = planned − unpaidAbsenceDays
    Deduct   = unpaidAbsenceDays × dayRate
    Salary   = monthlyWage
    OT       = approved minutes × dayRate/dailyHours × 1, incl. pro-rated off-day work

**Why the split is right, not sloppy:** a salaried person is paid for the month; the divisor only
prices an absence, and a fixed one is the normal convention. A daily wager's entire payslip is
`rate × days`, so their divisor has to track the calendar they actually work or the month's total
is wrong. Consequence to state out loud: in **February 2026** (24 real working days for a
Sunday-off worker) a monthly employee's absence costs ₹1,153.85 while a daily colleague's costs
₹1,250. That is intended.

Real working days for a Sunday-off worker, 2026: Feb 24 · Nov 25 · Mar/Aug/Sep 26. The flat divisor
diverges from the calendar in most months; §3 is what stops that showing up as a phantom shortfall.

### `weeklyOffDay` stops pricing a monthly employee

`payroll.ts:374` zeroes an entire payslip when `workingDays` is null, and `openItems
.workersWithoutOffDay` blocks the close. Under a flat divisor a monthly employee's pay no longer
depends on their off day, so **neither should apply to them** — the off day still drives their
attendance auto-marking, but it must stop being able to zero their salary. It remains a hard
blocker for daily wagers, whose rate is unknowable without it.

## 3. The Days column: `paid / planned`

**The numerator is days PAID, not days attended** (Shobhit, 2026-09-12 — "Reading A"). Paid leave
counts as a day, because it is paid. So:

    Days = planned − unpaidAbsenceDays
    the gap between the two numbers is ALWAYS exactly the Unpaid column

Perfect attendance reads `26 / 26` in every month including February. A monthly employee with 2
days of casual leave and 2 unpaid absences reads `24 / 26 · Unpaid 2`, and the 2 paid-leave days
are the difference between them.

**Header is `Days`, not `Worked`** — "worked" would be a lie the moment paid leave is inside. The
tooltip carries the decomposition: *"N days paid out of M planned. Includes X days of paid leave.
The Y-day gap is unpaid absence — see Deductions."*

**No paid-leave column** (Shobhit). It is recoverable by arithmetic and lives in the tooltip.

**This fixes a real inconsistency**, not just a layout. Today a monthly employee's numerator is
`payableDays`, which counts every dispositioned working day *including unauthorised absences*
(`payroll.ts:287`) — and since an undispositioned day blocks the close, by payout time it reads
`26 / 26` essentially always. It is a column that carries no information for salaried staff and
sits next to a deduction it appears to contradict.

**Paid-leave day counts must be populated for monthly employees.** `paidLeaveDays` is currently
hardcoded `0` for them (`payroll.ts:317`, set only in the daily branch). One-line fix in
`computeMonth`; needed for the tooltip and for the CSV.

**Grace is monthly-only and stays that way.** `absenceGraceDays` is read only in the monthly branch
today. A daily wager has no grace — an absent day is simply an unpaid day. (Flagged rather than
changed: nobody asked to give daily workers a grace allowance.)

## 4. Day rate gets its own column

Sits immediately after Salary (Shobhit: "it's a useful marker to have"). It is the number that
explains every deduction and every overtime hour, and under §2 it now differs between wage types
in the same table — which is exactly when it needs to be visible rather than inferred.

Already frozen on the line as `dailyRate` (`payroll.ts:385`), derived not stored.

## 5. Part-month joiners and leavers — required by §1

Without this, Option A shows someone who joined on the 15th a **₹15,000 "deduction"** for not
having been employed yet. `workingDaysForWorker` spans the whole month and is never clipped to
`joinedOn` (`attendanceCalendar.ts:112`).

**Fix:** for a part-month line, `planned` = working days inside `[max(joinedOn, first),
min(leftOn, last)]` and `Salary` = `planned × dayRate` — i.e. the pro-rated figure, tagged
`part month` as it is today. The rate itself does not change: a monthly employee is still priced at
`monthlyWage / absenceDivisor`, a daily wager at `monthlyWage / their full-month working days`.

Note this is the one place a monthly employee's `weeklyOffDay` still matters for money, since the
employed window has to be counted against a real calendar.

## 6. CSV export

Reuse `frontend/src/lib/csv.tsx` — `toCsv` / `downloadCsv` / `CsvButton`, client-side off the rows
already loaded, as six other pages do. Filename `payout-<month>.csv`. Sits next to Print.

**On-screen columns plus audit extras** (Shobhit), because this file has a second job: `POST
/:month/reopen` does `PayrollMonth.deleteOne` (`routes/payroll.ts:667`), destroying every
hand-typed `advanceRecovered` — figures that exist nowhere else and have to be re-typed exactly at
re-close. The CSV is the safety copy that trap has been asking for since the August run.

    Employee, Wage type, Weekly off day, Planned days, Days paid, Unpaid days,
    Paid leave days, Off-day worked days, Salary, Day rate, Deduction,
    Chargeable absence days, Grace days, Approved OT minutes, OT pay,
    Advance recovered, Advance outstanding, Net

`chargeableAbsenceDays` and `absenceGraceDays` are already on the backend line but not on the
frontend `PayrollLine` type (`frontend/src/payroll/api.ts:64`) — add them.

## 7. Advance stays an editable input

Unchanged (Shobhit). Still typed per worker per month, still capped server-side twice (never more
than outstanding, never enough to take net below zero). It is the one cell on the row that is an
input rather than a readout, and that is fine — it is the only number HR decides at payout time.

## 8. Bug in scope: approved WFH pays a daily wager ₹0

`disposition: 'wfh'` is a real stored value (`routes/attendance.ts:759`), but the daily branch
counts `r.disposition === 'present'` only (`payroll.ts:348`). An approved work-from-home day
therefore earns a daily worker nothing. Monthly staff are unaffected (`payableDays` includes it and
it is not unauthorised, so no deduction).

`wfh` must count as a paid day everywhere `present` does, for both wage types. Under §3 it lands
inside the Days numerator, exactly like paid leave.

## 9. The four summary tiles

They currently read `Earned / Deductions / Overtime / Net payable` — which would contradict the new
columns the moment §1 lands. **Reorder to mirror the row, ending on the number that matters**
(Shobhit, 2026-09-12):

    Total salary  →  Deductions  →  Overtime  →  Total to be paid

`Earned` disappears from the tiles for the same reason it disappears from the columns: it is not a
starting number. `Total salary` is `sum(monthlyWage)` across the sheet, pro-rated for part-month
lines exactly as the Salary column is.

**Advance recovery is deliberately NOT shown in the tiles** (Shobhit, 2026-09-12), so the four
numbers will not reconcile to the last rupee. That is intended:

> "the summary at least gives me a view on how my payout is structured. Advance is just a micro
> nuance — that instead of the employee earning the money later, he was given some money before he
> is owed."

The tiles answer *what does this month's wage bill consist of*, which is a question about salary,
absence and overtime. An advance is a timing difference in when cash moved, not a component of the
bill — it belongs on the row, where it is settled per worker, and nowhere else. Do not add a fifth
tile and do not net it into `Total to be paid`.

## 10. `MyWagePage` — already off; NO WORK IN THIS CHANGE

**My Wage has been disabled since 2026-08-12 and stays that way.** `MY_WAGE_ENABLED = false` in
both `frontend/src/nav/navItems.ts:131` and `backend/src/routes/payroll.ts:97` — the nav entry is
dropped, `App.tsx:170` never registers the route, and `canSeeOwnWage` refuses the endpoint. Shared
floor logins are the reason: a self-only screen still shows one worker another's pay when two
people use one login.

Confirmed 2026-09-12 (Shobhit: *"hide the My Wage page then — I'm okay if the worker does not see
any information instead of seeing wrong information"*). **Touch nothing here.** In particular, do
not "fix" the page to match the new payout while it is dark; it would be untested UI shipped for
nobody, and the flag's whole point is that both halves flip together.

### If it is ever re-enabled, it must first be brought in line with this spec

Recorded so a future flag flip does not quietly resurrect the pre-2026-09-12 model:

- **Show planned working days only** — drop the `payableDays of workingDays` numerator at
  `MyWagePage.tsx:91`. Planned days resolve per §2/§5: `absenceDivisor` for a monthly employee,
  the worker's own `workingDays` for a daily wager, clipped to the employment window on a
  part-month line.
- **The value beside it is the salary, not `earned`** (§1), or the deduction line below
  double-counts the absence.
- **The unpaid-days line** (`MyWagePage.tsx:107`) renders only `when deduction > 0`, so it has
  never appeared for a daily wager. Under §1 it would start to — which is correct, and is the
  point.
- **`Paid earlier` history** reads `{workingDays} working days`, not `{payableDays} days`
  (`MyWagePage.tsx:187`), degrading to the bare count for a line frozen before 2026-09.
- **Backend gap:** the closed-month branch of `GET /payroll/me/wage` (`routes/payroll.ts:150`) does
  not return `workingDays`, though the frozen line carries it. History entries lack it too.
- **Advance stays netted into `projectedTakeHome`** — deliberately unlike §9, because this page
  answers *what will I be handed* rather than *how is the wage bill structured*.

## REJECTED — over-drawn leave, carry-forward vs deduct-this-month

Raised and then **explicitly rejected by Shobhit, 2026-09-12**, after being designed. Recorded here
so it is not re-proposed as an improvement:

> "to simplify for monthly wage workers — I would advise against building this as it disrupts the
> flow being followed for daily workers, who don't have an option to carry forward the deduction
> later, who do not have leaves."

The idea was an HR control at month end letting a negative casual/annual balance either be deducted
as absence that month or carried into next month's accrual. **Do not build it.** The reason is the
one that matters: it would give salaried staff a timing lever over their own deductions that daily
wagers have no equivalent of, and two different rules for when an unpaid day hits a payslip is
exactly the kind of divergence this whole redesign exists to remove.

**What stays true without it:** a leave balance may still go negative, and that remains a *warning*
on the payout and never a blocker (`services/leave.ts:266`), which is the behaviour shipped today.
An over-drawn day is still paid. Nothing in this spec changes that.

## Settled rule — do not revisit: daily wagers get paid leave

A daily wager's `approved_leave` day earns a **full day's wage** (`payroll.ts:352`,
`earned = dayRate × (presentDays + paidLeaveDays)`), shipped 2026-09-07 on the rule *"for a daily
wage worker there are only 2 concepts — paid leave and unpaid leave."* There is no accrual and no
balance for them; the cap is the approver.

**This is deliberate and stands** (Shobhit, 2026-09-12: *"what I have said and implemented before
stands… I do not have an intent to change the paid leave logic for daily wage workers"*). It is
recorded here only so that the `leave.ts:145` comment — *"a daily wager's leave already pays
nothing, so a balance would price nothing"* — is not mistaken for current behaviour and re-raised
as a bug. The comment is stale; the code is correct.

## Tests

- Daily wager, 24 of 26 worked, 2 unpaid, 4h off-day shift approved, ₹2,000 advance → row sums
  exactly: 30,000 − 2,308 + 577 − 2,000 = 26,269.
- Monthly employee, February 2026, perfect attendance → `26 / 26`, deduction ₹0. The 24 real
  working days must not surface as a shortfall.
- Monthly employee, 2 paid leave + 2 unpaid, grace 2 → `24 / 26 · Unpaid 2 · Deduction ₹0`; tooltip
  names both the leave and the grace.
- Monthly employee, 4 unpaid, grace 2 → `22 / 26 · Unpaid 4 · Deduction 2 × dayRate`.
- Monthly vs daily in the same month: day rates differ (`/26` vs `/24` in February) and both are
  visible in the Day rate column.
- Monthly employee with no `weeklyOffDay` → full salary, close not blocked. Daily wager with none →
  still zeroed, still blocks.
- Part-month monthly joiner on the 15th → pro-rated Salary, `13 / 13`, no phantom deduction.
- Approved WFH day → counts as paid for a daily wager; earned rises by one day rate.
- Off-day work, daily wager → stays out of the Days numerator, still paid through OT at 1×.
- CSV round-trip on a closed month: every frozen field present, `advanceRecovered` included.
- CSV formula-injection guard holds on a worker name beginning `=`.
- Summary tiles: `Total salary`, `Deductions`, `Overtime`, `Total to be paid` — the first three
  are the wage bill's structure and do NOT net out advance recovery; only the row does.
- `MY_WAGE_ENABLED` is still `false` on both sides after this change, and `test-hr-ops.ts` still
  skips the enabled-path suite. No My Wage behaviour is in scope.
