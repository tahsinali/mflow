# Multi-Role User Admin — Design

**Date:** 2026-06-19
**Status:** Approved, ready for plan
**Owner:** Tahsin Ali

## Problem

The plant manager needs to create user accounts from the app and assign each
account **one or more** of the existing roles, rather than relying on seed
scripts and single-purpose accounts. Real people wear multiple hats (a
supervisor who also mills; a quality manager who also runs inventory), so an
account must hold a *set* of roles, and every role-gated capability —
task visibility **and** screen/route access — must honor that set.

Today auth is single-role: the Firebase claim carries one `role`, the frontend
lands users via `roleRoutes[user.role]`, and 76 backend checks compare
`res.locals.role`. The `User` model already has a `role` (required) plus an
unused `secondaryRoles[]`. We move this to a true many-to-many model.

Accounts created here are **production data**: there is one MongoDB Atlas
database and one Firebase project, users carry no `isTest` field and are
excluded from the purge, and go-live only flips a mode flag — so an account
created now persists through go-live with nothing extra required.

## Decisions (settled in brainstorming)

- **Assign from the fixed 9 roles**, not custom roles. The workflow engine,
  routing, and gates are hardwired to `plant_manager, ops_manager,
  quality_manager, supervisor, inventory_manager, miller, siever, packer,
  dispatcher`. No custom-role definition.
- **Full membership gating.** A user passes a role gate if the required role is
  in *any* of their roles — across all 76 checks, not just task visibility.
- **Admin sets the initial password** on create (no email-invite infra).
- **Password reset is deferred** (out of scope).

## Architecture

### 1. Data model

`User.roles: { type: [String], enum: <9 roles>, required, validate: ≥1 }`,
replacing the `role` + `secondaryRoles` pair. Retain `orgId`, `firebaseUid`,
`email`, `displayName`, `wageType`, `wageRate`, `isActive`.

**Primary role** is *derived, never stored* — the highest-priority role in
`roles`, used only for landing route and display. Priority (high→low):

```
plant_manager > ops_manager > quality_manager > inventory_manager
  > supervisor > dispatcher > miller > siever > packer
```

A shared helper `primaryRole(roles: string[]): string` lives in one module
(`backend/src/services/roles.ts`) and is mirrored in the frontend.

### 2. Firebase claims + auth middleware

Custom claim becomes `{ roles: string[], role: <primary>, orgId, displayName }`.
`role` (= primary) is kept in the claim for transition safety (stale tokens /
any not-yet-migrated reader).

`requireAuth` sets:
- `res.locals.roles = decoded.roles ?? (decoded.role ? [decoded.role] : [])`
  — old single-role tokens still work until they refresh.
- `res.locals.role = primaryRole(res.locals.roles)` (kept for logs/display).

New gate helper in `middleware/auth.ts`:
`export const hasRole = (res: Response, role: string) =>
  (res.locals.roles as string[]).includes(role)`.

### 3. Backend gating migration

Convert the 76 single-role checks to membership:
- `res.locals.role === 'X'`  → `hasRole(res, 'X')`
- `res.locals.role !== 'X'`  → `!hasRole(res, 'X')`
- `['a','b'].includes(res.locals.role)` → `['a','b'].some(r => hasRole(res, r))`

Task layer (`routes/tasks.ts`):
- `canDoTask(role, task)` → `canDoTask(roles: string[], task)` (membership;
  dispatcher special-case unchanged).
- The ready/queue query `{ roleRequired: role }` → `{ roleRequired: { $in: roles } }`
  (dispatcher `$or` branch unions across roles).
- The 403 guards on start/complete/reopen use membership via `canDoTask`.

### 4. Endpoints — `routes/users.ts` (plant-manager-only, except `/me`,`/roster`)

- `GET /users` — org roster: `[{ id, email, displayName, roles, isActive }]`.
- `POST /users` — body `{ email, password, displayName, roles[] }`. Validates
  every role ∈ 9; `password` ≥ 6 chars; `roles` non-empty. Creates the Firebase
  user, sets claims `{ roles, role: primary, orgId, displayName }`, writes the
  Mongo `User`. `orgId` from token, never body.
- `PATCH /users/:id/roles` — body `{ roles[] }`. Validates ≥1 and all ∈ 9.
  Updates Mongo + Firebase claims. **Guardrail:** the caller cannot remove
  `plant_manager` from *their own* account (prevents self-lockout). Role changes
  take effect on the user's next ID-token refresh (≤1h or re-login).
- `PATCH /users/:id/active` — body `{ isActive }`. Sets Mongo `isActive`,
  `getAuth().updateUser(uid, { disabled: !isActive })`, and on deactivate
  `revokeRefreshTokens(uid)` so active sessions fail on next request.
  **Guardrail:** caller cannot deactivate their own account.
- `GET /users/roster` — query changes `{ role }` → `{ roles: role }` (Mongo
  array membership).

All writes use explicit field allowlists (no `...req.body`).

### 5. Frontend

- **`AuthContext`**: expose `user.roles: Role[]` (from `token.claims.roles ??
  [token.claims.role]`) and `user.primaryRole`. `Role` type unchanged (the 9).
- **Routing** (`App.tsx`): land via `roleRoutes[user.primaryRole] || '/tasks'`.
- **`TaskQueue` + cards**: replace `user.role === 'miller'` / `.includes(user.role)`
  branches with `user.roles.includes('miller')` etc., so a multi-role worker
  sees every applicable card and banner.
- **New `UsersAdminPage`** (`/admin/users`, plant-manager-only, linked from the
  admin nav): a table (name · email · role chips · active toggle) with:
  - **Create** form: email, displayName, initial password, role checkboxes (9).
  - **Edit roles**: checkbox editor per row → `PATCH /:id/roles`.
  - **Active toggle** → `PATCH /:id/active`.
  - Self-row guards mirror the server (disable removing own plant_manager /
    deactivating self) with explanatory tooltips.

### 6. Migration of existing users

One-time `migrate-user-roles.ts`: for each org `User`, set
`roles = [role, ...(secondaryRoles||[])]` (deduped, validated), unset the old
fields, and refresh that user's Firebase claims to `{ roles, role: primary,
orgId, displayName }`. Run once, then delete. The 6 seeded users convert to
single-element `roles` arrays.

## Testing

`backend/src/test-user-roles.ts`, wired into `npm test` (pure-Mongo + a faked
auth-locals object; no live Firebase needed for the gating/query logic):

1. `primaryRole()` returns the highest-priority role for assorted sets.
2. A user with `['supervisor','inventory_manager']` passes `hasRole` for **both**
   and fails for a non-member (the membership-gating proof).
3. The ready-task query `{ roleRequired: { $in: roles } }` returns tasks for
   *every* assigned role and excludes others.
4. `canDoTask(['miller'], packerTask)` is false; `canDoTask(['miller','packer'],
   packerTask)` is true.
5. Guardrails: removing `plant_manager` from one's own roles is rejected;
   deactivating self is rejected.

(Firebase-side effects — createUser, setCustomUserClaims, disabled/revoke — are
exercised manually via the UI during verification, not unit-tested.)

## Security

- Every management endpoint is plant-manager-gated via `hasRole(res,
  'plant_manager')`; `orgId`/`uid` from the token only.
- Role and password inputs validated server-side (roles ∈ 9, ≥1; password ≥6).
- Explicit field allowlists on all `User.create`/update.
- Self-lockout guardrails enforced server-side (UI guards are convenience only).

## Out of scope

- Custom/user-defined roles (workflow engine is fixed to the 9).
- Password reset / change, email invites (deferred).
- A role-switcher UI — multi-role users get a unioned task queue + priority
  landing; no manual context switch.
- Per-role permission editing (roles map to fixed capabilities).
