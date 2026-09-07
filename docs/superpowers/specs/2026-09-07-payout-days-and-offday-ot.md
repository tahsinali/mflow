# Payout "Days" column + off-day work as pro-rated OT

**Status:** BUILT on `feat/hrsep` 2026-09-07 — code, tests and docs. **Not deployed, and August has
not been recalculated**; both are deliberate manual steps, see *Recalculating August 2026*.

**Raised by:** HR, while running **August 2026** payroll.
**Decisions by:** Shobhit, 2026-09-07 (this doc supersedes the 2026-08-20 note in
`services/payroll.ts` that an off day worked is paid as a plain extra day at 1×).

## The complaint

The Payout page's **Days** column showed a worker **27 days in a 26-day August**. HR read it as a
bug in the working-day count; it is not — it is the Days column counting a day that is not a
working day.

## Why it happens

A punch on a week-off day auto-dispositions as `present`, not `weekly_off` — punches beat the
calendar (`services/attendanceCalendar.ts:288`, `autoDisposition`). That is correct: the worker
really was there, and stamping `weekly_off` would erase real attendance. But downstream, nothing
re-separates that day from an ordinary one:

- `presentDays` (daily wage) counts it → shown as 27.
- `payableDays` (monthly) counts it too — it only excludes rows *dispositioned* `weekly_off` /
  `holiday`, which this row no longer is.
- `PayoutPage.tsx:158` renders one bare number with no denominator, so there is nothing on screen
  to compare 27 against.

Nothing is lost in the data: the payroll line already carries `weeklyOffDay` and `workingDays`, and
`computeMonth` already holds the holiday set. "Was this date this worker's off day or a holiday" is
recomputable from `weekdayOf(row.date)` + `cal.holidays` — **no schema change, no migration.**

## The rule (as instructed)

1. **Days column shows `worked / possible`** — e.g. `24 / 26`. The numerator counts only days
   worked that fall on that worker's own working days; the denominator is their `workingDays` for
   the month (month − their `weeklyOffDay` − holidays). Both wage types.
2. **A day worked on a week-off day never increments the numerator.** It is not a working day.
3. **It is paid as OT Pay, pro-rated by hours, at 1× — no multiplier.**

       offDayPay = dailyRate × (workedMinutes / (dailyHours × 60))

   No multiplier is applied. It still reports in the **OT** column and the `otPay` field, so it
   stays out of `earned` and out of the Days count.

4. **Ordinary weekday OT is also 1×** (Shobhit, 2026-09-07). Overtime is paid at the plain hourly
   rate; there is no premium. Prod already runs at 1 — this ratifies the live setting and fixes
   the stale 1.5 code defaults.

5. **Off-day pay goes through the normal OT approval gate** (Shobhit, 2026-09-07). It is not
   auto-paid — see *Approval* below.

## What this does to the money

For a ₹30,000 / 26-day worker who covered one **full** off-day shift:

| | Today | After |
|---|---|---|
| Days | `27` | `26 / 26` |
| Earned | ₹31,154 (= 1153.85 × 27) | ₹30,000 (= 1153.85 × 26) |
| OT Pay | ₹0 | ₹1,154 |
| **Net** | **₹31,154** | **₹31,154** |

**A full off-day shift is revenue-neutral — this is a reclassification, not a restatement.** Only
two cases move money, and both are the point of the change:

- a **short** off-day shift now pays pro-rata instead of a full day (down);
- a **long** off-day shift now pays for the hours actually worked (up).

A worker who covers their own off day still earns above their stated monthly figure. That part of
the 2026-08-20 decision stands; only the pricing basis changes.

## Scope

- **Daily-wage workers:** full behaviour above.
- **Monthly workers:** display-only (`24 / 26`), since salary is paid for the month regardless —
  **except a part-month joiner/leaver**, whose `earned = dayRate × payableDays`. They are being
  over-paid by the same off-day inflation today and must get the same numerator fix.
- **Holidays worked:** treated identically to a week-off day. `workingDays` already excludes
  holidays, so a holiday worked is likewise not a working day. *(Assumption — flag if wrong.)*
- **Ordinary weekday OT** (minutes past `dailyHours`, past the 30-min threshold) keeps its
  detection rule and is paid at **1×**. Prod already runs at 1, so no live figure moves; the fix is
  to the code defaults — see *The otMultiplier change* below.

## Known asymmetry (intended, but say it out loud)

A normal working day pays a **full** day at `dailyRate` however many hours were worked; an off day
pays **pro-rata** by hours. That is what was asked for, but it means a 4-hour Tuesday pays more than
a 4-hour Sunday. Worth surfacing to HR so it does not come back as a second bug report.

## Approval

**Off-day pay goes through the OT approval gate** (decided; my auto-pay recommendation was
overruled). Only `approvedOtMinutes` reaches a payout, and unsettled OT blocks month close
(`services/otApproval.ts`).

This is a real behaviour change, because off-day work generates **no `otMinutes` today** — an
8-hour off-day shift is 0 minutes over baseline, so it has never entered that workflow. After this
ships, every off-day shift becomes:

- a **pending OT submission** for an approver, and
- a **month-close blocker** until settled.

Implementation: an off-day (or holiday) `present` row must submit its `workedMinutes` as OT via the
existing `submitOt` path, rather than only submitting `workedMinutes − dailyHours` past the
threshold. The 30-minute `otThresholdMinutes` must **not** gate an off day — a 20-minute Sunday is
still a day the worker was called in, and silently dropping it forfeits their pay.

`otEligible` currently restricts OT to daily-wage workers. Off-day submissions inherit that gate,
which is consistent with the rest of this spec (monthly workers are display-only).

## The otMultiplier change (1.5 → 1)

**Prod is already at 1× — this is probably a no-op in production.** Prod org config for
`millstory-bangalore` was read on 2026-08-11 and showed `otMultiplier: 1`, deliberately kept there
(the 1.5 from the 2026-08-06 decision was never adopted). **Verify in Setup → Attendance before
assuming it** — that reading is a month old — but if it still says 1, no August OT figure moves
because of this decision, and nothing needs telling to HR.

What IS wrong is the **code default of `1.5`**, in seven places: `Organization.ts:228`,
`PayrollMonth.ts:61`, `services/attendance.ts:41`, `routes/admin.ts:79,289`, plus test/seed
fixtures. An org that never explicitly set the field reads `?? 1.5`. Change these to `1`.

The setting itself is editable at **Setup → Attendance** (`SystemAdminPage.tsx:880`, bounded 0–5),
so any live correction needs no deploy.

Open question: with the multiplier fixed at 1 by policy, is `otMultiplier` still worth exposing as
a tunable setting at all — or does it follow `absenceDivisor` into retirement? Leave it for now;
unlike `absenceDivisor` it is still a live computational input.

## STOP — recalculating August as designed CUTS PAY. Read this first.

Measured against prod on 2026-09-07 (`backend/src/payroll-offday-impact.ts`). August 2026 is closed
(2026-09-06, by Devi): 24 lines, `earned` ₹5,70,436, `otPay` ₹7,107, net ₹5,61,795.

**37 present-days across 19 of the 24 workers fall on a non-working date** — so HR's "27 days in a
26-day month" is not one worker's oddity, it is nearly the whole roster. That part the fix handles.

**The problem is hours. Only 24 of those 37 rows have `workedMinutes > 0`; 13 have none at all**,
and several of the remaining 24 carry a few minutes rather than a shift. Attendance is largely
hand-marked here — only 199 of August's 584 `present` days have any worked time recorded.

Off-day pay is `dailyRate × workedMinutes / (dailyHours × 60)`. With no minutes recorded that is
**₹0**. So on a naive recompute a daily worker loses the whole day: it leaves `presentDays` (−1 day
of `earned`) and nothing comes back as overtime.

    Rajkumar    3 off-days, ALL 3 with no hours   → −₹4,250
    Ambika      2 off-days, both with no hours    → −₹1,167
    Navratan    5 off-days, 1 with no hours       → −₹1,083 of ₹5,417 reclassified
    Imran       1 off-day, minutes only, not hours→ −₹864 → ≈₹36

Roughly **₹22,770 of daily-worker `earned` reclassifies**, and the share not backed by recorded
hours simply vanishes. The "a full off-day shift is revenue-neutral" result above is still correct —
it just does not describe August, because August's off-days mostly have no shift recorded.

**Second blocker:** `recomputeDay` only runs on punch events, so deploying the new derivation does
**not** backfill August. Those 37 rows would generate no off-day `otMinutes` at all, and with the
approval gate on, nothing pays even where hours exist. A backfill is required, not optional.

### The bigger problem: an off-day OT figure CHANGED MEANING

Simulated read-only against prod (`backend/src/payroll-offday-simulate.ts`). **August's net goes
₹5,61,795 → ₹5,47,627, a cut of ₹14,168 across 12 daily workers.** Every single one loses.

The no-hours rows are only half of it. Under the OLD rule an off-day OT figure meant *"extra hours
on top of a day that was already paid in full"*. Under the new rule it becomes *"the whole day's
pay"*. So every historical off-day OT decision in August now means something its approver never
intended:

    Gopi      08-15  approved 184 min → was full day ₹833 + 3h OT.  Now: 3h, total.
    Navratan  08-02  approved 360 min → was full day + 6h OT.       Now: 6h, total.
    Rajkumar  08-02  approved 300 min → was full day + 5h OT.       Now: 5h, total.
    MITHUN    08-23  approved  35 min → was full day + 35min.       Now: 35 min, total.
    Laxmi     08-30  approved  40 min → was full day + 40min.       Now: 40 min, total.
    Navratan  08-16  REJECTED 717 min → was full day, no OT.        Now: ZERO for a day worked.

A rejection is the sharpest case: it used to mean "no overtime premium", and now means "no pay at
all for that day".

**This collapses to ONE instruction, which also covers the no-hours rows:** for every off-day shift
in August, the day's OT minutes must be set to **the hours actually worked that day** — not the
excess over a shift, and not left at whatever was decided under the old meaning. Twelve rows.

### Malikarjun +₹416 — RESOLVED, and it exposes a separate bug

Not a simulation error. His 240 min of overtime on **2026-08-27** (an ordinary Thursday) was
**approved on 2026-09-07 11:09 — a day AFTER the month closed** (2026-09-06 09:16). The frozen line
records `approvedOtMinutes: 0` / `otPay: 0`; 240 min × ₹104.17/h = ₹416.67 is real money he is owed
and the closed payslip does not contain.

**The separate bug: approving overtime after a month closes is silently inert.** `PayrollMonth`
freezes the payslip, and nothing recomputes it — so the approver clicks approve, the day reads
`approved` ever after, and no rupee ever reaches the worker. There is no warning anywhere in the
flow. That is not specific to this feature and predates it, but it is now costing somebody money.

Options, none of them built:
  - block the OT decide route for a month that is closed (`409 month_closed`), forcing a reopen;
  - warn on the OT screen that this day belongs to a closed month and will not pay unless reopened;
  - let a close-time sweep report OT approved after the close, so it is at least visible.

**Recommendation: the 409.** A decision that cannot pay should not be accepted in the first place.
Worth a BACKLOG entry of its own — it is not part of the off-day work.

### What has to happen before August can be recomputed

1. **Decide what an off-day with no recorded hours is worth.** The options, none of them free:
   - treat a no-hours off-day `present` as a FULL day (`dailyHours`) — restores the old money
     exactly, but pays 8 hours for a day nobody logged;
   - have HR enter the real hours for those 13 rows — correct, and the only version that is
     actually true, but it is manual work against a month already paid;
   - pay ₹0 — defensible only if those days genuinely were not worked, which nobody has checked.

   **Recommendation: HR enters hours for the 13, and anything still blank is treated as a full day**
   so that nobody is silently docked for the app's own missing punch data.
2. **Write the backfill** — re-derive `otMinutes` for August's off-day rows and submit them for
   approval, since `recomputeDay` will not.
3. Only then run the sequence below.

## Recalculating August 2026

August is closed and frozen (`PayrollMonth`). It must be **reopened and re-closed** to pick up all
of the above. Sequence matters:

1. **Export / screenshot the closed August payout FIRST.** `POST /:month/reopen`
   (`routes/payroll.ts:667`) does `PayrollMonth.deleteOne` — the frozen lines are **destroyed**,
   including each worker's typed-in `advanceRecovered`. Those amounts are entered by hand at close
   and exist nowhere else. Without a copy they cannot be reproduced.
2. Reopen also calls `reverseRecoveries` — every August advance recovery is pushed back onto the
   worker's outstanding balance. That is correct, but it means the recovery amounts must be
   re-typed at re-close, exactly as they were, or somebody's advance silently un-recovers.
3. Confirm `otMultiplier` is 1 in Setup **before** re-closing — the policy snapshot is taken at
   close. Prod was already at 1 as of 2026-08-11, so this is likely just a check, not a change.
4. Re-closing will now be **blocked by pending off-day OT** for every August off-day shift (see
   *Approval*). Those have to be approved before August can close again.
5. Reopen is plant_manager-only and refuses if the month has posted ledger entries
   (`reopen_blocked_posted`). Posting isn't switched on, so this should not fire — but check.

**Recommendation:** dry-run the whole sequence against the dev database first. This is a
destructive, hand-re-entry-dependent operation on a month that has already been paid.

## One day rate, everywhere (in scope — decided 2026-09-07)

> "It's inconsistent to show different information on different pages." — Shobhit

**A day is worth `monthlyWage / workingDays` for that worker in that month, and every screen shows
that same number.** Three places currently don't:

- **`routes/payroll.ts:183`** — the worker's own wage page computes
  `dailyRate = monthlyWage / policy.absenceDivisor`, the retired **flat 26**, instead of
  `line.dailyRate`. In a 27-working-day month the worker sees a day priced ~4% higher than the
  payout does. Fix: read `line.dailyRate` off the computed line; never recompute a rate here.
- **`routes/payroll.ts:194`** — `remainingWorkingDays` filters on the **org-wide**
  `cal.weeklyOffDays`, not the worker's own `weeklyOffDay`. That org field is empty in prod and
  `calendarSettings` reads it as `?? [0]`, so every non-Sunday-off worker's projection is built on
  the wrong off day. Fix: use `line.weeklyOffDay`, the same input `workingDaysForWorker` takes.
- **`PayoutPage.tsx:92`** — the footer prints *"computed at divisor {absenceDivisor}"*, i.e.
  **"computed at divisor 26"**, while the page is actually computing some workers at 27. This is
  almost certainly what triggered HR's report: a 27 in the Days column sitting directly above a
  line claiming everything was divided by 26. Replace it with the per-worker denominator — which
  the new `24 / 26` column now carries anyway — and drop the false claim.

### `absenceDivisor` is dead after this

`services/payroll.ts` already stopped using it ("The retired `absenceDivisor` (a flat 26) is
deliberately not used"). `routes/payroll.ts:183` is its **last remaining computational reader**.
Once that is fixed the field prices nothing at all, yet is still editable at Setup → Attendance and
still printed on the payout footer — a setting an admin can change that silently does nothing.

Retire it: stop rendering it, remove the Setup input, and leave the stored field in place on
`Organization` / `PayrollMonth.policySnapshot` so closed months keep their historical snapshot
readable. Do **not** drop it from the schema.

## Touch points

- `backend/src/services/payroll.ts` — `computeMonth`: split `presentDays` / `payableDays` into
  working-day presence vs off-day presence; add off-day pay into `otPay` without `otMultiplier`;
  add the off-day day count + minutes to `PayrollLine` so the UI and the payslip can show it.
- `backend/src/services/attendanceCalendar.ts` — no change expected; `workingDaysForWorker` is
  already the right denominator.
- `frontend/src/payroll/PayoutPage.tsx:158` — render `worked / workingDays`; column header/tooltip
  should say what the denominator is.
- `frontend/src/payroll/MyWagePage.tsx:91,187` — the worker's own view says "N days worked" off
  `payableDays`; same inflation, same fix.
- Payslip / payroll export — off-day pay needs a line of its own, not silently merged into OT hours.
- `backend/src/services/attendance.ts` — submit off-day `workedMinutes` as OT, bypassing
  `otThresholdMinutes`; drop the 1.5 default.
- `frontend/src/payroll/PayoutPage.tsx:92` — footer: remove the false "divisor 26" claim; "OT ×1"
  is accurate but reads oddly, consider dropping the multiplier from the footer too.
- `frontend/src/admin/SystemAdminPage.tsx` — remove the `absenceDivisor` input (it prices nothing).
- August 2026 is re-closed under the new rules — see *Recalculating August 2026*.

## Tests

- Daily worker, full 8h off-day shift, OT **approved** → Days `26 / 26`, earned ₹30,000,
  otPay ₹1,154, net unchanged.
- Same shift, OT **pending** → otPay ₹0, and the month will not close.
- Daily worker, 4h off-day shift → otPay halves; Days unchanged at `26 / 26`.
- Off-day shift under 30 minutes → still submits OT; `otThresholdMinutes` must not swallow it.
- Weekday OT of 2h at ₹138.89/hr (27-day month) → ₹277.78 — multiplier 1, and priced off
  `workingDays`, not the flat 26.
- **Cross-page consistency:** for a Wednesday-off worker in August (27 working days), the day rate
  shown on the payout page, the worker's own wage page and the payslip are byte-identical
  (₹1,111.11), and none of them shows ₹1,153.85.
- Worker page projection for a non-Sunday-off worker uses THEIR off day, not the org's.
- Monthly worker with an off-day punch → Days stops over-counting; net unchanged.
- Part-month monthly joiner with an off-day punch → `earned` drops by one day.
- Worker with no `weeklyOffDay` → still `missingOffDay`, still blocks close, Days shows no
  denominator rather than a guessed one.
- August 2026 regression: a worker whose off day is Tue–Fri (27 working days) vs Sun/Mon/Sat (26).
