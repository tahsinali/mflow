import { Router } from 'express'
import Driver from '../models/Driver'
import { requireAuth, hasRole } from '../middleware/auth'
import { isPilotMode } from '../services/orgMode'

const router = Router()
const CAN_ADD = ['packer', 'dispatcher', 'supervisor', 'ops_manager', 'plant_manager']

// List active drivers (any authenticated user — used for the dispatch dropdown)
router.get('/', requireAuth, async (req, res) => {
  const drivers = await Driver.find({ orgId: res.locals.orgId, isActive: { $ne: false } }).sort({ name: 1 })
  res.json(drivers)
})

// Add a driver (auto-saved when entered new at dispatch)
router.post('/', requireAuth, async (req, res) => {
  if (!CAN_ADD.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const body = (req.body ?? {}) as Record<string, unknown>
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
  if (!name || !phone) return res.status(400).json({ error: 'invalid_value' })
  try {
    const driver = await Driver.create({ orgId: res.locals.orgId, name, phone, createdBy: res.locals.uid, isTest: await isPilotMode(res.locals.orgId) })
    res.json(driver)
  } catch (err) {
    console.error('[driver create]', err)
    res.status(400).json({ error: 'driver_create_failed' })
  }
})

export default router
