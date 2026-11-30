import { Router, Response } from 'express'
import { getAuth } from 'firebase-admin/auth'
import User from '../models/User'
import ConfigAuditLog from '../models/ConfigAuditLog'
import { verifyPassword } from '../services/passwordCheck'
import { hashPin } from '../services/pinHash'
import { generateLoginCode, isValidLoginCode } from '../services/loginCode'
import { requireAuth, hasRole } from '../middleware/auth'
import { ROLES, primaryRole, HR_WAGES_ROLES, canGrantOnCreate, canResetLogin } from '../services/roles'
import { validSkills } from '../services/skills'
import { isTodoRole, TODO_ROLES } from '../lib/todoRoles'

const router = Router()

const validRoles = (roles: unknown): roles is string[] =>
  Array.isArray(roles) && roles.length > 0 && roles.every(r => typeof r === 'string' && ROLES.includes(r as any))

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Floor PIN: 4–8 digits, no fancy rules by design (it's a convenience credential for the login-code
// path, "not bank transfers"). Numeric so it works on a tablet's number pad.
const isValidPin = (v: unknown): v is string => typeof v === 'string' && /^\d{4,8}$/.test(v)

// Guardrails (pure, exported for tests): a caller may not strip plant_manager
// from their OWN account, nor deactivate themselves.
export const canEditOwnRoles = (isSelf: boolean, nextRoles: string[]): boolean =>
  !isSelf || nextRoles.includes('plant_manager')
export const canDeactivate = (isSelf: boolean): boolean => !isSelf

// The Employees page's own gate (employment window, profile, and the shared list it also reads
// from) — plant_manager + hr, same HR-Ops "wages" audience as the rate book (services/roles.ts
// HR_WAGES_ROLES). Everything else in this file (roles, credential resets, account activation) is
// Users & Roles — access control, not HR-Ops — and stays plant_manager-only, untouched.
const canHr = (res: Response) => HR_WAGES_ROLES.some(r => hasRole(res, r))

// Employment dates. `joinedOn` is load-bearing for pay, not decoration: payroll materializes one
// attendance day per calendar date within [joinedOn, leftOn], and prorates a partial month against
// it. It is ALSO what puts someone on the roster at all — enrolment is "a User employed in the
// window who is on the wage register" (services/attendanceCalendar.ts enrolledWorkers), so leaving
// `joinedOn` unset, or clearing it through this route, takes the worker OFF payroll entirely: no
// attendance days, no payslip, and no "missing wage" warning either, because they are not enrolled
// to warn about. There is no createdAt fallback — an employment start inferred from an account's
// age is a fact nobody entered. Always set it to when they actually started working, not when you
// got round to making the login.
const parseDate = (v: unknown): Date | null | undefined => {
  if (v === undefined) return undefined            // not supplied — leave as is
  if (v === null || v === '') return null          // explicitly cleared
  const d = new Date(String(v))
  return isNaN(d.getTime()) ? undefined : d
}

const claimsFor = (roles: string[], orgId: string, displayName: string) =>
  ({ roles, role: primaryRole(roles), orgId, displayName })

// Audit every password change, self-service or admin reset. `newValue` is the literal string 'self'
// or 'admin_reset' — NEVER a password or any part of one. Who did it is `changedBy`, to whom is `key`.
// Best-effort: a failed audit write must not undo a password the user has already been told changed.
const logSecurityChange = async (orgId: string, targetUserId: string, changedBy: string,
                                 param: 'password' | 'pin' | 'login_code', how: 'self' | 'admin_reset') => {
  try {
    await ConfigAuditLog.create({
      orgId, scope: 'account_security', key: targetUserId,
      param, oldValue: null, newValue: how, changedBy,
    })
  } catch (err) {
    console.error(`[users ${param} audit]`, err)
  }
}
const logPasswordChange = (orgId: string, targetUserId: string, changedBy: string,
                           how: 'self' | 'admin_reset') => logSecurityChange(orgId, targetUserId, changedBy, 'password', how)

// The caller's own skills — any authed user, used e.g. to gate the Machine option on the Pack card.
router.get('/me/skills', requireAuth, async (_req, res) => {
  const u = await User.findOne({ firebaseUid: res.locals.uid }).select('skills').lean()
  res.json({ skills: (u?.skills as string[] | undefined) ?? [] })
})

router.get('/', requireAuth, async (_req, res) => {
  // Shared by Users & Roles AND Employees (frontend/src/hr/api.ts fetchEmployees) — the latter
  // needs it, so this list route is HR_WAGES_ROLES, not plant_manager-only. No bank data ships
  // here regardless of caller (User.bank is select:false; only /:id/profile below returns it).
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  // pinHash is select:false; ask for it only to derive the boolean `hasPin` (the hash never ships).
  const users = await User.find({ orgId: res.locals.orgId }).select('+pinHash').sort({ displayName: 1 })
  res.json(users.map(u => ({
    id: String(u._id), firebaseUid: u.get('firebaseUid'), email: u.get('email'), notifyEmail: u.get('notifyEmail') ?? '',
    displayName: u.get('displayName'),
    roles: u.get('roles') ?? [], skills: u.get('skills') ?? [], isActive: u.get('isActive') !== false,
    joinedOn: u.get('joinedOn') ?? null, leftOn: u.get('leftOn') ?? null,
    // phone + wageType surface here (employee-master summary for the Employees list); bank is
    // deliberately NOT selected/returned by this bulk endpoint — see GET /:id/profile below.
    phone: u.get('phone') ?? '', wageType: u.get('wageType') ?? null,
    loginCode: u.get('loginCode') ?? null, hasPin: !!u.get('pinHash'),
  })))
})

// Plant manager, or HR for a new joiner — HR may grant floor roles only (HR_GRANTABLE_ROLES).
router.post('/', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  const { email, password, displayName, roles } = req.body
  const orgId = res.locals.orgId
  if (typeof email !== 'string' || typeof displayName !== 'string') return res.status(400).json({ error: 'invalid_input' })
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'weak_password' })
  if (!validRoles(roles)) return res.status(400).json({ error: 'invalid_roles' })
  if (!canGrantOnCreate(hasRole(res, 'plant_manager'), roles)) return res.status(403).json({ error: 'role_not_grantable' })
  const skills = req.body?.skills
  if (skills !== undefined && !validSkills(skills)) return res.status(400).json({ error: 'invalid_skills' })
  // Optional starter PIN so a new floor worker can use the code path immediately; otherwise they get
  // a code but no PIN (admin/worker sets it later) and the code path stays disabled for them.
  const pin = req.body?.pin
  if (pin !== undefined && pin !== '' && !isValidPin(pin)) return res.status(400).json({ error: 'invalid_pin' })
  // Reject a malformed date rather than silently falling back to createdAt and underpaying them.
  const joinedOn = parseDate(req.body?.joinedOn)
  if (req.body?.joinedOn !== undefined && joinedOn === undefined) return res.status(400).json({ error: 'invalid_joined_on' })
  try {
    const fb = await getAuth().createUser({ email, password, displayName })
    await getAuth().setCustomUserClaims(fb.uid, claimsFor(roles, orgId, displayName))
    // Every account gets a floor login code at creation (the email+password path still works too).
    const loginCode = await generateLoginCode()
    const user = await User.create({
      orgId, firebaseUid: fb.uid, email, displayName,
      roles: roles as any, skills: (skills ?? []) as any, loginCode,
      ...(isValidPin(pin) ? { pinHash: hashPin(pin) } : {}),
      ...(joinedOn ? { joinedOn } : {}),
    })
    res.json({ id: String(user._id), email, displayName, roles, skills: skills ?? [], isActive: true,
      joinedOn: joinedOn ?? null, loginCode, hasPin: isValidPin(pin) })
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
// PATCH /api/users/:id/employment  { joinedOn?, leftOn? }  (null clears)
// Correcting these AFTER a month has been closed does not change that month — a closed PayrollMonth
// is frozen. It only affects months still open.
router.patch('/:id/employment', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  const joinedOn = parseDate(req.body?.joinedOn)
  const leftOn = parseDate(req.body?.leftOn)
  if (req.body?.joinedOn !== undefined && joinedOn === undefined) return res.status(400).json({ error: 'invalid_joined_on' })
  if (req.body?.leftOn !== undefined && leftOn === undefined) return res.status(400).json({ error: 'invalid_left_on' })

  const set: Record<string, unknown> = {}
  if (joinedOn !== undefined) set.joinedOn = joinedOn
  if (leftOn !== undefined) set.leftOn = leftOn
  if (!Object.keys(set).length) return res.status(400).json({ error: 'nothing_to_update' })

  try {
    const u = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!u) return res.status(404).json({ error: 'not_found' })
    const nextJoined = joinedOn !== undefined ? joinedOn : u.get('joinedOn')
    const nextLeft = leftOn !== undefined ? leftOn : u.get('leftOn')
    // An inverted window would materialize no days at all and pay them nothing, silently.
    if (nextJoined && nextLeft && new Date(nextLeft) < new Date(nextJoined)) {
      return res.status(400).json({ error: 'left_before_joined' })
    }
    await User.updateOne({ _id: u._id }, { $set: set })
    res.json({ ok: true, joinedOn: nextJoined ?? null, leftOn: nextLeft ?? null })
  } catch (err) {
    console.error('[users employment]', err)
    res.status(400).json({ error: 'employment_update_failed' })
  }
})

// Single-employee detail INCLUDING bank — plant-manager gated, deliberately separate from the list
// endpoint above (GET /) so bank details never ship in a bulk response by accident. Read one
// employee at a time, to prefill the Employees page edit form.
router.get('/:id/profile', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  try {
    const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
      .select('+bank.accountNumber +bank.ifsc +bank.holderName')
    if (!user) return res.status(404).json({ error: 'not_found' })
    const bank = user.get('bank') as { accountNumber?: string; ifsc?: string; holderName?: string } | undefined
    res.json({
      id: String(user._id),
      phone: user.get('phone') ?? '',
      address: user.get('address') ?? '',
      wageType: user.get('wageType') ?? null,
      joinedOn: user.get('joinedOn') ?? null,
      leftOn: user.get('leftOn') ?? null,
      bank: { accountNumber: bank?.accountNumber ?? '', ifsc: bank?.ifsc ?? '', holderName: bank?.holderName ?? '' },
    })
  } catch (err) {
    console.error('[users GET profile]', err)
    res.status(400).json({ error: 'profile_load_failed' })
  }
})

// PATCH /api/users/:id/profile  { phone?, address?, bank?: { accountNumber?, ifsc?, holderName? } | null, wageType? }
// Employee-master fields: contact + bank details + pay type (the daily-vs-monthly checkbox — see
// docs/superpowers/specs/2026-08-12-attendance-wages-employees-design.md §1/§3). Plant-manager gated
// because it carries bank details and a field (wageType) that steers payroll's computation branch.
// Explicit allowlist — never spreads req.body. A string value sets; '' or null clears (unset).
router.patch('/:id/profile', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  const body = req.body ?? {}
  const set: Record<string, unknown> = {}
  const unset: Record<string, ''> = {}

  if (body.phone !== undefined) {
    if (body.phone !== null && typeof body.phone !== 'string') return res.status(400).json({ error: 'invalid_phone' })
    const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
    if (phone) set.phone = phone; else unset.phone = ''
  }
  if (body.address !== undefined) {
    if (body.address !== null && typeof body.address !== 'string') return res.status(400).json({ error: 'invalid_address' })
    const address = typeof body.address === 'string' ? body.address.trim() : ''
    if (address) set.address = address; else unset.address = ''
  }
  if (body.wageType !== undefined) {
    if (body.wageType !== null && !['daily', 'hourly', 'monthly'].includes(body.wageType)) {
      return res.status(400).json({ error: 'invalid_wage_type' })
    }
    if (body.wageType === null) unset.wageType = ''; else set.wageType = body.wageType
  }
  if (body.bank !== undefined) {
    if (body.bank === null) {
      unset.bank = ''
    } else if (typeof body.bank !== 'object' || Array.isArray(body.bank)) {
      return res.status(400).json({ error: 'invalid_bank' })
    } else {
      const { accountNumber, ifsc, holderName } = body.bank
      if (accountNumber !== undefined && typeof accountNumber !== 'string') return res.status(400).json({ error: 'invalid_bank' })
      if (ifsc !== undefined && typeof ifsc !== 'string') return res.status(400).json({ error: 'invalid_bank' })
      if (holderName !== undefined && typeof holderName !== 'string') return res.status(400).json({ error: 'invalid_bank' })
      // Per-subfield "leave as is" semantics, matching phone/address above: an OMITTED subfield is
      // untouched (dot-path $set/$unset, never a whole-object replace, so it can't clobber a sibling
      // subfield that wasn't sent). An empty string clears just that subfield; a non-empty string sets it.
      if (accountNumber !== undefined) {
        const v = accountNumber.trim()
        if (v) set['bank.accountNumber'] = v; else unset['bank.accountNumber'] = ''
      }
      if (ifsc !== undefined) {
        const v = ifsc.trim().toUpperCase()
        if (v) set['bank.ifsc'] = v; else unset['bank.ifsc'] = ''
      }
      if (holderName !== undefined) {
        const v = holderName.trim()
        if (v) set['bank.holderName'] = v; else unset['bank.holderName'] = ''
      }
    }
  }

  if (!Object.keys(set).length && !Object.keys(unset).length) return res.status(400).json({ error: 'nothing_to_update' })

  try {
    const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!user) return res.status(404).json({ error: 'not_found' })
    const update: Record<string, unknown> = {}
    if (Object.keys(set).length) update.$set = set
    if (Object.keys(unset).length) update.$unset = unset
    await User.updateOne({ _id: user._id }, update)
    res.json({ ok: true })
  } catch (err) {
    console.error('[users PATCH profile]', err)
    res.status(400).json({ error: 'profile_update_failed' })
  }
})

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

// Self-service PIN set/change — NO role gate, target is always res.locals.uid (never an id from the
// body/params). Any authenticated user may set their own floor PIN; a worker who signed in by email
// can use this to enable their code path for the first time. The PIN is a low-security convenience
// credential, so (unlike the password change) we don't demand the old one — a valid session is proof
// enough, and an admin can always reset it. MUST stay before '/:id/pin' or Express matches id==='me'.
router.patch('/me/pin', requireAuth, async (req, res) => {
  const { pin } = req.body ?? {}
  if (!isValidPin(pin)) return res.status(400).json({ error: 'invalid_pin' })
  const user = await User.findOne({ firebaseUid: res.locals.uid })
  if (!user) return res.status(404).json({ error: 'not_found' })
  try {
    await User.updateOne({ _id: user._id },
      { $set: { pinHash: hashPin(pin), pinFailedAttempts: 0 }, $unset: { pinLockedUntil: '' } })
    await logSecurityChange(res.locals.orgId, String(user._id), res.locals.uid, 'pin', 'self')
    res.json({ ok: true })
  } catch (err) {
    console.error('[users PATCH me/pin]', err)
    res.status(400).json({ error: 'pin_update_failed' })
  }
})

router.patch('/:id/password', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  const { password } = req.body ?? {}
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'weak_password' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  if (!canResetLogin(hasRole(res, 'plant_manager'), (user.get('roles') ?? []) as string[])) return res.status(403).json({ error: 'not_floor_account' })
  try {
    await getAuth().updateUser(user.get('firebaseUid'), { password })
    await logPasswordChange(res.locals.orgId, String(user._id), res.locals.uid, 'admin_reset')
    res.json({ id: String(user._id), ok: true })
  } catch (err) {
    console.error('[users PATCH password]', err)
    res.status(400).json({ error: 'password_update_failed' })
  }
})

// Admin: set or regenerate a user's floor login code. Body { loginCode } to set a specific 4-digit
// code (rejects a duplicate), or omit it to auto-assign a free random one. Plant manager, or HR on a
// floor-only account (canResetLogin) — same for the PIN and password resets.
router.patch('/:id/login-code', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.loginCode
  if (raw !== undefined && !isValidLoginCode(raw)) return res.status(400).json({ error: 'invalid_login_code' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  if (!canResetLogin(hasRole(res, 'plant_manager'), (user.get('roles') ?? []) as string[])) return res.status(403).json({ error: 'not_floor_account' })
  try {
    if (isValidLoginCode(raw)) {
      const clash = await User.findOne({ loginCode: raw, _id: { $ne: user._id } }).select('_id').lean()
      if (clash) return res.status(409).json({ error: 'login_code_taken' })
    }
    const loginCode = isValidLoginCode(raw) ? raw : await generateLoginCode()
    await User.updateOne({ _id: user._id }, { $set: { loginCode } })
    await logSecurityChange(res.locals.orgId, String(user._id), res.locals.uid, 'login_code', 'admin_reset')
    res.json({ id: String(user._id), loginCode })
  } catch (err) {
    console.error('[users PATCH login-code]', err)
    res.status(400).json({ error: 'login_code_update_failed' })
  }
})

// Admin: set or reset a user's floor PIN (the recovery path when a worker forgets theirs). Body
// { pin } (4–8 digits). Clears any brute-force lockout. Plant-manager only.
router.patch('/:id/pin', requireAuth, async (req, res) => {
  if (!canHr(res)) return res.status(403).json({ error: 'forbidden' })
  const { pin } = req.body ?? {}
  if (!isValidPin(pin)) return res.status(400).json({ error: 'invalid_pin' })
  const user = await User.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!user) return res.status(404).json({ error: 'not_found' })
  if (!canResetLogin(hasRole(res, 'plant_manager'), (user.get('roles') ?? []) as string[])) return res.status(403).json({ error: 'not_floor_account' })
  try {
    await User.updateOne({ _id: user._id },
      { $set: { pinHash: hashPin(pin), pinFailedAttempts: 0 }, $unset: { pinLockedUntil: '' } })
    await logSecurityChange(res.locals.orgId, String(user._id), res.locals.uid, 'pin', 'admin_reset')
    res.json({ id: String(user._id), ok: true })
  } catch (err) {
    console.error('[users PATCH pin]', err)
    res.status(400).json({ error: 'pin_update_failed' })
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
