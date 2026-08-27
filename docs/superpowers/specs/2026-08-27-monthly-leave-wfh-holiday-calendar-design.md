# Monthly-employee leave balances, WFH, and an HR holiday calendar

**Date:** 2026-08-27 · **Branch:** `feat/newhr` · **Worktree:** `~/code/mflow-newhr`
**Requested by:** Shobhit · **Decisions recorded below are his, taken 2026-08-27.**

Three changes, all sitting on top of the attendance→payout machinery that already exists
(`AttendanceDay` dispositions, `WorkerWage` effective-dated policy, `PayrollMonth` freeze):

1. **Leave balances** — casual + annual, accrued monthly, for monthly employees only.
2. **WFH** — a payable day a monthly employee can claim when no attendance was captured.
3. **Holiday calendar** — named holiday rows, entered by HR, on a tab HR and the plant manager can reach.

---

## 0. What already exists (do not rebuild)

| Thing | Where | State |
|---|---|---|
| `approved_leave` day disposition | `models/AttendanceDay.ts` `DISPOSITIONS` | Exists, costs nothing, **unlimited** — no balance behind it |
| Holidays | `Organization.settings.holidays: string[]` | Bare ISO dates, no names. Edited in **System Admin**, plant-manager only |
| Holiday → pay | `services/attendanceCalendar.ts workingDaysForWorker` | Already the divisor of every day rate; already auto-marks days `holiday` |
| Per-worker leave-ish policy | `WorkerWage.absenceGraceDays`, `.weeklyOffDay`, `.dailyHours` | Effective-dated per worker — the precedent this design follows |
| Approval workflow with pending/approved/rejected + blocks close | `AttendanceDay.otDecision`, `services/otApproval.ts` | The precedent the WFH workflow copies |
| Month freeze | `models/PayrollMonth.ts` | Closed months snapshot their lines; reopening is audited |
| `hr` role | `User.roles` enum, `nav/navItems.ts` `HR_WAGES_ROLES` | Exists = plant_manager + hr |

---

## 1. Leave balances — casual + annual

### 1.1 Scope

**Monthly employees only.** Gate on the resolved wage type for the month
(`services/payroll.ts` `type = wage?.type ?? 'monthly'`), not on `User.wageType` in isolation.
A daily worker already earns per day present — a leave balance for them is meaningless, and the
whole leave UI must be hidden for them, not merely zeroed.

### 1.2 Accrual config

Org default, new block on `Organization.settings`:

```ts
leave: {
  casualPerMonth: { type: Number, default: 0 },   // e.g. 1
  annualPerMonth: { type: Number, default: 0 },   // e.g. 1.5
  accrualFrom: { type: String },                  // 'YYYY-MM' floor — see 1.5
  wfhBackdateDays: { type: Number, default: 7 },  // §2
}
```

Per-worker override, new fields on `WorkerWage` (effective-dated, resolved by the existing
"latest row at or before M" rule in `effectiveWageRows`):

```ts
casualPerMonth: { type: Number, min: 0 },   // unset ⇒ fall back to the org default
annualPerMonth: { type: Number, min: 0 },
```

Both default to **0 at the org level**, deliberately: the deploy that ships this grants nobody
leave until someone sets a policy — the same reasoning `absenceGraceDays` documents.

### 1.3 Model — `LeaveLedger` (new, append-only)

A balance is **derived by summing the ledger**, never stored as a counter. A stored counter drifts
the first time a day is re-dispositioned; the repo's idiom throughout is derive-and-recompute.

```ts
orgId, userId, userName
type:  'casual' | 'annual'
kind:  'accrual' | 'debit' | 'opening' | 'adjustment' | 'lapse'
days:  Number            // SIGNED: + credit, − debit
month: String            // 'YYYY-MM' the movement belongs to
date:  String            // 'YYYY-MM-DD' for a debit (the leave day); unset otherwise
dayId: ObjectId          // the AttendanceDay a debit came from — the idempotency key
note, createdBy, isTest: false
```

Indexes — both are correctness, not performance:

- `{ orgId, userId, type, month }` **unique, partial** on `kind: 'accrual'`
  → one accrual per worker per type per month, ever. This is what makes accrual safe to run on
  every read.
- `{ orgId, userId, dayId }` **unique, partial** on `kind: 'debit'`
  → one leave day consumed per attendance day.

`lapse` is in the enum but **never written in v1** (nothing lapses — see 1.6). It is there so
adding a leave-year later doesn't need a migration.

### 1.4 Accrual timing — "credited at the end of the month"

`accrueThrough(orgId, asOfDate)` credits every **fully-completed** month for every enrolled monthly
worker, from `max(settings.leave.accrualFrom, worker's joining month)` up to the last month that
has entirely elapsed. Leave earned in a month is credited when that month finishes — never in
advance.

**Driven on read, not on a timer.** Call it at the top of the Leave tab, the month grid, and the
payout compute — exactly as `materializeRange` is driven. `services/attendanceCalendar.ts` already
states the reason and it applies verbatim here: Cloud Run recycles instances, and one missed
`setInterval` tick would skip a month's credit permanently with nothing to notice it.

Idempotency comes from the unique index; a duplicate-key error (11000) on the accrual write is
**swallowed**, the same way `materializeRange` swallows it — the row exists either way.

**Partial months.** A month the worker was not employed for in full accrues pro-rata on calendar
days employed, rounded down to the nearest 0.5 day. (This is the knob most likely to be argued
about later — it is one function, `accrualForMonth(perMonth, employedDays, monthDays)`, so keep it
in one place and test it directly.)

**`accrualFrom` is a hard floor and must be set before this ships to prod.** Without it the first
read back-credits every month since each worker's `joinedOn` and hands the roster a windfall — the
exact failure `attendance.dispositionsFrom` was added to stop after the 2026-08-06 deploy.

### 1.5 Opening balances

The roster predates this feature, so HR enters a one-time `opening` row per worker per type on the
Leave tab. Audited (`createdBy`, note), editable only by `plant_manager` + `hr`.

### 1.6 Carry-forward — **DECISION: both types carry forward**

No leave year, no lapse, no cap. CL and AL both accumulate indefinitely. Nothing to build; just do
not write a lapse job.

### 1.7 Debiting a leave day

`approved_leave` gains a **leave type**. New field on `AttendanceDay`:

```ts
leaveType: { type: String, enum: ['casual', 'annual'], default: null },
```

`POST /api/attendance/day/:id/disposition` requires `leaveType` when `disposition === 'approved_leave'`
**and** the worker is monthly. On success it writes a `debit` LeaveLedger row (`days: -1`) keyed on
`dayId`.

**Legacy rows are untouched.** An `approved_leave` day already in the database carries no
`leaveType`, writes no debit, and costs nothing — per the CLAUDE.md rule for gating new behaviour
on a field only the new form sends. Do **not** backfill.

Changing a day away from `approved_leave`, or switching its leave type, **deletes** the debit row
for that `dayId` (and writes the new one). Deletion rather than a compensating entry keeps the
unique index meaningful. Log the movement in the day's existing `history` array.

### 1.8 Exhausted balance — **DECISION: allow, let the balance go negative**

No block, no auto-conversion to unpaid, no change to payroll math: `approved_leave` remains a
payable day whatever the balance says. A negative balance renders in red on the Leave tab and the
Employees grid, and adds a **non-blocking** `negativeLeaveBalance` warning to
`services/payroll.ts openItems` (a warning like `workersWithoutWage`, *not* a blocker like
`workersWithoutOffDay`).

> One concern, stated once and then built as asked: with negative balances allowed and nothing ever
> lapsing, an employee can leave owing days that nothing recovers. The natural fix — a settlement
> line at `leftOn` that converts a negative balance to a deduction — is **out of scope here**;
> the `adjustment` ledger kind is the hook for it later.

### 1.9 UI

- **New tab `/hr/leave`** (`frontend/src/hr/LeavePage.tsx`), roles `HR_WAGES_ROLES`.
  One row per monthly employee: CL balance, AL balance, accrued-this-year, taken-this-year, and a
  drill-down to that worker's ledger. Actions: set opening balance, post an adjustment.
- **Employees grid** (`hr/EmployeesPage.tsx`): two new columns for the per-worker accrual rates,
  alongside the existing rate/off-day/grace columns.
- **Month grid** (`payroll/MonthGridPage.tsx`): picking `approved_leave` now prompts casual vs
  annual, and shows the remaining balance inline.
- **My Wage** (`payroll/MyWagePage.tsx`): the employee sees their own CL/AL balance.

---

## 2. Work from home

### 2.1 Rules

- **Monthly employees only** — same gate as leave.
- **Only on a day with no attendance captured.** Reject if the day has `firstInAt` or
  `workedMinutes > 0`. This is the whole point of the feature and it must be enforced server-side,
  not just hidden in the UI.
- **Payable.** A new disposition `wfh` joins `DISPOSITIONS`. It is neither `weekly_off` nor
  `holiday`, so `services/payroll.ts` counts it in `payableDays` automatically — **verify this
  explicitly in a test rather than trusting it**, per the workflow-change checklist.
- Backdating allowed up to `settings.leave.wfhBackdateDays` (default 7) and **never into a closed
  month**.

### 2.2 Workflow — **DECISION: employee requests, supervisor/HR approves**

Modelled directly on `otDecision`, which already solves this exact shape. New sub-document on
`AttendanceDay`:

```ts
wfhRequest: {
  state: { type: String, enum: ['pending', 'approved', 'rejected'] },
  reason: String,
  submittedBy, submittedByName, submittedAt,
  by, byName, at, note,
}
```

- A **pending** request does **not** set `disposition`. The day stays undisposed and stays in the
  confirm queue — a request is not a decision.
- **Approval** sets `disposition: 'wfh'`, `dispositionSource: 'human'` (so no recompute or
  materialization can ever overwrite it) and stamps the approver.
- **Rejection** leaves the day undisposed, back in the queue for a normal disposition.
- **A pending request blocks month close** — add it to `openItems`, exactly as pending OT does, so
  a WFH day can never be silently forfeited (the worker loses a day's pay) or silently paid.
- Extend the `history` event enum: `wfh_requested`, `wfh_approved`, `wfh_rejected`.

### 2.3 UI

- `attendance/PunchPage.tsx` — a "Working from home" action, visible only when the worker has not
  punched today, plus a short list of their own recent requests and their state.
- `attendance/AttendanceQueuePage.tsx` — pending WFH requests appear in the confirm queue for
  `ATTENDANCE_MANAGEMENT_ROLES` with approve / reject.
- `payroll/MonthGridPage.tsx` — `wfh` gets a cell letter and colour in `payroll/api.ts`
  (`DISPOSITION_LETTER` / `DISPOSITION_CLASS`) and joins `CHOICES`.
- `attendance/api.ts` — add `'wfh'` to the `Disposition` union and its label map.

---

## 3. Holiday calendar

### 3.1 Storage

Replace `Organization.settings.holidays: string[]` with:

```ts
holidayCalendar: [{ date: String, label: String }]   // 'YYYY-MM-DD', unique + sorted by date
```

One-off migration `backend/src/migrate-holiday-calendar.ts`: each existing date becomes
`{ date, label: '' }`, then `$unset settings.holidays`. Write a `ConfigAuditLog` row, as
`seed-holidays.ts` already does.

**Every reader must be repointed** (this is the complete list — grep `holidays` to confirm nothing
was added since):

| File | What it reads it for |
|---|---|
| `services/attendanceCalendar.ts` `calendarSettings` | the `Set<string>` behind every divisor |
| `routes/admin.ts` (GET + PATCH scheduling-config) | Setup read/write |
| `routes/payroll.ts:186` | working-day filter |
| `routes/reports.ts` / `frontend/reports/api.ts` | ships `holidays: string[]` to the client |
| `frontend/hr/EmployeesPage.tsx` | client-side working-days mirror |
| `backfill-due-dates.ts`, `seed-holidays.ts`, `test-scheduling.ts` | scheduling + fixtures |

Keep the **wire shape** `holidays: string[]` wherever a consumer only needs dates (the Employees
divisor, reports) so the label change does not ripple into screens that don't care.

### 3.2 Access — **DECISION: the HR tab becomes the only editor**

- New routes `GET /api/hr/holidays` and `PUT /api/hr/holidays`, gated to `['plant_manager', 'hr']`
  (add `HR_HOLIDAY_ROLES` to `backend/src/services/roles.ts` and mirror it in `nav/navItems.ts`).
  Writes go through `ConfigAuditLog`, as scheduling-config already does.
- New page `frontend/src/hr/HolidaysPage.tsx` at `/hr/holidays`: an add-row grid (date + name),
  grouped by year, delete per row. Nav entry in the HR group, `roles: HR_WAGES_ROLES`.
- **Remove** the Holidays block from `admin/SystemAdminPage.tsx` (~lines 400–415) and drop
  `holidays` from its `Sched` type. One editor, no chance of two screens disagreeing.

### 3.3 The ripple that must be guarded

A holiday is the divisor of every day rate (`workingDaysForWorker`). Adding or removing one
**reprices the whole month** for every worker, and `materializeRange` will also re-stamp untouched
days to/from `holiday` — which is correct and desirable for an **open** month.

For a **closed** month it is not: `PayrollMonth` has frozen the lines, and the calendar would then
disagree with what was paid. **Refuse to add or remove a holiday in a month that is already
closed**, with a message pointing at the reopen action. Cover this with a test.

---

## 4. Terminology — say "paid" and "unpaid", never "authorised"

**Decision (Shobhit, 2026-08-28).** HR reasons about a day in terms of whether it is payable.
Whether an absence was cleared in advance is an internal matter and has no business on screen.
So the portal says **paid / unpaid**, and the words "authorised" and "unauthorised" disappear from
every user-facing string.

### 4.1 This is a display-layer change only

The stored enum values **do not change**: `AttendanceDay.disposition` keeps `approved_leave` and
`unauthorised_leave`, and `unauthorisedReason` keeps its four options. Renaming the enum would mean
migrating every `AttendanceDay`, rewriting frozen `PayrollMonth` line snapshots (which exist
precisely so a closed month can be reconstructed), and touching every test fixture — all to change
words on a screen. Not worth it, and it would break the freeze guarantee `PayrollMonth` is built on.

Any *new* code should read the labels through the maps below rather than hardcoding a string.

### 4.2 The labels depend on wage type

A daily wager's `approved_leave` earns nothing — `services/payroll.ts` pays them
`dayRate × presentDays`, and leave of either kind is simply not a present day. Labelling that
"Paid leave" would state the opposite of what the payslip does. So the label pair is chosen by the
worker's resolved wage type for the month:

| Stored disposition | Monthly employee | Daily wager |
|---|---|---|
| `approved_leave` | **Paid leave** (`PL`) | **Leave — unpaid** (`L`) |
| `unauthorised_leave` | **Unpaid leave** (`UL`) | **Absent — unpaid** (`A`) |

`present`, `weekly_off`, `holiday` and the new `wfh` are unchanged and identical for both.

Both daily labels are honest about pay while staying distinguishable on the grid, so HR can still
see at a glance which absences were intimated without the portal ever using the word
"unauthorised".

### 4.3 Where the change lands

`DISPOSITION_LABELS` and `CELL_ABBR` become **functions of wage type**, not flat records:

```ts
// frontend/src/attendance/api.ts
export type LabelWageType = 'monthly' | 'daily'
export const dispositionLabel = (d: Disposition, w: LabelWageType): string => …
export const dispositionAbbr  = (d: Disposition, w: LabelWageType): string => …
```

Every caller already knows the worker's wage type or can read it off the row it is rendering
(`PayrollLine.wageType`, the Employees grid, `MyWageMonth`). Where a screen genuinely has no
worker context, default to the monthly pair — that is the larger group and the one for which the
distinction carries pay meaning.

Call sites to update:

| File | What changes |
|---|---|
| `attendance/api.ts` | `DISPOSITION_LABELS` → `dispositionLabel()`; keep `REASON_LABELS` as-is (internal reason, still collected) |
| `payroll/api.ts` | `CELL_ABBR` → `dispositionAbbr()`; `CELL_STYLE` keys are enum values, unchanged |
| `attendance/AttendanceQueuePage.tsx` | button labels; the comment block at the top describing "unauthorised leave deducts a day" |
| `payroll/MonthGridPage.tsx` | `CHOICES` picker labels + legend |
| `payroll/PayoutPage.tsx` | the `unauthorisedDays` column header → **Unpaid days** |
| `payroll/MyWagePage.tsx` | the worker's own view |
| `hr/EmployeesPage.tsx:745` | the `absenceGraceDays` tooltip → "Unpaid days absorbed before pay is docked. Monthly employees only." |

Field *names* in API payloads (`unauthorisedDays`, `unauthorisedReason`) stay — renaming them is a
backend + frontend + frozen-snapshot change for no user-visible gain. Only their **headers** change.

### 4.4 Interaction with §1 (leave balances)

The two features agree rather than collide: a monthly employee's **Paid leave** day is exactly the
day that debits a CL or AL balance (§1.7). So the month-grid prompt reads
"Paid leave → Casual / Annual", and a daily wager never sees that prompt at all — they have no
balance, and their leave is unpaid by definition.

Labels used elsewhere in this document predate this section; where they differ, **this section
wins**.

---

## 5. Build order

1. **Terminology (§4)** — frontend-only, no schema, no migration, ships independently of everything
   below. Land it first so the rest of this work is written in the new vocabulary from the start
   rather than renamed afterwards.
2. `holidayCalendar` migration + HR holidays tab (self-contained, but touches the most readers —
   land it alone).
3. `LeaveLedger` + accrual + Leave tab, read-only balances.
4. `leaveType` on `approved_leave` + debits + the month-grid prompt (now labelled "Paid leave").
5. `wfh` disposition + request/approve workflow + punch-page entry point.

## 6. Verification (non-negotiable per CLAUDE.md)

- Backend: `npx tsc --noEmit`.
- Frontend: `npm run build` — **not** `tsc --noEmit`; the build's `tsc -b` is stricter and has
  caught a real error the other missed.
- New tests: `test-leave-balance.ts` (accrual idempotency under repeated reads, `accrualFrom` floor,
  mid-month joiner proration, debit + reversal on re-disposition, negative balance permitted),
  `test-wfh.ts` (punched-day rejection, pending is not payable, approval is payable, pending blocks
  close, backdate limit, closed-month rejection).
- Extend `test-attendance-calendar.ts`, `test-payroll.ts`, `test-wage-model.ts`, `test-scheduling.ts`
  for `holidayCalendar`.
- Terminology: **the frontend has no test harness at all** (no vitest/jest, no `*.test.*` files), so
  the unit test this section originally asked for was NOT written — standing up a test framework for
  two label functions is a separate decision, and it is left to make deliberately rather than
  smuggled in here. Coverage instead comes from three things that do exist: `tsc -b` (every call
  site that has a wage type must pass one), the grep below, and `verifier-ui`.
  Grep `frontend/src` for "Unauthorised", "Authorised" and "Approved leave" — the only permitted
  survivors are code identifiers (`UnauthorisedReason`, `unauthorisedReason`, `approved_leave`) and
  code comments, never a rendered string.
- `verifier-ui` for: worker requests WFH → supervisor approves → day shows payable on the month
  grid; HR adds a named holiday → it appears on the grid and moves the divisor; and the month grid
  for a daily wager vs a monthly employee side by side, to confirm the label pairs differ.

## 7. Open, deliberately not decided here

- Leaver settlement of a negative leave balance (see 1.8).
- Sick leave as a third type — the `type` enum takes it without a migration if wanted.
- Whether HR should be able to grant leave in advance of accrual as an `adjustment` rather than
  letting the balance go negative.
