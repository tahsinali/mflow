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

export default router
