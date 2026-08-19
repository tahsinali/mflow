# Wage model correction + bulk rate editing on Employees

**Date:** 2026-08-20
**Decided with:** Shobhit
**Status:** designed, not built
**Branch:** `feat/workerfix` (worktree `~/code/mflow-workerfix`)

---

## 1. Why

Two separate things, deliberately shipped together because the second is useless without the first.

**(a) The pay math in prod does not match the mill's actual pay rules.** `computeMonth`
(`backend/src/services/payroll.ts:154`) docks a monthly worker for every unauthorised day from day
one, and pays a daily worker off a flat stored `dailyRate` that never touches a salary or a
working-day count. Both are wrong:

| | shipped today | the actual rule |
|---|---|---|
| **monthly** | `earned = monthlyWage`, `deduction = unauthorisedDays × monthlyWage/26` | salaried employee — full salary, deduction only **past a per-worker grace allowance** |
| **daily** | `earned = dailyRate × presentDays` | monthly salary **÷ that month's actual working days** × days worked |

Note the inversion: the current *monthly* formula is nearly the correct *daily* one.

**(b) There is no way to correct 21 workers in one sitting.** Rates, hours and shift start are
editable one worker at a time behind an Edit toggle on `/hr/employees`. Correcting a roster after a
rule change means 21 expand-edit-save cycles. This is the "fix on the ground" ask.

The stakes are higher than they look: `enrolledWorkers()` (`attendanceCalendar.ts:145`) gates
payroll on a worker **having a `WorkerWage` row at all** *and* on `User.joinedOn` being set. A
worker missing either can punch in all month and stays invisible to the confirm queue, the month
grid and the payout. The grid is the enrolment surface, not just a convenience.

---

## 2. The pay model

Both wage types are now driven by a **monthly salary**. `WorkerWage.dailyRate` stops being an input.

Let, for a worker in month `M`:

- `W` — `WorkerWage.monthlyWage` (both types now)
- `D` — this **worker's** working days in `M`: calendar days minus their weekly off day minus
  holidays. Today's `workingDaysInMonth(cal, M)` (`attendanceCalendar.ts:90`, already used by
  `baseEmployedWages`) is org-wide and becomes per-worker — see "Per-worker weekly off day" below.
- `dayRate = W / D`
- `present` — `AttendanceDay` rows with `disposition === 'present'`
- `unauth` — rows with `disposition === 'unauthorised_leave'`
- `G` — `WorkerWage.absenceGraceDays`, new, per worker

### Daily

```
earned    = dayRate × present
deduction = 0
```

`present` counts every day the worker was present, **including weekly offs and holidays they turned
up for**. The divisor excludes those days, so a daily worker who works all 31 days in August earns
more than `W`. **This is intended** (Shobhit, 2026-08-20): for a daily worker the monthly salary is
a rate basis, not a ceiling. Anyone reading the payout will see totals above the stated salary and
must not "fix" it.

### Monthly

```
chargeable = max(0, unauth − G)
earned     = W                       (full month)
           = dayRate × payableDays   (partial month — joined or left mid-month)
deduction  = chargeable × dayRate
```

`payableDays` keeps its current meaning: rows with a disposition that is neither `weekly_off` nor
`holiday`. The full-month case stays a flat `W` rather than `dayRate × payableDays` — unmarked days
carry no disposition, so prorating a full month would silently underpay wherever the queue is
behind.

`G` is **monthly-only**. For a daily worker, absence already means an unpaid day; a grace allowance
would mean paying for a day not worked. The grid renders the column disabled on daily rows.

### Per-worker weekly off day

`WorkerWage.weeklyOffDay` — new, `0`–`6` (Sun–Sat). **The only source of a worker's off day. There
is no org-level fallback** (Shobhit, 2026-08-20: "don't set any week off at org level").

The mill's actual shape: **monthly = employee = Sunday. Daily = worker = varies per person.**

Required for correctness on a staggered roster, which is the normal case in a mill that does not
shut. If Laxmi's off day is Tuesday but the org says Sunday, she works ~27 days against a 26-day
divisor and is overpaid ~4% every month; with her own off day, `D` and her worked days agree and a
full month pays exactly `W`.

**Every enrolled worker needs one — this is an operational precondition, not a nice-to-have.**
Because there is no fallback, a worker without an off day cannot be paid. The grid is where that
gets filled in; see the bulk-fill action in §4.

**Applies to BOTH wage types, not daily-only.** A monthly worker on a staggered roster is the one
who actually loses money: their real off day materialises as a day needing a disposition, which
burns the grace allowance and then deducts, while the Sunday they worked reads as an off day. They
also need it for the divisor, since `D` now sets both the deduction rate and the OT rate. The field
is nullable and falls back either way, so universal is the *smaller* change — there is no
restriction to build.

**Blank is UNCONFIGURED, not a fallback.** No schema default (a default of Sunday would move every
worker's divisor on the deploy that adds the field), and crucially no resolution to the org array
either. A blank value must never quietly become a number:

- `computeMonth` does not price the worker — a `missingOffDay` line flag, alongside the existing
  `missingWage`, rather than a payout computed off a 31-day divisor.
- `openItems` blocks the month close, naming them.
- The grid flags them the way it already flags "no rate on file".
- `autoDisposition` auto-marks nothing for them, so their days land in the confirm queue. A human is
  asked; nothing is guessed.

This is the whole point of dropping the org fallback. `calendarSettings` reads
`org?.settings?.weeklyOffDays ?? [0]` and `??` does not fire on prod's `[]`, so a fallback path here
would resolve a blank worker to all 31 calendar days and cut their pay ~16% with nothing on screen
to show for it. Stop reading `settings.weeklyOffDays` for the divisor and for `autoDisposition`
entirely; org-level `holidays` is unaffected and stays.

Same three-state WRITE contract as `shiftStart`: key omitted = leave alone, `null` = clear back to
unconfigured, number = set.

**A single weekday, not an array.** The org keeps its array; a worker gets one day. Two off days for
one person is a follow-up, not a wider field on every row.

**Already-materialised days self-heal — no backfill script.** `materializeRange`
(`attendanceCalendar.ts:183`) recomputes `autoDisposition` across its whole window and writes only
what differs, so the next queue or month-grid load re-dispositions the affected rows. It skips
`dispositionSource: 'human'` rows, and `autoDisposition` still lets punches beat the calendar, so a
Sunday actually worked stays `present`.

*Expected one-time cost:* days flipping from `weekly_off` to no-disposition land in the confirm
queue — roughly one item per past no-punch off-day per moved worker. Bounded by
`cal.dispositionsFrom`. Say so in the UI when off days are saved, or it reads as a queue bug.

*Resolution is per-date, not per-run.* `materializeRange` spans 45 days and can straddle a month
boundary, and `weeklyOffDay` is effective-dated like the rest of the row. Resolve it per (worker,
date) via a `Map<month, wages>` built from a `wageForMonth` call per month in the range — at most
three. Using one month's value for the whole window is the silent-wrong-month bug.

### Overtime

```
otHourlyRate = dayRate / dailyHours
otPay        = (approvedOtMinutes / 60) × otHourlyRate × otMultiplier
```

Unchanged in shape, but `dayRate` moves from `W/26` (monthly) and `dailyRate` (daily) to `W/D` for
both. OT therefore costs slightly more in months with more off-days. `dailyHours` keeps its two
existing jobs — OT denominator and OT trigger threshold — untouched.

### What happens to `absenceDivisor`

`settings.attendance.absenceDivisor` (prod: 26) is **orphaned by this change**. Both the deduction
basis and the OT basis move to `W/D`. Leave the field in place and stop reading it, or remove it in
a follow-up — do not quietly repurpose it.

---

## 3. Why there is no org-level weekly off

Prod holds `settings.weeklyOffDays: []` and **it stays that way, deliberately**. Monthly employees
are all Sunday; daily workers vary per person. An org-wide value would be right for one group and
wrong for the other, and "wrong" here means a wrong divisor, which means wrong pay.

The trap this avoids: `calendarSettings` (`attendanceCalendar.ts:52`) reads
`org?.settings?.weeklyOffDays ?? [0]`, and `??` does not fire on an empty array — so the existing
fallback silently yields "no off days at all", i.e. `D = 31` for August instead of ~26, a ~16% cut
to every daily worker's day rate plus every monthly worker's deduction and OT rate. Rather than fix
the fallback, remove reliance on it: the per-worker field is the only source, and its absence is a
loud blocker rather than a quiet guess.

**Consequence to plan for:** on the deploy that ships this, every enrolled worker has a blank
`weeklyOffDay` and is therefore unpayable until the grid is filled in. That is intended — it is the
correction sitting this whole change exists to enable — but the month cannot close until it is done.

## 4. The Employees grid

Added to the existing `/hr/employees` page (Shobhit: "use the employees tab for this"). No new nav
entry, no new route. Same `HR_WAGES_ROLES` gate (`plant_manager` + `hr`) on both the page and every
endpoint — unchanged.

Two tiers on one page:

- **Per-worker card (existing, unchanged)** — contact, bank, employment window, pay-type flip. The
  rare, careful edits.
- **Rate grid (new)** — full-width, inline-editable, below the roster.

```
Rates — August 2026 · 26 working days                       4 changed
─────────────────────────────────────────────────────────────────────
            [ Set all monthly workers to Sunday ]

Worker    Type      Monthly ₹    Hrs   Shift    Week off    Grace
Imran     monthly   [ 21600 ]    [12]  [09:00]  [Sun ▾]     [ 2 ]   ₹831/day · 26d
Jamal     monthly   [ 21600 ]    [12]  [09:00]  [Sun ▾]     [ 2 ]   ₹831/day · 26d
Bharat    monthly   [ 18000 ]    [ 9]  [09:00]  [Tue ▾]     [ 0 ]   ₹667/day · 27d
Laxmi     daily     [ 12000 ]    [ 8]  [06:00]  [Thu ▾]       —     ₹480/day · 25d
Ravi      monthly   [       ]    [ 8]  [     ]  [    ▾]     [ 0 ]   no rate · no off day
                                                  [ Review changes → ]
```

### Decisions

**Type IS editable in the grid.** This reverses an earlier call in this same document. The reason
for keeping it out was that flipping type invalidates the row's rate — true under the old model,
where monthly read `monthlyWage` and daily read `dailyRate`. Under §2 both types take the SAME
`monthlyWage` and the type only selects which formula divides it, so a flip is now a safe,
same-number change. Combined with Shobhit's 2026-08-20 answer that **most of the floor is on the
wrong type** (recorded monthly, actually daily, because monthly was the only path that worked), a
read-only column would mean ~17 per-worker card visits — precisely the pain this grid exists to
remove.

Cost, accepted: one Save now writes two collections (`User.wageType` and `WorkerWage`). Handle it in
the single bulk endpoint rather than having the client fire 17 profile PATCHes alongside it —
partial failure across two endpoints is far worse than within one. Per row, write `User` first, then
the wage row, and report each row's outcome; a half-applied row is still coherent under the new
model (the salary is valid for either formula) but must not be reported as a success.

Flipping type in the grid enables/disables that row's grace box live, since grace is monthly-only.

**No effective-from control in the grid.** Writes go to the current month, matching the per-worker
form's default. Future-dating a raise stays a per-worker-card operation.

**Save sends every row, not only edited ones.** Explicitly chosen. The unique index on
`(orgId, userId, effectiveMonth)` makes this an upsert, so the cost is one row per worker per month
rather than duplicates. The trade-off accepted: a worker whose rate has not changed since June gets
an August row anyway, so "unchanged since June" is no longer readable off the rate book.

**Rows with a blank salary are skipped.** This is not dirty-tracking — it is a correctness guard.
Writing `monthlyWage: 0` would create a row, and a row is what `enrolledWorkers()` keys on, so a
blank box would silently enrol someone into payroll at ₹0. Worse than leaving them unenrolled and
visible in the "no rate on file" banner.

**Save all goes through a diff confirm.** Editing `dailyHours` moves three things at once — the OT
hourly rate, the OT trigger threshold, and the stale-punch window. That is the same class of change
that gave every 8h worker an hour of phantom daily OT in August. The confirm shows counts by field
("3 salaries, 17 daily-hours, effective August 2026") before commit.

  *Implementation note:* the confirm step needs a loaded-vs-current comparison anyway, so
  dirty-tracking falls out of it for free. If dirty-only saves are ever wanted, it is a one-line
  change at the send site — do not build it now.

**Week off is a required dropdown.** Seven weekdays, no "mill default" option — there is no org
fallback to defer to. A row that has never been set renders empty and flagged, and the derived
₹/day column reads "off day not set" rather than a number. Changing it moves that row's working-day
count and therefore its ₹/day, shown immediately.

**"Set all monthly workers to Sunday" bulk fill.** Monthly employees are uniformly Sunday, so
filling 17 dropdowns by hand is pointless typing. The button fills the dropdowns as *pending*
changes — visibly, in the grid — and they flow through the same diff confirm as everything else. It
never touches daily rows, whose whole point is that they differ. Deliberately a button and not a UI
default: a silent default would stamp Sunday on people nobody looked at, given that Save sends every
row.

**Live derived day-rate per row.** The `₹831/day · 26d` column is read-only and recomputes as the
salary box or the week-off dropdown changes, showing the working-day count it divided by. This is
what makes `D` visible; without it the divisor is invisible machinery and the `weeklyOffDays`
misconfiguration above is undetectable by eye.

---

## 5. Backend

### `WorkerWage` — new fields

```ts
// Unauthorised-leave days absorbed before pay is docked, per worker per effective month. Monthly
// workers only — a daily worker's absence is already unpaid, so a grace would mean paying for a day
// not worked. Defaults to 0, NOT to some absorbed allowance: 0 reproduces today's deduct-from-day-one
// behaviour exactly, so nobody gets a pay rise on the deploy that ships this field. The allowance
// only exists once someone sets it in the grid.
absenceGraceDays: { type: Number, default: 0, min: 0, max: 31 },
```

```ts
// This worker's weekly off day, 0-6 (Sun-Sat). Nullable with NO default: blank falls back to the
// org's settings.weeklyOffDays. A default of Sunday would move every worker's divisor on the deploy
// that adds this field. Applies to monthly workers too, not just daily - on a staggered roster the
// monthly worker is the one who loses money, since their real off day otherwise materialises as an
// absence that burns the grace allowance and then deducts.
weeklyOffDay: { type: Number, min: 0, max: 6 },
```

Also add **`updatedBy`**, set on every write. `createdBy` is `$setOnInsert` only, so editing an
existing row currently records nobody — untenable once one click can move 21 people's pay.

### `POST /api/reports/wages/bulk`

```
body     { effectiveMonth, rows: [{ userId, wageType, monthlyWage, dailyHours, shiftStart,
                                   weeklyOffDay, absenceGraceDays }] }
returns  { saved: n, results: [{ userId, ok, error? }] }
```

- Same `HR_WAGES_ROLES` gate as the rest of `routes/workerWages.ts`.
- **Non-atomic, per-row results.** A typo in row 9 must not discard the other 20. The client
  validates ranges before sending, so server-side rejects should be rare; when they happen the grid
  keeps those rows dirty and highlighted rather than showing one pass/fail toast.
- **Extract the existing per-row upsert** from `workerWages.ts:141` into a shared helper that both
  the single POST and the bulk endpoint call. The three-state `shiftStart` contract (key omitted =
  leave alone / `null` = clear to org default / number = set) must not drift between two
  implementations.
- `wageType` writes `User.wageType` for that worker, in the same per-row unit as the wage write.
  Explicit field allowlist — no `...req.body` spread reaching a `User` update.
- `orgId` from `res.locals.orgId`, `updatedBy` from `res.locals.uid`, never from the body. Every
  `userId` re-checked against `User` in this org, as the single POST already does.

---

## 6. Ripple checklist

Everything verified as reading the fields this changes:

- [ ] `computeMonth` (`payroll.ts:154`) — both branches rewritten per §2; `missingWage` for a daily
      worker flips from `!wage?.dailyRate` to `!wage?.monthlyWage`.
- [ ] Frozen `PayrollLine.dailyRate` — now freeze the **derived** `W/D` for that month rather than a
      stored field. More useful: it records what a day was actually worth in August.
- [ ] `openItems` / `hasBlockers` (`payroll.ts:107,147`) — new `weekly_offs_unconfigured` blocker.
- [ ] `baseEmployedWages` (`wages.ts:198`) — `amount = w.type === 'daily' ? dailyRate × workingDays
      : monthlyWage` collapses to just `monthlyWage` for both types. This line already assumed
      `dailyRate × workingDays` is the monthly equivalent, so the new model makes MIS *more*
      consistent, not less.
- [ ] `sumWagePool` / `employmentBoundedWagePool` / `labourCostForMonth` / `labourByRole` — all sit
      on `baseEmployedWages`; confirm no second read of `dailyRate`.
- [ ] `calendarSettings` (`attendanceCalendar.ts:52`) — stop resolving `weeklyOffDays` for the
      divisor and for `autoDisposition`. `holidays` and `dispositionsFrom` unaffected.
- [ ] `autoDisposition` (`attendanceCalendar.ts:161`) — takes the worker's off day instead of
      reading `cal.weeklyOffDays`, and auto-marks nothing when it is unset; `materializeRange` resolves it per (worker, date) across the
      months its window spans.
- [ ] `workingDaysInMonth` (`attendanceCalendar.ts:90`) — becomes per-worker. Both callers
      (`baseEmployedWages`, the new `computeMonth`) pass the worker's off day.
- [ ] `serialize` (`workerWages.ts:36`) — add `absenceGraceDays` and `weeklyOffDay`.
- [ ] `MyWagePage` / `GET /api/payroll/me/wage` — a worker's own projection uses the same formulas.
- [ ] `frontend/src/reports/api.ts` — `WageRow` type, `addWage` signature, new bulk call.
- [ ] `EmployeesPage.tsx` — grid, plus the per-worker card's rate box relabelled for daily workers
      (it says "Daily rate ₹" today; both types now take a monthly salary).

## 7. Reclassifying the floor to daily — the real risk

Shobhit, 2026-08-20: most of the floor is recorded as monthly but is actually daily. Re-typing them
is the point of the grid. **It is also the single most dangerous thing in this design**, and it must
not happen before the attendance data is checked.

The two formulas depend on completely different data:

- **monthly** pays `W` whether or not a single day was ever dispositioned. Attendance quality affects
  only the deduction, which is now capped by a grace allowance.
- **daily** pays `dayRate × present`, and `present` means an `AttendanceDay` with
  `disposition === 'present'`. **No dispositions ⇒ near-zero pay.**

So flipping the floor to daily converts attendance completeness from a reporting nicety into the
thing that decides whether people get paid at all. As of 2026-08-11 only 3 of 181 August
`AttendanceDay` rows carried any worked time, and no `PayrollMonth` had ever been closed — punch-outs
were not happening. Human-set dispositions may well have filled the gap since; nobody has checked.

**A human disposition set today cannot be auto-corrected later.** `materializeRange` skips
`dispositionSource: 'human'` rows, and `POST /:month/bulk-disposition` stamps exactly that. So the
August backlog fix (planned for 2026-08-21, plant manager or HR) must NOT bulk-mark weekly offs:
monthly employees are Sunday but daily workers vary, so a blanket-Sunday pass permanently locks a
wrong off day onto every daily worker whose real day differs, beyond the reach of the per-worker
field shipping here. Mark only `present` / `approved_leave` / `unauthorised_leave`; leave weekly offs
null and let `autoDisposition` fill them per worker once `weeklyOffDay` exists — auto rows stay
correctable.

Note also that dispositions and the divisor are independent: `D` comes from `weeklyOffDay`, never
from what the days were marked as. Perfect dispositions do not remove the need to set the field.

**Required before any reclassification:** count August `AttendanceDay` rows by `disposition` for the
workers being flipped. If `present` days are missing or sparse, fix the dispositions FIRST (the
confirm queue and month grid already exist for exactly this) and reclassify after. Reclassifying
first produces a payout of roughly zero for the floor, from correct code.

Worth considering as a build item: have the grid show each worker's `present`-day count for the
current month next to the type toggle, so the consequence of flipping someone is visible at the
moment of flipping rather than discovered at close.

## 8. Migration

No `PayrollMonth` has ever been closed, so there is no frozen payout to stay compatible with.
Confirm that is still true before building.

Existing daily rows carry `dailyRate` and no `monthlyWage`. **Do not auto-convert** — any
`dailyRate × N` guess silently changes someone's pay. Leave them, let `missingWage` flag them, and
let them surface in the grid as a blank salary box for the correction sitting the grid exists for.
Check first how many prod rows actually have `wageType: 'daily'`; it may be zero.

## 9. Tests

New file alongside `test-shift-start.ts` / `test-hr-ops.ts`:

- grace: `unauth ≤ G` → no deduction; `unauth > G` → only the excess is charged
- `absenceGraceDays` defaulting to 0 reproduces today's deduction exactly
- grace is ignored on a daily row
- daily: `earned = W/D × present`; a worked Sunday pushes the total **above** `W`
- `D` excludes weekly offs and holidays
- per-worker `weeklyOffDay` overrides the org array in both `D` and `autoDisposition`
- a worker whose off day is Tuesday, working every Sun-Mon, earns exactly `W` over a full month
- blank `weeklyOffDay` is NEVER resolved to a number: `computeMonth` flags `missingOffDay` and does
  not price the worker, `openItems` blocks close and names them, `autoDisposition` auto-marks nothing
- an org with `weeklyOffDays: []` changes nothing about a worker who has their own off day
- changing a worker's off day re-dispositions their auto rows on the next materialize, and leaves
  `dispositionSource: 'human'` rows and punched-`present` days untouched
- off-day resolution across a month boundary uses each date's own effective row
- `weeklyOffDays: []` raises the close blocker
- OT priced off `W/D`, not `W/26`
- partial-month monthly (mid-month joiner)
- bulk endpoint: role gate, per-row results on partial failure, blank salary skipped, out-of-range
  values rejected, `shiftStart` and `weeklyOffDay` three-state preserved, `updatedBy` written
- bulk endpoint writes `User.wageType` and the wage row as one per-row unit, reporting a row where
  the first write lands and the second fails as a failure, not a success
- flipping a worker monthly→daily keeps their `monthlyWage` intact and only changes which formula
  prices them

Then: backend `npx tsc --noEmit`, frontend `npm run build` (not `tsc --noEmit`), and `verifier-ui`
for the grid.

## 10. Open

- Where the grace allowance is *reported*. Deducting past a limit is visible on the payslip; the
  allowance being consumed is not. Probably belongs on the month grid, not in this cut.
- Whether `absenceDivisor` is removed or left orphaned.
- PF/ESI still assumed outside MFlow.
