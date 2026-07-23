# HRMS Slice 0 — Foundation (design)

**Date:** 2026-07-23
**Umbrella:** `docs/superpowers/specs/2026-07-23-hrms-design.md`
**Branch/worktree:** `feat/hrms` (`~/code/mflow-hrms`)
**Status:** Design — ready for implementation plan.

Slice 0 is the **scaffold every other HRMS slice builds on**: the `hr` role, the employee
profile, org-level HR config, shift templates, and the nav shell. It deliberately ships **no
attendance/leave/payroll behavior** — those are Slices 1–4. When Slice 0 is done, HR can log in,
see an (empty) HR area, fill in employee employment details, define shifts, and set HR config;
every worker sees an (empty) "My HR" area.

---

## 1. Scope

**In:**
1. New `hr` role, money-trusted, wired end-to-end + seed account.
2. Employee **profile extension** on `User` (employment + bank/UPI + documents) with HR-only
   management UI and self-view.
3. `HrConfig` org-singleton model + HR config screen (leave quotas, EL rule, OT multiplier,
   geo-fence, cheerful messages, checkout-gate toggles, pay day) — **reusing** existing
   `Organization.settings` for weekly-off/holidays/grace.
4. `ShiftTemplate` model + CRUD + assignment on the employee profile.
5. Nav shell: managerial **"People"** section (hr/PM) + **"My HR"** under *My Work* (all roles) +
   HR config under *Setup*. Landing route for `hr`.

**Out (later slices):** any check-in/out, attendance records, leave requests/balances, payroll,
advances, dashboards with real data, reporting. Slice 0 screens that will host those show an
empty state / "coming soon" placeholder.

## 2. The `hr` role (mirror commit `db8650e` — the accountant role)

Adding `accountant` touched exactly these; `hr` mirrors it:

| File | Change |
|---|---|
| `backend/src/services/roles.ts` | add `'hr'` to `ROLES` and `ROLE_PRIORITY` (place `hr` just after `accountant` in priority — money-trusted, above analyst) |
| `backend/src/middleware/auth.ts` | extend `hasMoneyAccess` → `hasRole(res,'plant_manager') || hasRole(res,'accountant') || hasRole(res,'hr')` |
| `backend/src/models/User.ts` | add `'hr'` to the `roles` enum |
| `frontend/src/auth/AuthContext.tsx` | add `'hr'` to the `Role` union |
| `frontend/src/auth/roles.ts` | add `'hr'` to `ROLE_PRIORITY` |
| `frontend/src/nav/navItems.ts` | add `'hr'` to `ALL_ROLES`; define `HR_MGR = ['hr','plant_manager']` |

`backend/src/routes/users.ts` `validRoles` derives from `ROLES`, so create/edit-user accepts `hr`
automatically — no change. Firebase custom claims are set via `claimsFor()` on create + role
patch — no change.

**Landing:** `hr` lands on the HR dashboard route (empty in Slice 0). Since `primaryRole` uses
`ROLE_PRIORITY`, a user whose top role is `hr` routes to `/hr` (new). A multi-role user (e.g.
ops_manager + hr) lands on the higher-priority screen but still sees HR nav (membership-gated).

### Seed account — `backend/src/seed-hr.ts`
Copy `seed-hr.ts` from `seed-accountant.ts`: idempotent, meant to run against live. Creates/refreshes
`hr@millstory.in` (displayName "HR"), `roles: ['hr']`, org `millstory-bangalore` default.
Run: `MONGODB_DB=mflow npx ts-node src/seed-hr.ts [orgSlug]`.

## 3. Employee profile extension (`User`)

Add fields (all optional; `wageType`/`wageRate` already exist):

```
joiningDate: Date
dateOfBirth: Date
department: String            // free text; optional dropdown source = HrConfig.departments
designation: String
employmentType: 'permanent' | 'contract' | 'probation'   // default 'permanent'
shiftTemplateId: ObjectId (ref ShiftTemplate)
scheduleOverride: { startTime?: String, endTime?: String, expectedHours?: Number }  // per-worker override of the shift
weeklyOff: [Number]          // JS getDay(); overrides Organization.settings.weeklyOffDays when set
bankDetails: { accountName, accountNumber, ifsc, bankName }   // sensitive
upiId: String                                                 // sensitive
documents: [{ type: 'aadhaar'|'pan'|'contract'|'bank_proof'|'other', url, uploadedAt, uploadedBy }]  // sensitive
```

**Routes** (`backend/src/routes/users.ts` or a new `hr` router — decide in plan; prefer extending
`users.ts` to keep user CRUD in one place):
- `PATCH /users/:id/employment` — HR/PM only. Explicit field allowlist (no `...req.body`). Sets
  employment fields, shift assignment, wage, bank/UPI. Wage edits gated to `hasMoneyAccess`.
- `POST /users/:id/documents` / `DELETE /users/:id/documents/:docId` — HR/PM only. Documents
  uploaded **client-side to Firebase Storage** (like existing photo surfaces); backend stores only
  the URL + metadata and never touches Storage (mirror the multi-photo delete pattern).
- `GET /users/me/profile` — any authenticated user: returns **own** profile incl. own bank/UPI +
  documents. Never exposes another worker's sensitive fields.

**Visibility:** bank/UPI/documents/wage are HR + PM + the worker-themselves only. Worker list
endpoints for supervisors/others must **not** include these fields.

## 4. `HrConfig` — org singleton (`backend/src/models/HrConfig.ts`)

One doc per `orgId`. Holds **only HR-specific** config; **reuses** `Organization.settings` for the
calendar to avoid duplication.

```
orgId (unique)
leaveQuotas: { casual: Number, sick: Number }        // annual, credited up front
elAccrual: { daysEarned: Number(1), perDaysWorked: Number(20) }   // statutory drip
carryForward: { earned: {enabled, maxDays}, casual: {enabled, maxDays}, sick: {enabled, maxDays} }
otMultiplier: Number (default 2)
otThresholdPolicy: 'beyond_expected_hours'           // fixed this slice; enum leaves room
lateGraceMins: Number (default 15)
halfDayThresholdMins: Number                         // worked < this ⇒ half-day
geoFence: { centerLat: Number, centerLng: Number, radiusM: Number (default 150) }
cheerfulMessages: { checkIn: [String], checkOut: [String], birthday: [String], anniversary: [String] }
checkoutGate: { workflow: Boolean(true), compliance: Boolean(true) }
payDayOfMonth: Number (default 7)
departments: [String]                                // optional dropdown source
```

**Reused, NOT duplicated (single source of truth stays on `Organization.settings`):**
`weeklyOffDays` (default `[0]`=Sun), `holidays[]` (ISO dates), `absenteeismGracePeriodMinutes`,
`timezone` (Asia/Kolkata), `currency` (INR). HR config screen may surface/edit these but they
persist on the Organization doc via the existing settings path.

**Route** `backend/src/routes/hr.ts` (new): `GET /hr/config`, `PUT /hr/config` (HR/PM only, field
allowlist). Auto-creates a default doc on first GET (like other config singletons).

## 5. `ShiftTemplate` (`backend/src/models/ShiftTemplate.ts`)

```
orgId (index), name, startTime: 'HH:mm', endTime: 'HH:mm',
expectedHours: Number, breakMins: Number (default 0), isActive: Boolean (default true)
```
Master/config data → `isTest: false` convention (never purged). Routes on `hr.ts`:
`GET/POST/PATCH/DELETE /hr/shifts` (HR/PM). Soft-delete via `isActive` (a shift referenced by a
worker isn't hard-deletable). Seed 2–3 starter shifts in `seed-hr.ts` (e.g. "8h General 09:00–18:00",
"12h Day 06:00–18:00", "10h 08:00–18:00").

## 6. Nav & routing shell (`frontend/src/nav/navItems.ts` + pages)

- **New section `'People'`** (add to `Section` union) with a `People` group, gated `HR_MGR`:
  - *Employees* `/hr/employees` — worker list + employment profile editor (Slice 0 functional).
  - *HR Dashboard* `/hr` — placeholder empty state (filled in Slice 4). `hr` landing route.
- **Under `'My Work'`:** *My HR* `/my-hr` — self-service shell, `ALL_ROLES`. Placeholder tabs
  (Attendance / Leave / Payslips / Advances) that later slices populate; Slice 0 shows profile +
  "coming soon".
- **Under `'Setup'`:** *HR Config* `/hr/config` and *Shifts* `/hr/shifts`, gated `HR_MGR`.

Add routes in `App.tsx`. New page components under `frontend/src/hr/`.

## 7. Access-control matrix (Slice 0)

| Capability | hr | plant_manager | supervisor | worker (self) | others |
|---|---|---|---|---|---|
| See/edit any employment profile, wage, bank, docs | ✓ | ✓ | ✗ | own (read) | ✗ |
| HR config + shift templates | ✓ | ✓ | ✗ | ✗ | ✗ |
| See own profile (`/my-hr`) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Money fields (wage/bank/UPI) | ✓ | ✓ | ✗ | own | ✗ |

Every ₹/bank/doc field gated server-side (`hasMoneyAccess` / self-check), never client-only.

## 8. Data safety & conventions

- All HR models carry `orgId`; every query scoped by `res.locals.orgId`. `orgId` from token claim,
  never request body. `createdBy`/`uploadedBy` from `res.locals.uid`.
- `HrConfig`, `ShiftTemplate` are **config/master data** → `isTest: false`, **excluded from
  "Purge test data"** (which only touches test jobs + children). Scope seed/scripts by `orgId`.
- Explicit field allowlists on all `create`/update; no `...req.body` spreads.
- Beta: destructive schema changes OK (per project norms) but still test-gate + org-scope.

## 9. Testing (scaled to change size)

- Backend `npx tsc --noEmit`; frontend `npm run build` (`tsc -b` catches what `--noEmit` misses).
- Route-contract tests (supertest + firebase-auth mock, existing L2 layer): `hr` role accepted;
  `hasMoneyAccess` now true for `hr`; employment/config/shift routes 403 for non-HR; bank/doc
  fields absent from supervisor-facing user lists; profile allowlist rejects stray fields.
- Manual: seed `hr@millstory.in`, log in, confirm landing + nav gating + edit an employee's shift.

## 10. Open questions (resolve in plan or defer)

- Department/designation: free text now (with optional `HrConfig.departments` dropdown) vs a
  managed enum — leaning free text this slice.
- Whether `/my-hr` is a distinct route or a tab set on an existing personal page — decide in plan.
- Exact `HR_MGR` membership if a future "HR assistant" (no money) is wanted — out of scope now
  (single money-trusted `hr` role).

---

*Next: writing-plans turns this into a step-by-step implementation plan for Slice 0.*
