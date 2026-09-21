# Leave: switching it on, employee applications, and splitting the month by wage type

**Status:** BUILT — worktree `~/code/mflow-leave-fix`, branch `feat/leave-fix`. Not deployed.
**Raised by:** Shobhit, 2026-09-21 — "the leaves they take are not deducted from their leave
balances, also month starting accrual also doesn't happen … in the attendance month and payout
section there should be a split tab for daily and monthly employees. reading both together doesn't
make sense and throws us off instead."
**Decisions by:** Shobhit, 2026-09-21 (recorded inline below).

Builds on `2026-08-27-monthly-leave-wfh-holiday-calendar-design.md`, which designed the ledger,
the accrual and the debit. All three were built and tested. None of them ever ran.

## 1. The bug: a feature with no switch

`settings.leave` was **never set on any org**. Checked in `mflow_dev` on 2026-09-21:

    millstory-bangalore   settings.leave = undefined
    LeaveLedger rows: 0   approved_leave days: 2   with a leaveType: 0

Everything in the leave feature is gated on one field, `settings.leave.accrualFrom`:

- `accrueThrough()` returns `blocked: 'no_accrual_from'` and credits nothing
  (`services/leave.ts`). → **no monthly accrual.**
- `leaveTrackingEnabled()` is false, so the disposition picker never asks which balance, the day is
  saved with `leaveType: null`, and `debitLeaveDay` is never called
  (`routes/attendance.ts /disposition`). → **leave taken deducts nothing.**

And **nothing in the app could write that field.** There was no route, no admin control, no
seeding script — only the Leave page's own warning banner telling the reader to "set
`leave.accrualFrom`", naming a database path with no way to reach it. Both reported symptoms are
one missing write.

This is the failure mode worth naming, because it will recur: a feature can be fully built, fully
tested, merged and live, and still be *off*, with every screen looking like it works. The two
places it should have been caught both fired and were both too quiet — `openItems`
`leaveAccrualUnconfigured` only warns when rates are set (they weren't), and the Leave page banner
described a fix nobody could perform.

### The fix

`PATCH /api/hr/leave/policy` (HR_WAGES_ROLES), and a policy panel on the Leave page carrying a
per-month rate for every leave type plus the accrual start month. Two guards:

- **Rates are halves-only, 0–31.** Pro-rata accrual already produces halves; thirds are noise.
- **Moving the start month backwards needs confirming.** Accrual walks every completed month from
  the floor in one read, so a floor set nine months back hands the whole roster nine months of
  leave on the next page load. The route answers `409 confirm_backfill` with the month count; the
  panel states it and the caller re-sends with `confirm: true`. Not refused — adopting the feature
  mid-year is legitimate — just never accidental.

The save credits immediately rather than waiting for the next page load. The whole reason this
went unnoticed for six weeks is that its effects were invisible.

## 2. Accrual timing: arrears, unchanged

> Q: should a month's leave be credited on the 1st (in advance) or once the month ends?
> **A (Shobhit, 2026-09-21): in arrears, once the month ends.**

So September's days land on 1 October, which is what `accrueThrough` already does. No code change.
The accepted consequence: somebody taking leave in their first month shows a negative balance until
month end. That is allowed by design — a balance may go negative, because leave is granted on the
approver's judgement, not on what the ledger says.

## 3. Leave already taken: August frozen, September tagged

> **A (Shobhit, 2026-09-21): "august leaves to stay untouched, september leaves is something that
> the hr tags."**

Days dispositioned `approved_leave` before tracking was on carry no `leaveType` and debited
nothing. `GET /api/hr/leave` now returns `untypedDays` — those days **from the accrual start month
onward only**, so switching on in September never reaches back into August's settled record. The
Leave page lists them with a leave-type picker per day.

Tagging goes through the ordinary `POST /attendance/day/:id/disposition` route, which already
debits. One writer of a leave debit, so this stays a to-do list rather than a second source.

## 4. New: employees apply for their own leave

> **A (Shobhit, 2026-09-21): "going forward employees should get the option of choosing which leave
> they are applying for which goes as a request to plant manager."**

Before this, leave was only ever recorded *backwards* — a supervisor dispositioning a day somebody
had already missed. Right shape for an absence discovered after the fact, wrong one for a day being
planned, and it left the worker with no say in which balance their day came from.

Modelled directly on `wfhRequest`, which already solves this shape: a request is not a decision, so
a pending one writes **no disposition**, the day stays in the confirm queue, and it blocks month
close (`openItems.pendingLeave`) so it can never be silently forfeited or silently paid.

Two differences from WFH, both deliberate:

1. **The worker picks the leave type.** That is the whole ask. Approval debits exactly that
   balance; an approver who disagrees rejects.
2. **`groupId` ties one application together.** Leave is asked for in stretches, and granting two
   days of a three-day trip gives somebody a plan they cannot use. One row per day is still what is
   stored — a debit is per day, and `LeaveLedger.dayId` is the idempotency key — but the group is
   what gets decided.

| Route | Who |
|---|---|
| `POST /api/attendance/leave-request` `{from, to?, leaveType, reason?}` | the worker, for themselves only (no `userId` in the body) |
| `GET /api/attendance/leave-request/mine` | the worker |
| `GET /api/attendance/leave-request` | every attendance role — with `canApprove` |
| `POST /api/attendance/leave-request/:groupId/decide` | `LEAVE_APPROVAL_ROLES` |
| `POST /api/attendance/leave-request/:groupId/withdraw` | the worker, pending only |

**Approver = `LEAVE_APPROVAL_ROLES` = `['plant_manager', 'hr']`.** Shobhit said plant manager; `hr`
is included as standing cover, because a queue exactly one person can clear stalls the moment that
person takes leave themselves. **Seeing** the queue is wider (every attendance role) — a supervisor
has to know who is off next week to plan the floor, and visibility is not authority. Same
mark-vs-approve split overtime already draws.

Refusals, each a real rule: monthly employees only (a daily wager's leave draws on nothing); leave
tracking must be on; no punches on the day; not already humanly decided; no month that has closed;
not before the 1st of the current month (an older day is an absence, and belongs to whoever confirms
attendance); at most 180 days ahead and 31 days per application. A **weekly off or holiday inside
the range is silently skipped**, not refused, and reported back as `skipped` — asking for Monday to
Wednesday over a Sunday means the three working days, and charging balance for a day already off
would be taking money for nothing.

**All-or-nothing:** if any working day of the range is unavailable, nothing is written.

Email goes to the approvers on submit and to the worker on the decision
(`services/leaveRequestNotify.ts`, best-effort like every other notify). One mail per application,
not per day. This leg matters more than it does for overtime: a leave application is about a day
that has not happened yet, and if nobody decides before it arrives, the worker either stays away on
an absence nobody granted or comes in on leave they thought they had.

## 5. Monthly / Daily tabs on the month grid and the payout

> **A (Shobhit, 2026-09-21): "reading both together doesn't make sense and throws us off instead."**

The two pay models share these two screens and almost nothing else: a monthly employee is priced off
a fixed divisor and absorbs holidays; a daily wager is priced off their own working days, observes
no holidays, gets no grace allowance, and their Days and Day-rate columns mean different things from
the ones directly above them.

`WageTypeTabs` (shared by both pages) filters the view, and **renders only when both groups are
actually on the roster** — a single-model mill gets no tabs rather than one tab that does nothing.
Each tab carries its group's head-count and its outstanding-work count, so the tab you are *not* on
still advertises what it is waiting for.

What a tab is NOT allowed to scope:

- **The close, and the blockers that gate it.** One act for the mill, counted across both groups
  however the sheet is being read. The close button says so when the split is showing, and names
  the whole-month net beside it.
- Conversely, what a tab MUST scope, and this is a **bug fix, not cosmetics**: a whole-column bulk
  disposition on the month grid used to hit every worker on the roster. Marking a holiday while
  reading the monthly tab would silently reach the daily wagers behind it — who observe no holidays
  at all, and for whom `holiday` is a zero-pay day. It now passes the visible `userIds`.

Payout tiles are summed from the **visible** lines rather than read off `payout.totals`; a tile
still totalling both groups while the table shows one is exactly the confusion the split exists to
end. CSV exports the visible group and says so in the filename.

## 5a. Sick leave — a third type, and the refactor that made it cheap

> **A (Shobhit, 2026-09-21): "for monthly employees, need to add another leave type which is sick
> leave. accrual logic etc can be configured on web similar to other leaves."**

`sick` is mechanically identical to casual and annual: it accrues monthly in arrears on its own
configurable rate, is spent a day at a time, may go negative, never lapses, is a monthly-employee
concept only, and a worker can apply for it themselves. It is deliberately given **no special
rules** — no certificate threshold, no separate approval path, no distinct pay treatment. Every
extra rule is another thing the approver has to know, and the mill has not asked for one.

Adding it cost eighteen call sites, because a balance was a literal `{ casual, annual }` and every
consumer destructured it. So the type list is now the single source and everything keys off it:

- `services/leave.ts` owns `LEAVE_TYPES`, `rateField(type)` (`` `${type}PerMonth` ``, the field
  name on both `Organization.settings.leave` and `WorkerWage`), `LeaveRates` and `LeaveBalance`,
  both `Record<LeaveType, number>`.
- `LeavePolicy.casualPerMonth` / `.annualPerMonth` are gone, replaced by `policy.rates` — one
  source, so no screen can disagree with the route.
- Accrual, the policy route, the wage-row overrides, the Employees grid columns, the Leave page
  columns and policy fields, the balance readouts, the applicant's type picker and the one-off
  script all **loop**. Nothing enumerates the types.

A fourth type (bereavement, maternity) is now: one entry in `LEAVE_TYPES`, one in the frontend's
mirror plus a label, three schema enums (`LeaveLedger.type`, `AttendanceDay.leaveType`,
`AttendanceDay.leaveRequest.type`), and a rate field on `Organization` + `WorkerWage`.

**`unauthorisedReason: 'unwell'` is NOT sick leave**, and the two stay separate. Sick leave is a
paid accrued balance somebody approves; `unwell` is an absence nobody cleared that happened to be
illness. Converting one into the other would spend a balance without an approval and would rewrite
the meaning of every `unwell` day already recorded. The comment on `UNAUTHORISED_REASONS` that
anticipated "a future paid-sick-leave policy" has been updated to say so.

## 6. What this does NOT do

- **No automatic leave approval, ever.** Approval is the only thing that spends a balance.
- **No lapse / carry-forward year.** Unchanged: nothing lapses, both types carry forward
  (Shobhit, 2026-08-27). The `lapse` ledger kind still exists unwritten.
- **No negative-balance enforcement.** Still a warning, never a blocker.
- **No half-day leave.** Unchanged (dropped 2026-08-06).
- **Daily wagers are untouched** — no balance, no accrual, no application form, for any of the
  three types.
- **Sick leave gets no special handling** — no medical-certificate rule, no separate approver, no
  different pay treatment. See §5a.

## 7. Verification

- `test-leave-request.ts` — 20 route-contract tests: the worker's choice of type is what gets
  debited, nothing is spent before approval, a weekly off inside a range is skipped, one debit per
  day and approving twice does not double-spend, rejection spends nothing, overdrawing still goes
  through, supervisor can see but not decide, a worker cannot approve or withdraw someone else's,
  cross-org isolation.
- `test-leave-balance.ts` — 5 sick-leave tests (accrues on its own rate independently; a sick day
  debits sick and nothing else; a per-worker override of 0 beats an org rate of 3; the policy route
  validates it like the others and reports which type failed; a negative sick balance surfaces),
  plus 2 in `test-leave-request.ts` (a worker applies for sick and it debits sick; an unknown type
  is refused). Balance assertions are zero-filled from `zeroRates()` so a fourth type does not mean
  rewriting the file.
- `test-leave-balance.ts` — 6 policy tests: the save switches accrual on and credits
  immediately; a backwards floor needs confirming and writes **nothing** on the refusal; rate and
  range validation; role gate; `untypedDays` lists September and never August.
- Backend `tsc --noEmit` clean, frontend `npm run build` clean, full backend suite green apart from
  5 failures that pre-date this branch (verified against `HEAD`: expenses, job-cancel, two milling
  files, and a stale `ROLES.length === 12` assertion in `test-user-roles.ts` that `npd_manager`
  broke).
- **Not browser-verified** — `verifier-ui` needs the seeded passwords, which were not available in
  this session.
