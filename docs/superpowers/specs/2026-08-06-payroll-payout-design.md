# Payroll — Attendance → Payable Wage (Phase 2)

**Date:** 2026-08-06
**Branch/worktree:** `feat/hr-management` → `~/code/mflow-hr-management`
**Status:** Steps 1–5 built and tested (48 tests). The MIS integration is built. Step 6 (posting a
payable to the books) is NOT built and is the only thing outstanding. See *As built* at the end for
every decision taken during the build.
**Predecessor:** `2026-08-05-geo-attendance-design.md` (Phase 1, shipped to prod 2026-08-05)

## Problem

Phase 1 captures attendance truth — geofenced punches, derived days, an irregularity
queue. Nothing turns it into money. The pay rules exist as org config
(`settings.attendance`) and **no code reads them**.

Phase 2 closes the loop: worker wage is the base, attendance is the input, and every day a
worker didn't punch is dispositioned by a supervisor **the next day** — not discovered at
month end.

## The load-bearing gap in Phase 1

**`AttendanceDay` rows only exist where punches exist.** `status: 'absent'` today is set
only when a reviewer explicitly resolves an *irregular* day as absent
(`services/attendance.ts:231`). A worker who simply didn't show up produces **no row at
all** — there is nothing to queue, nothing to deduct against.

So payroll needs days **materialized from the calendar**, not derived from punches:
every date × every payable worker, weekly-offs and holidays pre-marked non-payable,
punches filling in the days that have them, and every remaining blank surfacing as an
unresolved cell.

## Decisions

Agreed with Shobhit on 2026-08-06:

1. **Prorata basis is a fixed divisor of 26**, from
   `settings.attendance.absenceDivisor`. One unauthorised day costs `monthlyWage / 26`
   regardless of month length. Predictable, standard Indian mill practice, tunable from
   Setup without a deploy. Explicitly **not** actual-working-days, which makes an
   identical absence cost different amounts in February and March.
2. **Authorised leave never deducts. Unauthorised leave always deducts.** That is the
   entire pay consequence of the disposition.
3. **The unauthorised reason is a record, not a rate.** `unwell`, `family_emergency`,
   `personal_leave`, `no_intimation` all deduct identically. The reason exists so patterns
   are visible and so a later policy — paid sick days — has history to build on. **No
   reason ever changes the math.**
   > This means an unwell worker loses a day's pay. Deliberate: the taxonomy means "was
   > this cleared in advance", not "was there a good cause". If the mill later wants
   > illness treated differently, the lever is retro-approval (converting the day to
   > `approved_leave` with an audit trail), not a second divisor.
4. **Resolution is daily, not monthly.** A worker with no punch-in on a day appears in the
   supervisor's queue the **next day**. Month close is then a formality over an
   already-clean register — not a month-end reconstruction of who was where three weeks
   ago. This is the single biggest correctness win in the design: a supervisor asked
   "where was Ramesh yesterday" gives a reliable answer; asked on the 30th about the 3rd,
   they guess.
5. **Three roles, split on whether a screen shows money.** REVISED 2026-08-06 — the
   original wording gave the ops manager month close; Shobhit's call is that ops approves
   *hours*, and everything with a rupee on it stays with the plant manager.
   - `supervisor` — clears the daily queue, approves/rejects overtime. Knows who was on the
     floor.
   - `ops_manager` — the month grid: reviewing and correcting days and hours. **Carries no ₹.**
   - `plant_manager` + `accountant` — payout sheet, month close, advances. This is the org's
     standard money surface (`hasMoneyAccess`), used deliberately rather than a payroll-specific
     list: payroll is ₹ like every other money screen, and diverging is how one surface quietly
     ends up with its own rules. Closing *is* producing the payout, so it sits here.
   - **Reopen is `plant_manager` alone** — it deletes a closed month and reverses its advance
     recoveries. Reading and producing a payout is bookkeeping; destroying one that has been paid
     against is not.

   No `hr` role is added, consistent with Phase 1.
6. **Overtime ships in the same cut** as deductions. `otMinutes` is already computed and
   stored per day; without it, a parallel manual OT reconciliation runs alongside every
   close and the payout sheet isn't the payout.
7. **Unapproved OT blocks close, with a nudge first.** Before payout the supervisor gets a
   final reminder listing every undecided OT day. Close refuses while any remain — OT must
   never be silently forfeited or silently paid.
8. **Pay cycle is the calendar month.** Exception: a mid-month joiner earns
   `(monthlyWage / 26) × payable days worked from their join date`. The same divisor
   governs joining and absence, so one rate explains the whole payslip, and no pre-joining
   day is ever an absence.
9. **MIS shows the actual payable once the month is closed**, and the wage-register estimate
   until then (Shobhit, 2026-08-06). See *Posting* — this is built, and it rules out payroll
   ever writing the wage bill as an `Expense`.
10. **`WorkerWage` is fixed, not retired.** Keyed on `userId` instead of free-text
    `workerName`, and gains a `dailyHours` field because shift hours vary per worker.
    Its `effectiveMonth` per-month-snapshot shape is right for payroll; `User.wageRate`
    has no history and can't survive a mid-month raise or a back-dated correction. This
    reverses the Phase 1 spec's "do not extend `WorkerWage`" note — that note assumed
    wages would move onto `User`, and effective-dating is the reason they shouldn't.
11. **Advances are tracked with manual monthly recovery.** Cash advanced to a worker is
    recorded with an outstanding balance; at each close the plant manager or accountant enters how much to
    recover, drawn down against that balance. Not auto-installments — the mill wants the
    call each month.

## Data model

### `AttendanceDay` — new pay disposition (extends the shipped model)

The derived `status` describes what the punches say. It is **not** what payroll reads — a
recompute overwrites it, and most payable-day questions have no punches behind them at
all. Payroll reads a separate, human-owned field that survives recompute, exactly as
`resolution`/`history` already do:

| Field | Notes |
|---|---|
| `disposition` | `present` \| `weekly_off` \| `holiday` \| `approved_leave` \| `unauthorised_leave` \| *unset* |
| `unauthorisedReason` | `unwell` \| `family_emergency` \| `personal_leave` \| `no_intimation` — required iff `disposition: 'unauthorised_leave'` |
| `dispositionNote` | free text |
| `dispositionBy` / `dispositionByName` / `dispositionAt` | who decided |

Every change appends to the existing `history[]` (new events: `dispositioned`,
`disposition_changed`). **A recompute must never touch these fields** — the same rule that
already protects `resolution`.

Auto-set at materialization where the answer is not a judgement call:
- punches prove presence → `present`
- date in `settings.weeklyOffDays` → `weekly_off`
- date in `settings.holidays` → `holiday`
- everything else → **unset**, which is what puts it in the supervisor's queue.

### `WorkerWage` — user-linked, with daily hours (migration)

- `workerName: String` → `userId: String` (+ `userName` snapshot, as everywhere else here)
- **new** `dailyHours: Number` — the worker's standard shift length, because shift hours
  vary per person. This is the OT rate's denominator; without it the rate is a guess.
- keep `monthlyWage`, `effectiveMonth`, `active`

> **Latent bug to fix while in here:** `sumWagePool()` matches `effectiveMonth === month`
> exactly (`routes/workerWages.ts:9`). A wage row created for 2026-06 contributes **zero**
> to July's MIS labour pool. Either rows must be created every single month, or the lookup
> becomes "latest row at or before `month`". The second is correct — pick it deliberately,
> because it changes historical MIS numbers.

Migration maps existing free-text names onto users, leaves `sumWagePool` working
throughout, and **reports** names that don't match a user for hand-resolution — never
silently drops them.

### `User` — employment dates (new)

`joinedOn: Date` and `leftOn: Date` (nullable). Needed for Decision 8, and by symmetry: a
resigned worker without an end date generates absence rows into the supervisor's queue
forever. Materialization must skip dates outside `[joinedOn, leftOn]`.

### `WorkerAdvance` (new)

| Field | Notes |
|---|---|
| `orgId` / `userId` / `userName` | |
| `amount` | ₹ advanced |
| `paidOn` / `paidVia` | `cash \| bank \| upi \| card \| other` |
| `outstanding` | server-maintained; `amount` − Σ recoveries |
| `status` | `outstanding` \| `cleared` \| `written_off` |
| `recoveries[]` | `{ month, amount, payrollMonthId, by, byName, at }` — append-only |
| `note` / `createdBy` / `isTest: false` | |

Recovery is entered per worker at close, validated against `outstanding` **and** against
net pay — a recovery must never take `netPayable` below zero. Reopening a month must
reverse its recovery rows, or the balance drifts.

### `PayrollMonth` (new)

One doc per org per `YYYY-MM`. This is the freeze.

| Field | Notes |
|---|---|
| `orgId` / `month` | unique together |
| `status` | `open` \| `closed` |
| `lines[]` | per worker: `userId`, `userName`, frozen `monthlyWage`, frozen `dailyHours`, `payableDays`, `unauthorisedDays`, `approvedOtMinutes`, `earned`, `deduction`, `otPay`, `advanceRecovered`, `netPayable` |
| `policySnapshot` | `absenceDivisor`, `otMultiplier`, `otThresholdMinutes` as at close |
| `totals` | Σ earned, Σ deduction, Σ otPay, Σ advanceRecovered, Σ netPayable |
| `closedBy` / `closedAt` / `history[]` | audit |
| `postedEntryIds[]` | what the close wrote to the books |
| `isTest` | **default `false`** — not job-tied, stays out of purge scope, like attendance |

**Why freeze:** the divisor is tunable from Setup and punches can be corrected months
later. Without a snapshot, changing `absenceDivisor` in October silently rewrites what was
paid in August. A closed month must be immutable and must show the policy it was computed
under. Reopening is a deliberate, audited, `plant_manager`-only action that reverses its
postings and advance recoveries — not a status flip.

## Payout math

Per worker, per month:

```
payableDays       = dates in [joinedOn, leftOn] ∩ month, minus weekly_off and holiday
earned            = full month     → monthlyWage
                    partial month  → (monthlyWage / absenceDivisor) × payableDays
unauthorisedDays  = count(unauthorised_leave)                    # whole days only
deduction         = unauthorisedDays × monthlyWage / absenceDivisor
otHourlyRate      = monthlyWage / absenceDivisor / dailyHours
otPay             = (approvedOtMinutes / 60) × otHourlyRate × otMultiplier
netPayable        = earned − deduction + otPay − advanceRecovered
```

`approved_leave` appears in no term — that is what "not liable for deduction" means.

**`dailyHours` comes from the worker's `WorkerWage` row**, not from
`settings.attendance.shiftStartMinutes`/`shiftEndMinutes`. The org shift window still
drives *when* OT starts accruing; the per-worker hours divide the daily rate into an
hourly one. Confirmed 2026-08-06 — an org-wide constant would misprice anyone off the
standard shift.

## Flow

### Daily — the supervisor's queue (the primary surface)

Materialization walks every date from the last materialized day up to **yesterday**, for
every active worker, creating `AttendanceDay` rows with auto-dispositions where the
calendar or the punches decide it, and `unset` where they don't. Unset rows are the queue.

**Run it lazily on read, idempotently** — the `ensureMonthlyDrafts()` pattern in
`services/recurringExpenses.ts`, upserting with `$setOnInsert` so repeat reads never
duplicate. **Do not rely on the `setInterval` daily sweep for correctness:** Cloud Run
recycles instances, and one missed tick would skip a day's absences permanently with
nothing to notice it. The existing sweep (`backend/src/index.ts:16`) is the right place
for the *nudge* email only — delivery, not truth. Same split serves the pre-payout OT
reminder.

The supervisor sees yesterday's unresolved workers, taps each: present / approved leave /
unauthorised leave + reason. Should be a minute's work per day.

### Monthly — ops reviews hours, the money roles pay

**Month grid** (`ops_manager`) — workers × days, colour-coded, for review and correction of
what the supervisor already dispositioned. No ₹ anywhere on it. With the daily queue working
it should open nearly clean; a wall of unresolved cells means the daily loop isn't being run.

**Close** — refuses while any disposition is unset, any OT is undecided, or any Phase 1
irregularity is still `reviewState: 'open'`. On success: computes lines, applies advance
recoveries, freezes policy, writes postings, locks.

**Payout sheet** (`plant_manager` / `accountant`) — per worker: base, days worked, unauthorised days and
reasons, deduction, approved OT, advance recovered, net payable. Printable/exportable.

## Overtime approval

Clone `ReimbursementClaim`'s pattern (one evolving record, status enum, append-only
`history[]`, `decidedBy`/`decidedAt`) rather than inventing a second approval shape. OT
above `otThresholdMinutes` surfaces for approval; only **approved** OT reaches `otPay`.

## Posting to the books

Follow the reimbursement path: post an open `payable` `AccountEntry` per worker (party =
the employee) so it lands in Cash Flow and can be settled.
`AccountEntry.source.kind` is a required enum
(`challan | material_po | repair | reimbursement | expense | grn_credit`) — it needs a new
`payroll` member.

> **Double-count hazard #1 — MIS. RESOLVED 2026-08-06 and built.** MIS reads the closed
> `PayrollMonth` where one exists and falls back to `sumWagePool` where it doesn't
> (`services/payroll.ts` → `labourCostForMonth`, consumed at `services/mis.ts`). So the MIS
> labour line is the **actual payable** once the month is closed, and the wage-register
> **estimate** until then — the report carries `labourSource: 'actual' | 'estimate'` so a
> reader can tell which, and the UI says so explicitly.
>
> The consequence for step 6: **payroll must never post the wage bill as an `Expense`.** MIS
> already reads payroll directly; an Expense posting would reintroduce exactly the double
> count this resolves. If payroll posts to the books at all, it posts a per-worker *payable*
> (`AccountEntry`) for settlement and Cash Flow only.
>
> Note the labour cost is `earned − deduction + otPay` — **not** `netPayable`. Advance
> recovery is excluded, per hazard #2.

> **Double-count hazard #2 — advances.** An advance is **not an expense**. The wage is the
> cost; the advance is cash paid early against it. Expensing both doubles labour cost a
> second way. Model the advance as a receivable from the employee that nets against the
> payroll payable at close. Labour cost stays `earned − deduction + otPay`; only the cash
> settlement changes.

## Known risks

- **Retro-corrected punches after close.** A punch corrected in September for an August
  day must not move August's money. The freeze handles the math; *reporting* that a closed
  month has drifted from its punches is unhandled and needs at least a visible flag.
- **A wrong payout month now corrupts financials**, not just a sheet — the cost of
  Decision 9. Argues for shipping the grid, close and sheet first, and enabling posting
  only after one month has been eyeballed.
- **The daily queue depends on supervisors actually running it.** If it's ignored for
  three weeks, month close degrades into exactly the guesswork Decision 4 exists to
  prevent. The queue needs a visible age/backlog count, and the nudge email matters more
  than it looks.
- **Workers with no MFlow login** cannot be paid (`User` requires `firebaseUid`).
  Accounts are being created for all workers in a separate track — **not a blocker for
  this build**, but materialization will be incomplete until that lands.

## Phasing

1. `WorkerWage` user-linking + `dailyHours` + the `sumWagePool` lookup fix, and
   `User.joinedOn`/`leftOn`. Nothing works until wages resolve to users.
2. Day materialization + `disposition` field + the **daily supervisor queue**. Ships
   standalone and is immediately useful — a truthful attendance register with no money
   attached.
3. Month grid (ops review) + OT approval queue + the nudge/reminder emails.
4. Compute + `PayrollMonth` freeze + payout sheet.
5. `WorkerAdvance` + recovery at close.
6. Posting to `Expense`/`AccountEntry`, after both double-count decisions and one month of
   eyeballed output.

## Open — decide before or during the build

- The MIS double-count resolution. **Blocking for step 6.**
- Whether PF / ESI land in `netPayable` or stay outside MFlow. Design assumes **outside**.

---

## As built (2026-08-06)

What shipped on this branch, and the calls made while building it. Anything marked **⚠** is a
judgement made in the absence of a decision and worth confirming.

### Files

| Area | Path |
|---|---|
| Wage resolution (effective dating) | `backend/src/services/wages.ts` |
| Day materialization | `backend/src/services/attendanceCalendar.ts` |
| Payroll math, blockers, advances | `backend/src/services/payroll.ts` |
| Nudge emails (delivery only) | `backend/src/services/payrollNudge.ts` |
| Payroll routes | `backend/src/routes/payroll.ts` |
| Daily queue + disposition routes | `backend/src/routes/attendance.ts` |
| Models | `WorkerWage`, `AttendanceDay`, `PayrollMonth`, `WorkerAdvance`, `User` |
| Migration | `backend/src/migrate-worker-wages-to-users.ts` |
| UI | `frontend/src/attendance/AttendanceQueuePage.tsx`, `frontend/src/payroll/*` |
| Tests | `test-worker-wages.ts` (14), `test-attendance-calendar.ts` (11), `test-payroll.ts` (19) |

### Decisions taken during the build

1. **Payroll routes split on money, not on seniority** (`routes/payroll.ts`): `canHours`
   (`ops_manager` + `plant_manager`) guards the month grid and bulk disposition; `canMoney`
   (`hasMoneyAccess` — `plant_manager` + `accountant`) guards the payout sheet, close and advances;
   `canReopen` (`plant_manager`) guards reopen alone. A test asserts the grid response contains no
   wage field and no wage amount, so a future addition to it can't quietly leak pay to whoever can
   review attendance.
2. **Enrolment in payroll is "has a `WorkerWage` row"**, not "is an active user". The wage row is the
   explicit, plant-manager-controlled marker that someone is paid through payroll. Without this
   filter every salaried manager who never punches would generate an unresolved day, every day. The
   Worker Wages page surfaces who has no wage on file so nobody is silently omitted.
3. **No half-day at all** (dropped 2026-08-06 at Shobhit's call). A day is worked or it isn't; part
   of a day off is recorded as approved leave. Deductions are whole days only. `status: 'half_day'`
   still exists on Phase 1's *derived* enum and remains unused — it is not a pay classification.
4. **Bulk apply only fills cells that are still undecided.** A bulk action that overwrote a
   supervisor's existing decision would be invisible at grid scale and unrecoverable. Re-deciding a
   day stays a per-cell action.
5. **Workers not employed during a month are excluded entirely** (`employedInRange`), rather than
   appearing as ₹0 lines. Someone who left in March is not owed nothing in June — they are not on
   that payroll at all.
6. **Advance recovery is FIFO** across a worker's outstanding advances, so "outstanding" always
   refers to the most recent money lent rather than an arbitrary slice of several.
7. **Reopen deletes the `PayrollMonth`** rather than flipping a status, and reverses every advance
   recovery it applied. It refuses outright if `postedEntryIds` is non-empty — a guard for when
   step 6 lands, so a reopen can never orphan ledger entries.
8. **`User.joinedOn` falls back to the account's `createdAt`** when unset. The alternative — treating
   an undated worker as employed forever — would manufacture absences stretching back before the
   mill used MFlow.
9. **Materialization is lazy-on-read; the `setInterval` sweep only sends nudges.** Correctness never
   depends on a tick firing.

### MIS integration (built 2026-08-06)

Shobhit's call: *"I would like the MIS created at the end of the month to reflect the actual payable
amount. However, till the month is closed, you can use the salary number as the payable number."*

`labourCostForMonth(orgId, month)` returns `{ amount, source }` — the frozen `PayrollMonth` total
where the month is closed, `sumWagePool` where it isn't. `computeMisReport` consumes it and stamps
`labourSource` on the report; `MisPage` renders a line saying which one the reader is looking at.

The amount is `earned − deduction + otPay`, deliberately **not** `netPayable`: recovering an advance
is a cash settlement, not a reduction in what the labour cost, so netting it out would understate the
wage bill by exactly the amount recovered. Covered by four tests in `test-payroll.ts`.

### Not built

- **Posting to the books** (step 6). With MIS now reading payroll directly, an `Expense` posting is
  ruled out — it would reintroduce the double count. What remains open is the much smaller question
  of whether payroll should post a per-worker **payable** (`AccountEntry`) so wages appear in Cash
  Flow and can be settled there. That needs a `payroll` member on `AccountEntry.source.kind`;
  `PayrollMonth.postedEntryIds` and the reopen guard are already in place for it.

### Behaviour change on deploy — VERIFIED against prod data 2026-08-06

`sumWagePool` now resolves "the latest wage row at or before the month" instead of requiring an exact
`effectiveMonth` match. A read-only audit of the prod `mflow` db settles what this actually moves.

All 21 `WorkerWage` rows for `millstory-bangalore` carry `effectiveMonth: '2026-07'` and are active,
totalling **₹5,16,616**. So:

| Month | Old (exact match) | New (latest at-or-before) | |
|---|---|---|---|
| 2026-05 | ₹0 | ₹0 | unchanged — no wage rows existed yet |
| 2026-06 | ₹0 | ₹0 | unchanged — same |
| **2026-07** | ₹5,16,616 | ₹5,16,616 | **unchanged** — July has its own rows |
| **2026-08** | ₹0 | ₹5,16,616 | **changes, and this is the fix** |

**July is untouched**, which is the requirement (Shobhit, 2026-08-06: leave July as-is, not every
worker's attendance is in the system for it). July will never be closed, so attendance never enters
its number either — an open month always reads the wage register.

The only month that moves is **August, from ₹0 to the full wage bill** — which is exactly the
intended behaviour: an ongoing month shows the wage sum regardless of attendance. Without this fix
August would have reported ₹0 labour and understated cost by ₹5.17 lakh.

August switches to the attendance-derived actual only when its payroll is closed. Nothing else in the
report moves.

### Cost vs payability — why the pool and the payroll map differ

`sumWagePool` (the MIS labour pool) counts **every** active wage row, including ones not yet keyed to
a user. `wageForMonth` (the payroll map) counts only rows with a `userId`.

That asymmetry is deliberate. A worker whose MFlow account hasn't been created yet still costs the
mill their wage every month, so excluding them from the labour pool would understate cost — and worse,
would make the MIS labour line silently depend on how far account creation happens to have got.
Payroll is the opposite: it pays a *person*, and a row with no account has nobody to pay.

Caught during the 2026-08-06 migration, when 5 of 21 rows had no matching account. Without the split,
August's MIS labour would have read ₹4,17,416 instead of ₹5,16,616 — ₹99,200 of real cost vanishing
because five logins didn't exist yet.

### Migration: the name alias map

Wage rows were typed by hand; MFlow accounts were created separately; the same person is spelled
differently in each. `migrate-worker-wages-to-users.ts` carries an explicit `NAME_ALIASES` map —
confirmed by Shobhit on 2026-08-06, never inferred, because a wrong match pays one person another's
salary permanently and invisibly. It lives in the repo rather than being applied as untracked prod
edits, so the mapping is reviewable and the migration stays re-runnable.

The migration **keeps** `workerName` rather than unsetting it: it is the only record of what the row
originally said, it lets the pre-deploy Worker Wages page keep rendering names during the window
between migration and deploy, and it makes the whole migration reversible (`$unset userId` to undo).

**Applied to prod 2026-08-06:** 16 of 21 rows rekeyed (7 via alias). The remaining 5 — Bharath, Imran,
Jamal, Akash, Sunny — have no MFlow account yet; accounts are being created separately, and re-running
the migration picks them up. They count toward the MIS labour pool today but cannot be paid until
their logins exist.

### Run the migration before anything else

```
MONGODB_DB=mflow npx ts-node src/migrate-worker-wages-to-users.ts millstory-bangalore          # dry run
MONGODB_DB=mflow npx ts-node src/migrate-worker-wages-to-users.ts millstory-bangalore --apply
```

It exits non-zero while any row is unresolved. An unresolved row is a worker who will be missing
from every payout until it is fixed by hand.
