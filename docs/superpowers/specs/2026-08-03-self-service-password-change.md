# Self-Service Password Change

**Date:** 2026-08-03
**Branch/worktree:** `feat/pwd-manager-feature` → `~/code/mflow-pwd-manager-feature`
**Status:** design agreed, not built

## Problem

Every MFlow password today was set by someone other than its owner. Accounts were
created with randomly generated passwords at seed time and handed out verbally, and
the only way to change one is `PATCH /users/:id/password`
(`backend/src/routes/users.ts:149`), which is gated on `plant_manager` and surfaced
only in the admin screen (`frontend/src/admin/UsersAdminPage.tsx:131`).

So for every account on the floor, at least two people know the password, and the
account holder has no way to close that gap. Anyone who knows a worker's password can
log in as them and act in their name — start their tasks, complete their gates, sign
their handoffs. Task attribution is only as trustworthy as the login.

The fix is the basic wall: let a user set a password only they know, without losing
admin control over the account.

## Decisions

Agreed during brainstorming on 2026-08-03:

1. **Accounts are personal.** Each login — including the floor roles `miller@`,
   `siever@`, `packer@`, `dispatcher@` — has one owner in practice, not a rotating
   shift occupant. Self-service change therefore applies uniformly to every role, with
   no per-account opt-out and no "shared account" flag.
   - Note: `models/User.ts:6` still carries a comment saying the login email "may be a
     shared/role inbox". That describes `notifyEmail`'s reason for existing, not an
     account-sharing policy. Leave it alone.
2. **Changing your password is optional.** No forced rotation, no
   `mustChangePassword` gate on first login, no expiry. A user who never changes theirs
   keeps working exactly as today.
3. **It lives in the nav menu.** Discoverable from the drawer for every role, not
   buried in a settings page nobody opens.
4. **Password policy stays ≥6 characters** — Firebase's minimum, identical to what
   `users.ts:46` and `users.ts:152` already enforce. No complexity rules, no reuse
   checks. Floor-usable beats strong-on-paper-and-on-a-sticky-note.
5. **Admin control is retained unchanged.** `plant_manager` keeps the ability to reset
   anyone's password; that route is not touched except to add audit logging.
6. **Accept the token-eviction gap; do not pay to close it.** `requireAuth` keeps
   verifying tokens offline. An already-issued ID token stays usable for up to an hour
   after a password change (see "Session revocation" below). Closing that costs a
   Firebase lookup on every authenticated request in the app, and the scenario it
   defends against — an impostor mid-session at the moment of the change — is rare
   enough here that it isn't worth the per-request cost. **Do not** add
   `checkRevoked: true`, and do not build a cached-revocation layer.

## Scope

**In:**
- `PATCH /api/users/me/password` — self-service, requires the current password.
- A "Change password" entry in the nav drawer, visible to all roles.
- A change-password screen: current password, new password, confirm new password.
- Session revocation on change, so an impostor's existing session dies.
- Audit rows for both self-change and admin reset.

**Out:**
- Forgot-password / email reset flow. Most floor logins are `@millstory.in` addresses
  nobody reads; `notifyEmail` exists precisely because the login address is often
  unreachable. Recovery stays "ask the plant manager to reset it", which already works.
- Per-person account migration. Decision 1 says the accounts are already personal.
- 2FA, password expiry, lockout after failed attempts, password history.

## Design

### Backend — `PATCH /api/users/me/password`

New route in `backend/src/routes/users.ts`, mounted alongside the existing
`/me` and `/me/skills` routes. `requireAuth` only — **no role gate**, every
authenticated user may change their own password.

Body: `{ currentPassword: string, newPassword: string }`

Flow:
1. Validate `newPassword` is a string of length ≥ 6 → else `400 weak_password`
   (reuse the existing error code; the admin route already returns it).
2. Reject `newPassword === currentPassword` → `400 password_unchanged`.
3. Look up the caller: `User.findOne({ firebaseUid: res.locals.uid })`. The target is
   *always* the caller — never read a user id from the body or params. → `404 not_found`.
4. **Verify the current password** (see below) → `400 wrong_password` on failure.
5. `getAuth().updateUser(uid, { password: newPassword })`.
6. `getAuth().revokeRefreshTokens(uid)`.
7. Write an audit row.
8. `res.json({ ok: true })`.

Errors are logged server-side with `console.error('[users PATCH me/password]', err)`
and returned as opaque codes, per the repo's security rules.

Note the deliberate asymmetry with the admin route: self-change requires the current
password, admin reset does not. That is the point — the admin path is the recovery
path.

### Verifying the current password

The Firebase Admin SDK cannot check a password. Two workable options:

**Option A (recommended): Identity Toolkit REST.**
`POST https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=<WEB_API_KEY>`
with `{ email, password: currentPassword, returnSecureToken: false }`. A non-200 means
the current password is wrong.

- Needs `FIREBASE_WEB_API_KEY` in `backend/.env` and on the Cloud Run service. This key
  is **not a secret** — it already ships in the frontend bundle
  (`frontend/src/firebase.ts:7` reads `VITE_FIREBASE_API_KEY`). Copy the same value.
- Explicit, easy to unit-test by stubbing the fetch, and fails closed.
- Costs one outbound HTTPS call per password change. Irrelevant at this volume.

**Option B: fresh-`auth_time` check.** Have the client call
`reauthenticateWithCredential(...)`, force-refresh the ID token, and have the backend
require `decoded.auth_time` to be within ~5 minutes. No new env var, but it leans on
subtler Firebase behavior and proves only "logged in recently", not "typed the current
password just now for this action".

Go with A. Fall back to B only if adding the env var to Cloud Run turns out to be a
blocker.

### Session revocation — and its honest limit

`revokeRefreshTokens(uid)` invalidates all refresh tokens, so no device can mint a new
ID token for that account. This is the part that actually evicts someone who was logged
in as the user.

**Accepted limit (decision 6):** `requireAuth` calls `verifyIdToken(token)` *without*
`checkRevoked: true` (`backend/src/middleware/auth.ts:37`), which verifies the JWT
offline — signature and expiry only, no call to Firebase. An already-issued ID token
therefore stays valid until it expires, up to one hour after the password change. An
impostor who was mid-session when the password changed keeps that session until their
token runs out; they cannot log in again, and cannot refresh past expiry.

This is accepted deliberately, on cost grounds. Closing it means either
`checkRevoked: true` (a Firebase lookup on every authenticated request, app-wide) or a
cached-revocation layer (a lookup per active user per minute). Neither is worth it for
this threat model. **Leave `requireAuth` alone** — if a future change makes token
verification stricter, it should be a deliberate decision, not a side effect.

The UI should be honest about it: after a successful change, tell the user other
devices will be signed out within the hour.

The caller's own session is caught by the same revocation, so the client should sign
out and return to the login screen after a successful change — see below.

### Audit

Reuse `ConfigAuditLog` (`backend/src/models/ConfigAuditLog.ts`) rather than adding a
model. Add `'account_security'` to the `scope` comment's list of values.

```
{ orgId, scope: 'account_security', param: 'password',
  key: <target user _id>, changedBy: <res.locals.uid>,
  oldValue: null, newValue: 'self' | 'admin_reset' }
```

**Never write a password, or any part of one, into `oldValue`/`newValue`.** The
values are literally the strings `'self'` and `'admin_reset'` — who did it is in
`changedBy`, to whom is in `key`.

Also add the same audit write to the existing admin route at `users.ts:149`, which
currently logs nothing. Two lines, and it means every password change in the system is
accounted for.

### Frontend

**Nav entry.** `frontend/src/components/NavDrawer.tsx` has a footer block at line 182
holding "Sign out". Add "Change password" directly above it, in the same footer — a
`KeyRound` icon from `lucide-react`, same styling as the sign-out button. The footer is
role-agnostic, so this is visible to everyone with no `roles` gating and no change to
`navItems.ts` (whose entries are all role-filtered by construction).

**Screen.** New `frontend/src/auth/ChangePasswordPage.tsx`, routed at
`/change-password` in `App.tsx`. Three fields — current, new, confirm — all
`type="password"`. Client-side checks before submitting: new ≥ 6 chars, new === confirm,
new !== current. Then `apiPatch('/users/me/password', {...})`.

On success: show a confirmation, then `logout()` and land on the login page with a
"Password changed — please sign in again" message. Signing the user out is honest,
since their refresh token was just revoked, and it immediately proves the new password
works.

Error mapping: `wrong_password` → "Current password is incorrect"; `weak_password` →
"Password must be at least 6 characters"; anything else → a generic failure message.

## Risks

- **A worker forgets their new password.** Only recovery is a plant_manager reset,
  which is one click on a screen that already exists. Worth mentioning to supervisors
  when this ships, so the first occurrence isn't a surprise.
- **Cloud Run env var.** Deploy is broken-ish if `FIREBASE_WEB_API_KEY` is set locally
  but forgotten on Cloud Run — self-change would fail in prod while passing locally. The
  route should return a distinct log line (not just `wrong_password`) when the key is
  missing, so this is diagnosable from the Cloud Run logs.
- **Someone changes the password of a login that is, in practice, shared** despite
  decision 1. Impact is bounded: a plant_manager reset restores access.

## Test plan

Backend (`backend/src/test-*.ts`, follow the existing route-contract style — see
`test-users-notify-email-route.ts`):
- Wrong current password → 400 `wrong_password`, and the password is unchanged.
- Correct current password → 200, `updateUser` called with the new password,
  `revokeRefreshTokens` called for the caller's uid.
- New password < 6 chars → 400 `weak_password`, and `updateUser` is never called.
- New === current → 400 `password_unchanged`.
- A non-`plant_manager` caller (e.g. packer) succeeds — this route has no role gate.
- The route always targets `res.locals.uid`; a body carrying someone else's id or uid
  changes nothing about which account is modified.
- An audit row is written with `newValue: 'self'` and contains neither password.
- Admin reset at `/users/:id/password` writes an audit row with `newValue: 'admin_reset'`.

Frontend: `npm run build` (`tsc -b && vite build`) — not `tsc --noEmit`, per CLAUDE.md.

Manual, once deployed: sign in as `packer@millstory.in`, change the password from the
drawer, confirm sign-out, confirm the new password works and the old one does not, and
confirm a plant_manager reset still recovers the account.

## Files touched

- `backend/src/routes/users.ts` — new `/me/password` route; audit write on the existing
  admin reset route.
- `backend/src/models/ConfigAuditLog.ts` — comment only, add `'account_security'`.
- `backend/.env` + Cloud Run env — `FIREBASE_WEB_API_KEY`.
- `frontend/src/components/NavDrawer.tsx` — footer entry.
- `frontend/src/auth/ChangePasswordPage.tsx` — new.
- `frontend/src/App.tsx` — route.
- `backend/src/test-users-me-password-route.ts` — new.
