import { Router } from 'express'
import { getAuth } from 'firebase-admin/auth'
import User from '../models/User'
import { verifyPin } from '../services/pinHash'
import { isValidLoginCode } from '../services/loginCode'
import { primaryRole } from '../services/roles'

// PUBLIC auth router — mounted WITHOUT requireAuth (this is how a floor worker gets a session in the
// first place). The email+password path stays entirely on the Firebase client SDK; this router only
// serves the alternative "login code + PIN" path, which Firebase has no native concept of. Flow:
// verify the PIN server-side against our own scrypt hash, then mint a Firebase custom token the
// frontend redeems with signInWithCustomToken — yielding an ID token indistinguishable from an
// email login (same custom claims), so every downstream requireAuth is unchanged.
const router = Router()

// Online brute-force throttle. A 4-digit code + short PIN is guessable, so after this many
// consecutive misses the code path locks for the window below. Offline guessing is separately
// blunted by scrypt + per-PIN salt (services/pinHash.ts).
const PIN_MAX_ATTEMPTS = 5
const PIN_LOCK_MINUTES = 15

// POST /api/auth/code-login  { loginCode, pin }  ->  { token }
// Deliberately opaque: every failure that isn't a lockout returns the SAME `invalid_credentials`,
// so the endpoint never reveals whether a code exists or only the PIN was wrong.
router.post('/code-login', async (req, res) => {
  const { loginCode, pin } = req.body ?? {}
  if (!isValidLoginCode(loginCode) || typeof pin !== 'string' || pin.length < 4) {
    return res.status(401).json({ error: 'invalid_credentials' })
  }

  // pinHash has select:false — must be explicitly requested.
  const user = await User.findOne({ loginCode }).select('+pinHash')
  if (!user || user.get('isActive') === false) {
    return res.status(401).json({ error: 'invalid_credentials' })
  }

  const lockedUntil = user.get('pinLockedUntil') as Date | undefined
  if (lockedUntil && lockedUntil.getTime() > Date.now()) {
    return res.status(429).json({ error: 'too_many_attempts' })
  }

  if (!verifyPin(pin, user.get('pinHash'))) {
    const attempts = (user.get('pinFailedAttempts') ?? 0) + 1
    const set: Record<string, unknown> = { pinFailedAttempts: attempts }
    if (attempts >= PIN_MAX_ATTEMPTS) {
      set.pinLockedUntil = new Date(Date.now() + PIN_LOCK_MINUTES * 60_000)
      set.pinFailedAttempts = 0 // reset the counter alongside arming the lock
    }
    await User.updateOne({ _id: user._id }, { $set: set })
    return res.status(attempts >= PIN_MAX_ATTEMPTS ? 429 : 401)
      .json({ error: attempts >= PIN_MAX_ATTEMPTS ? 'too_many_attempts' : 'invalid_credentials' })
  }

  // Success — clear any throttle state and mint the session.
  try {
    if (user.get('pinFailedAttempts') || user.get('pinLockedUntil')) {
      await User.updateOne({ _id: user._id }, { $set: { pinFailedAttempts: 0 }, $unset: { pinLockedUntil: '' } })
    }
    const roles = (user.get('roles') as string[]) ?? []
    // The account already carries these as custom claims (setCustomUserClaims at create); passing
    // them again is belt-and-suspenders so the ID token is correct even if stored claims ever drift.
    const token = await getAuth().createCustomToken(user.get('firebaseUid'), {
      roles, role: primaryRole(roles), orgId: user.get('orgId'), displayName: user.get('displayName'),
    })
    res.json({ token })
  } catch (err) {
    console.error('[auth code-login]', err)
    res.status(500).json({ error: 'code_login_failed' })
  }
})

export default router
