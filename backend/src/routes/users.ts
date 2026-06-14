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
  const { email, password, displayName, role, orgId } = req.body
  try {
    const firebaseUser = await getAuth().createUser({ email, password, displayName })
    await getAuth().setCustomUserClaims(firebaseUser.uid, { role, orgId, displayName })
    const user = await User.create({
      orgId, firebaseUid: firebaseUser.uid, email, displayName, role
    })
    res.json(user)
  } catch (err: any) {
    res.status(400).json({ error: err.message })
  }
})

router.get('/me', requireAuth, async (req, res) => {
  const user = await User.findOne({ firebaseUid: res.locals.uid })
  res.json(user)
})

export default router
