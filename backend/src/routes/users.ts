import { Router } from 'express'
import { getAuth } from 'firebase-admin/auth'
import User from '../models/User'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { verifyPassword } from '../services/passwordCheck'
import { requireAuth, hasRole } from '../middleware/auth'
import { ROLES, primaryRole } from '../services/roles'
import { validSkills } from '../services/skills'
import { isTodoRole, TODO_ROLES } from '../lib/todoRoles'

const router = Router()

const validRoles = (roles: unknown): roles is string[] =>
  Array.isArray(roles) && roles.length > 0 && roles.every(r => typeof r === 'string' && ROLES.includes(r as any))

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Guardrails (pure, exported for tests): a caller may not strip plant_manager
// from their OWN account, nor deactivate themselves.
export const canEditOwnRoles = (isSelf: boolean, nextRoles: string[]): boolean =>
  !isSelf || nextRoles.includes('plant_manager')
export const canDeactivate = (isSelf: boolean): boolean => !isSelf

const claimsFor = (roles: string[], orgId: string, displayName: string) =>
  ({ roles, role: primaryRole(roles), orgId, displayName })

// Audit every password change, self-service or admin reset. `newValue` is the literal string 'self'
// or 'admin_reset' — NEVER a password or any part of one. Who did it is `changedBy`, to whom is `key`.
// Best-effort: a failed audit write must not undo a password the user has already been told changed.
const logPasswordChange = async (orgId: string, targetUserId: string, changedBy: string,
                                 how: 'self' | 'admin_reset') => {
  try {
    await ConfigAuditLog.create({
      orgId, scope: 'account_security', key: targetUserId,
      param: 'password', oldValue: null, newValue: how, changedBy,
    })
  } catch (err) {
    console.error('[users password audit]', err)
  }
}

// The caller's own skills — any authed user, used e.g. to gate the Machine option on the Pack card.
router.get('/me/skills', requireAuth, async (_req, res) => {
  const u = await User.findOne({ firebaseUid: res.locals.uid }).select('skills').lean()
  res.json({ skills: (u?.skills as string[] | undefined) ?? [] })
})

router.get('/', requireAuth, async (_req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const users = await User.find({ orgId: res.locals.orgId }).sort({ displayName: 1 })
  res.json(users.map(u => ({
    id: String(u._id), email: u.get('email'), notifyEmail: u.get('notifyEmail') ?? '',
    displayName: u.get('displayName'),
    roles: u.get('roles') ?? [], skills: u.get('skills') ?? [], isActive: u.get('isActive') !== false,
  })))
})

router.post('/', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const { email, password, displayName, roles } = req.body
  const orgId = res.locals.orgId
  if (typeof email !== 'string' || typeof displayName !== 'string') return res.status(400).json({ error: 'invalid_input' })
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'weak_password' })
  if (!validRoles(roles)) return res.status(400).json({ error: 'invalid_roles' })
  const skills = req.body?.skills
  if (skills !== undefined && !validSkills(skills)) return res.status(400).json({ error: 'invalid_skills' })
  try {
    const fb = await getAuth().createUser({ email, password, displayName })
    await getAuth().setCustomUserClaims(fb.uid, claimsFor(roles, orgId, displayName))
    const user = await User.create({ orgId, firebaseUid: fb.uid, email, displayName, roles: roles as any, skills: (skills ?? []) as any })
    res.json({ id: String(user._id), email, displayName, roles, skills: skills ?? [], isActive: true })
  } catch (err: any) {
    console.error('[users POST]', err)
    res.status(400).json({ error: 'user_create_failed' })
  }
})

// Read-only directory of assignable users (the seven oversight roles), for the To-Do assignee
// pickers. Any TODO_ROLES caller may read it — unlike the plant-manager-only full user admin list.
router.get('/directory', requireAuth, async (_req, res) => {
  if (!isTodoRole(res.locals.roles as string[])) return res.status(403).json({ error: 'forbidden' })
  const users = await User.find({
    orgId: res.locals.orgId,
    isActive: true,
    roles: { $in: [...TODO_ROLES] },
  } as any).select('firebaseUid displayName roles').lean()
  res.json(users.map((u: any) => ({ uid: u.firebaseUid, name: u.displayName, roles: u.roles ?? [] })))
})

router.patch('/:id/roles', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const { roles } = req.body
  if (!validRoles(roles)) return res.status(400).json({ error: 'invalid_roles' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  const isSelf = user.get('firebaseUid') === res.locals.uid
  if (!canEditOwnRoles(isSelf, roles)) return res.status(400).json({ error: 'cannot_remove_own_plant_manager' })
  try {
    await getAuth().setCustomUserClaims(user.get('firebaseUid'), claimsFor(roles, res.locals.orgId, user.get('displayName')))
    user.set('roles', roles); await user.save()
    res.json({ id: String(user._id), roles })
  } catch (err) {
    console.error('[users PATCH roles]', err)
    res.status(400).json({ error: 'roles_update_failed' })
  }
})

// WS-6 21a: set a user's skills (within-role affinity). Stored in Mongo only — skills never gate
// access, so they don't belong in the auth token (unlike roles). Plant-manager only.
router.patch('/:id/skills', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const { skills } = req.body ?? {}
  if (!validSkills(skills)) return res.status(400).json({ error: 'invalid_skills' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  try {
    user.set('skills', skills); await user.save()
    res.json({ id: String(user._id), skills })
  } catch (err) {
    console.error('[users PATCH skills]', err)
    res.status(400).json({ error: 'skills_update_failed' })
  }
})

// Set the real reachable address for system notifications (escalations, digests). Stored in Mongo
// only — it is not the Firebase login identity, so it never touches Auth. Empty string clears it,
// so recipient resolution falls back to the login email. Plant-manager only.
router.patch('/:id/notify-email', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.notifyEmail
  if (typeof raw !== 'string') return res.status(400).json({ error: 'invalid_input' })
  const notifyEmail = raw.trim().toLowerCase()
  if (notifyEmail && !EMAIL.test(notifyEmail)) return res.status(400).json({ error: 'invalid_email' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  try {
    await User.updateOne({ _id: user._id }, { $set: { notifyEmail } })
    res.json({ id: String(user._id), notifyEmail })
  } catch (err) {
    console.error('[users PATCH notify-email]', err)
    res.status(400).json({ error: 'notify_email_update_failed' })
  }
})

router.patch('/:id/active', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const isActive = req.body?.isActive
  if (typeof isActive !== 'boolean') return res.status(400).json({ error: 'invalid_input' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  const isSelf = user.get('firebaseUid') === res.locals.uid
  if (!isActive && !canDeactivate(isSelf)) return res.status(400).json({ error: 'cannot_deactivate_self' })
  try {
    await getAuth().updateUser(user.get('firebaseUid'), { disabled: !isActive })
    if (!isActive) await getAuth().revokeRefreshTokens(user.get('firebaseUid'))
    // Atomic $set so a status toggle never re-validates the whole doc — a legacy field (e.g. a retired
    // role left on an old account) must not block activate/deactivate.
    await User.updateOne({ _id: user._id }, { $set: { isActive } })
    res.json({ id: String(user._id), isActive })
  } catch (err) {
    console.error('[users PATCH active]', err)
    res.status(400).json({ error: 'active_update_failed' })
  }
})

// Self-service password change. Deliberately has NO role gate — every authenticated user may change
// their own password, and only their own: the target is always res.locals.uid, never an id from the
// body or params. Requires the current password, which is the whole point (a hijacked open session
// still can't lock the real owner out), and is the one asymmetry with the admin reset below — that
// route is the recovery path for someone who has forgotten theirs.
//
// MUST stay registered before '/:id/password', or Express matches this path with id === 'me'.
router.patch('/me/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {}
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'invalid_input' })
  }
  if (newPassword.length < 6) return res.status(400).json({ error: 'weak_password' })
  if (newPassword === currentPassword) return res.status(400).json({ error: 'password_unchanged' })

  const user = await User.findOne({ firebaseUid: res.locals.uid })
  if (!user) return res.status(404).json({ error: 'not_found' })

  try {
    if (!await verifyPassword(user.get('email'), currentPassword)) {
      return res.status(400).json({ error: 'wrong_password' })
    }
  } catch (err) {
    // Fail closed and loudly: a missing FIREBASE_WEB_API_KEY on Cloud Run would otherwise look
    // exactly like everyone suddenly typing their password wrong.
    console.error('[users PATCH me/password] current-password check unavailable', err)
    return res.status(503).json({ error: 'password_check_unavailable' })
  }

  try {
    await getAuth().updateUser(user.get('firebaseUid'), { password: newPassword })
    // Kills every refresh token, so no other device can mint a new ID token for this account. An
    // ID token already issued stays valid until it expires (up to 1h) — requireAuth verifies
    // offline by design; see docs/superpowers/specs/2026-08-03-self-service-password-change.md.
    await getAuth().revokeRefreshTokens(user.get('firebaseUid'))
    await logPasswordChange(res.locals.orgId, String(user._id), res.locals.uid, 'self')
    res.json({ ok: true })
  } catch (err) {
    console.error('[users PATCH me/password]', err)
    res.status(400).json({ error: 'password_update_failed' })
  }
})

router.patch('/:id/password', requireAuth, async (req, res) => {
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const { password } = req.body ?? {}
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'weak_password' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  try {
    await getAuth().updateUser(user.get('firebaseUid'), { password })
    await logPasswordChange(res.locals.orgId, String(user._id), res.locals.uid, 'admin_reset')
    res.json({ id: String(user._id), ok: true })
  } catch (err) {
    console.error('[users PATCH password]', err)
    res.status(400).json({ error: 'password_update_failed' })
  }
})

router.get('/me', requireAuth, async (_req, res) => {
  const user = await User.findOne({ firebaseUid: res.locals.uid })
  res.json(user)
})

// Roster for per-entry name attribution: active users holding `role` (default packer).
router.get('/roster', requireAuth, async (req, res) => {
  const role = typeof req.query.role === 'string' ? req.query.role : 'packer'
  const users = await User.find({ orgId: res.locals.orgId, roles: role, isActive: { $ne: false } } as any)
    .select('displayName').sort({ displayName: 1 })
  res.json(users.map(u => u.get('displayName')).filter(Boolean))
})

export default router
