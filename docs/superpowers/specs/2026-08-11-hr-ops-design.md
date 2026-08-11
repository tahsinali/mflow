# HR-Ops — worker-facing attendance & pay, and a per-worker overtime trigger

**Date:** 2026-08-11
**Branch:** `feat/hrph`
**Status:** design + as-built

Four changes, driven by one idea: attendance and pay currently exist only as *management*
surfaces. A worker punches and then never sees another thing about their own money until
cash arrives. This gives them two screens — punch, and what they're owed — and puts every
attendance surface under one section instead of scattering them between My Warehouse and Money.

Related: `2026-08-05-geo-attendance-design.md` (Phase 1), `2026-08-06-payroll-payout-design.md`
(Phase 2). Neither is superseded; this sits on top of both.

---

## 0. Four worker logins (done)

`imran`, `jamal`, `bharat`, `laxmi` @millstory.in, all `packer`, `joinedOn` 2026-08-01,
password `mill2026`, with August `WorkerWage` rows (₹21,600@12h, ₹21,600@12h, ₹18,000@9h,
₹12,000@8h). Created in prod by `backend/src/seed-hr-workers.ts`.

This closes the coverage gap accepted 2026-08-05: a worker with no MFlow login cannot be paid.

Two traps the script encodes, both worth knowing before writing another seed:

- **Firebase Auth is shared between local and prod** (one project, `mflow-millstory`) while Mongo
  is walled off per-environment by `MONGODB_DB`. A naive local run creates a *real* prod login
  whose `User` doc lands in `mflow_dev` — a person who can sign in and whom the app cannot
  identify. The script resolves and prints the target db, and requires `--apply` to write.
- **`enrolledWorkers()` reads `WorkerWage`, not `User`.** A worker with no wage row can punch, but
  is invisible to the confirm queue, the month grid and the payout — their punches accumulate
  unread. Creating the login and the wage row is therefore one operation, not two.

`joinedOn` is deliberately the month's *first* day. `computeMonth` tests `joinedOn > first`, so
1 August reads as a full month (no pro-rating) and no pre-August date can be scored as an absence.
They all started earlier; accounting starts in August.

---

## 1. Overtime triggers on the worker's own hours

### The defect

`otMinutes = workedMinutes − scheduledMinutes(org)` — `services/attendance.ts`. `scheduledMinutes`
is the **org-wide** window `settings.attendance.shiftStart/EndMinutes`, in prod 09:00–18:00 = 9h
for everybody. `WorkerWage.dailyHours` never enters that calculation; it is only the divisor that
*prices* an overtime hour (`monthlyWage / absenceDivisor / dailyHours × otMultiplier`).

So the trigger is org-wide and the rate is per-worker. A 12-hour worker books **3 hours of
"overtime" every single day** — ~90 h/month of approvals for hours that are simply their shift.

### The rule (Shobhit, 2026-08-11)

> The monthly wage covers the worker's stipulated hours. Overtime starts after those.

So the baseline must come from the worker, not the org.

```
baseline = wage.dailyHoursExplicit ? wage.dailyHours × 60 : scheduledMinutes(org)
otMinutes = (workedMinutes − baseline) > otThresholdMinutes ? (workedMinutes − baseline) : 0
```

### Why `dailyHoursExplicit` rather than `dailyHours ?? 8`

5 of the 27 prod wage rows have **no** `dailyHours` at all (pre-migration rows). `dailyHours ?? 8`
would move those 5 from a 9h trigger to an 8h one — silently granting an hour of daily overtime
to people nobody made a decision about. Falling back to the org window instead means *nothing
changes* for a row whose hours were never set, which is the only safe default. `wages.ts` therefore
reports whether the value was explicitly stored, rather than normalising it away.

The normalising `Number(r.dailyHours) || 8` in `effectiveRows` stays — it is correct for *pricing*
an OT hour, where a missing value must still yield a number. Only the *trigger* needs to know the
difference between "8" and "never set".

### Blast radius

Measured against prod on 2026-08-11 before building:

| `dailyHours` | Rows | Trigger before | Trigger after |
|---|---|---|---|
| 8 | 17 | 9h (org) | 8h |
| 12 | 1 | 9h (org) | 12h — the fix |
| unset | 5 | 9h (org) | 9h (org) — unchanged |
| 12 / 9 / 8 | 4 new | — | own hours |

The 17 at `8` gain an hour of daily OT. That is a real pay change, and it is **accepted
deliberately**: Shobhit is correcting the hours values after deployment, at which point the
trigger lands on the right numbers. Recorded here because it is live behaviour, not a no-op.

Nothing is back-filled. `recomputeDay` runs on punch events, so existing `AttendanceDay` rows keep
their `otMinutes` until a punch touches them. Deliberate: rewriting historical overtime is a
payroll decision, not a migration. It is also nearly moot — of 181 August day-rows only 3 carry
any worked time, and those read 16 h / 22.5 h / 28.5 h, i.e. punch-ins never punched out.

**Timing.** No `PayrollMonth` has ever been closed, so no frozen payout can shift under this.

---

## 2. Punch-in nudge

A dismissible banner, floor roles only (`miller`, `siever`, `packer`, `housekeeping`), shown when
the worker has not punched in today. Never blocks: it is a strip above the page content with a
**Punch In** button that punches inline, plus a link to the full screen.

- **Shown when** attendance is enabled for the org AND `state === 'out'` AND no punch today.
- **Dismissal is per page-load** — component state, nothing persisted. Waving it away clears it for
  the session; a genuine reload brings it back. Persisting the dismissal would mean a worker who
  taps ✕ at 9am never sees it again that day, which defeats the point.
- **Punching from the banner is a real punch** — same `getPositionSafe` leash and same refusal
  handling as `PunchPage`, because a refused punch (outside the fence) must explain itself here
  too rather than failing silently in a banner.
- Managers never see it. They are on the wage register for other reasons and a manager being
  nagged to punch trains everyone to ignore the banner.

`GET /attendance/me/today` gains `enabled` so the banner can stay away entirely in an org that
hasn't switched attendance on — `fence.configured` is about the geofence and is not the same question.

## 3. HR-Ops section

One home for attendance, replacing the split between My Warehouse and Money. Role-adaptive, so a
packer sees two entries and a plant manager sees nine. Sits directly after My Warehouse.

| Entry | Roles |
|---|---|
| Punch In/Out | all |
| My Wage | floor roles |
| Attendance to Confirm | `attendance_manager` |
| Attendance Review | `attendance_manager` |
| Attendance Month | `attendance_manager` |
| Overtime | `attendance_manager` |
| Payout | `plant_manager`, `accountant` |
| Worker Advances | `plant_manager`, `accountant` |
| Worker Wages | `plant_manager`, `accountant` |

Entries **move**; they are not duplicated. A nav entry in two sections is a nav entry whose home
nobody can remember. Gating is unchanged — this is a reorganisation, not a permissions change.
Worker Wages moves out of Money because, as Shobhit put it, for management it is where wages get
fixed or adjusted — an HR action that happens to carry a number.

## 4. My Wage

Floor roles only, self-only — there is no way to ask this endpoint about another person; it reads
`res.locals.uid` and nothing else.

**History** — the last 3 *closed* months, from `PayrollMonth.lines` filtered to the caller. Frozen
figures, exactly what was paid, including the policy each was computed under.

**This month** — projected, on the stated assumption: attendance to date is actual, and every
remaining day is assumed worked.

For a full-month worker `computeMonth` already yields this: `earned` is the whole monthly wage and
only *recorded* unauthorised days deduct. The projection is therefore mostly free. The exception is
`partialMonth` (a mid-month joiner or leaver), where `earned = dailyRate × payableDays-to-date` and
would under-project badly. There, payable days are extended to month-end across the org calendar
(`weeklyOffDays` + `holidays`) and capped at the full monthly wage.

It reuses `computeMonth` rather than re-deriving. Two numbers for the same month, one on the
worker's screen and one on the payout sheet, is the single worst outcome available here — so they
come from the same function even though the worker only needs one line of it.

**Overtime** is split, because the two halves mean different things:

- *Approved* OT is inside the headline take-home. It has been signed off and will be paid.
- *Pending* OT is a separate callout — "₹Y more once approved". Outside the headline, so the big
  number never falls after a worker has read it.

**Advances.** The headline is take-home net of everything, including advance recovery, as decided.
The honest caveat: the recovery amount is typed in by management at close against an outstanding
balance — it is not a rule, so there is nothing to project. The page therefore assumes **full**
recovery of the outstanding balance and says so on the line, rather than showing a number whose
derivation is invisible. If recovery is usually partial, this under-projects, and the fix is to
show a range — noted, not built.

**Materialization.** The route calls `materializeMonth` before computing, matching the payout and
queue routes: `AttendanceDay` rows only exist where they've been created, so a month nobody opened
would otherwise project against holes. Idempotent, so a worker opening their own page is safe.

---

## Not built

- **Per-worker shift *window*.** Only the shift *length* is per-worker. `late_in` still fires off
  the org-wide `shiftStartMinutes`, so a worker on a genuinely different start time is still
  flagged late. Correct fix is a per-worker window; not needed until someone works nights.
- **Back-fill of historical `otMinutes`** — see §1.
- **Advance recovery range** on My Wage — see §4.
- `otMultiplier` stays **1** in prod (not the 1.5 recorded on 2026-08-06). Confirmed, left alone.
- **Weekly off-days config** was in scope and turned out to **already exist**: Setup → Admin
  (`SystemAdminPage.tsx` → `PATCH /api/admin/scheduling-config`, plant_manager-gated). Prod has
  `weeklyOffDays: []`, so every calendar day currently materialises as a working day needing a
  disposition. Configuring it is an ops action, not a code change.
