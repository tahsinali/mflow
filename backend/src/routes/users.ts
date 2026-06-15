import { Router } from 'express'
import { getAuth } from 'firebase-admin/auth'
import User from '../models/User'
import { requireAuth } from '../middleware/auth'

const router = Router()

// Create user — Plant Manager only
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'plant_manager') {
    res.status(403).json({ error: 'Forbidden' })
    return
  }
  const { email, password, displayName, role } = req.body
  const orgId = res.locals.orgId  // derive from authenticated token, never from body

  const ASSIGNABLE_ROLES = ['ops_manager', 'quality_manager', 'supervisor',
    'inventory_manager', 'miller', 'siever', 'packer', 'dispatcher'] as const
  if (!ASSIGNABLE_ROLES.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' })
  }

  try {
    const firebaseUser = await getAuth().createUser({ email, password, displayName })
    await getAuth().setCustomUserClaims(firebaseUser.uid, { role, orgId, displayName })
    const user = await User.create({
      orgId, firebaseUid: firebaseUser.uid, email, displayName, role
    })
    res.json(user)
  } catch (err: any) {
    console.error('[users POST]', err)
    res.status(400).json({ error: 'user_create_failed' })
  }
})

router.get('/me', requireAuth, async (req, res) => {
  const user = await User.findOne({ firebaseUid: res.locals.uid })
  res.json(user)
})

// Lightweight roster for per-entry name attribution on shared station tablets:
// active users of a role (default packer) in the org. Any authenticated user.
router.get('/roster', requireAuth, async (req, res) => {
  const role = typeof req.query.role === 'string' ? req.query.role : 'packer'
  const users = await User.find({ orgId: res.locals.orgId, role, isActive: { $ne: false } } as any)
    .select('displayName').sort({ displayName: 1 })
  res.json(users.map(u => u.displayName).filter(Boolean))
})

export default router
